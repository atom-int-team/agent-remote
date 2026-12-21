"""Bidirectional Codex RPC over private JSONL or managed proxy WebSocket pipes."""
import base64
import hashlib
import json
import os
import queue
import select
import struct
import subprocess
import threading
import time


class RpcError(Exception):
    pass


class DeliveryUnknown(Exception):
    pass


class WebSocketPipe:
    """RFC6455 client framing over an app-server proxy's raw binary stdio."""
    MAX_MESSAGE = 16 * 1024 * 1024

    def __init__(self, reader, writer, timeout=10):
        self.reader, self.writer = reader, writer
        self.write_lock = threading.Lock()
        self.closed = False
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        request = ('GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n'
                   'Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n'
                   'Sec-WebSocket-Version: 13\r\n\r\n') % key
        self._write(request.encode('ascii'))
        # Unbuffered subprocess pipes ensure select observes every unread byte.
        deadline = time.monotonic() + timeout
        headers = bytearray()
        while not headers.endswith(b'\r\n\r\n'):
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.reader], [], [], remaining)[0]:
                raise DeliveryUnknown('WebSocket proxy handshake timed out')
            part = self.reader.read(1)
            if not part:
                raise DeliveryUnknown('WebSocket proxy closed during handshake')
            headers.extend(part)
            if len(headers) > 16384:
                raise DeliveryUnknown('WebSocket proxy handshake headers too large')
        lines = headers.decode('iso-8859-1').split('\r\n')
        if len(lines[0].split()) < 2 or lines[0].split()[1] != '101':
            raise DeliveryUnknown('WebSocket proxy rejected upgrade: ' + lines[0])
        fields = {}
        for line in lines[1:]:
            if ':' in line:
                name, value = line.split(':', 1)
                fields[name.lower()] = value.strip()
        expected = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode('ascii')).digest()).decode('ascii')
        if fields.get('sec-websocket-accept') != expected or fields.get('upgrade', '').lower() != 'websocket' or 'upgrade' not in [v.strip().lower() for v in fields.get('connection', '').split(',')]:
            raise DeliveryUnknown('WebSocket proxy returned an invalid upgrade')

    def _write(self, data):
        view = memoryview(data)
        while view:
            count = self.writer.write(view)
            if not count:
                raise DeliveryUnknown('WebSocket proxy closed during write')
            view = view[count:]
        self.writer.flush()

    def _exact(self, count):
        parts = bytearray()
        while len(parts) < count:
            part = self.reader.read(count - len(parts))
            if not part:
                raise EOFError('WebSocket proxy closed')
            parts.extend(part)
        return bytes(parts)

    def frame(self, opcode, payload=b''):
        if len(payload) > self.MAX_MESSAGE:
            raise DeliveryUnknown('WebSocket message exceeds limit')
        with self.write_lock:
            if self.closed:
                raise DeliveryUnknown('WebSocket proxy closed')
            length = len(payload)
            header = bytes([0x80 | opcode])
            if length < 126:
                header += bytes([0x80 | length])
            elif length < 65536:
                header += bytes([0x80 | 126]) + struct.pack('!H', length)
            else:
                header += bytes([0x80 | 127]) + struct.pack('!Q', length)
            mask = os.urandom(4)
            masked = bytes(value ^ mask[i % 4] for i, value in enumerate(payload))
            self._write(header + mask + masked)

    def send(self, text):
        self.frame(1, text.encode('utf-8'))

    def messages(self):
        fragment = bytearray()
        fragment_opcode = None
        while True:
            head = self._exact(2)
            first, second = head
            opcode, final = first & 15, bool(first & 128)
            if first & 112 or second & 128:
                raise DeliveryUnknown('Invalid WebSocket frame flags')
            length = second & 127
            if opcode >= 8 and (not final or length > 125):
                raise DeliveryUnknown('Invalid WebSocket control frame')
            if length == 126:
                length = struct.unpack('!H', self._exact(2))[0]
                if length < 126:
                    raise DeliveryUnknown('Noncanonical WebSocket frame length')
            elif length == 127:
                length = struct.unpack('!Q', self._exact(8))[0]
                if length < 65536 or length >= 2 ** 63:
                    raise DeliveryUnknown('Invalid WebSocket frame length')
            if length > self.MAX_MESSAGE or (opcode < 8 and len(fragment) + length > self.MAX_MESSAGE):
                raise DeliveryUnknown('WebSocket message exceeds limit')
            payload = self._exact(length)
            if opcode == 8:
                if len(payload) == 1:
                    raise DeliveryUnknown('Invalid WebSocket close frame')
                self.frame(8, payload)
                self.closed = True
                return
            if opcode == 9:
                self.frame(10, payload)
                continue
            if opcode == 10:
                continue
            if opcode in (1, 2):
                if fragment_opcode is not None:
                    raise DeliveryUnknown('Unexpected WebSocket message during fragmentation')
                fragment_opcode = opcode
            elif opcode != 0 or fragment_opcode is None:
                raise DeliveryUnknown('Unexpected WebSocket opcode')
            fragment.extend(payload)
            if final:
                if fragment_opcode != 1:
                    raise DeliveryUnknown('Expected WebSocket text message')
                yield fragment.decode('utf-8')
                fragment.clear()
                fragment_opcode = None


class Rpc:
    def __init__(self, argv, on_event=None, env=None, websocket=False, startup_timeout=10):
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=None, universal_newlines=not websocket,
                                     bufsize=0 if websocket else 1, env=env)
        self.on_event = on_event or (lambda event: None)
        self.lock = threading.Lock()
        self.pending = {}
        self.sequence = 0
        self.closed = False
        self.transport = None
        self.events = queue.Queue()
        if websocket:
            try:
                self.transport = WebSocketPipe(self.proc.stdout, self.proc.stdin, startup_timeout)
            except Exception:
                self.close()
                raise
        threading.Thread(target=self._dispatch, daemon=True).start()
        threading.Thread(target=self._read, daemon=True).start()

    def send(self, value):
        with self.lock:
            if self.closed:
                raise DeliveryUnknown('Native connection closed')
            try:
                text = json.dumps(value, ensure_ascii=False)
                if self.transport:
                    self.transport.send(text)
                else:
                    self.proc.stdin.write(text + '\n')
                    self.proc.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as error:
                raise DeliveryUnknown(str(error))

    def call(self, method, params=None, timeout=30):
        with self.lock:
            self.sequence += 1
            request_id = 'remote-' + str(self.sequence)
            response = queue.Queue()
            self.pending[request_id] = response
        try:
            self.send({'id': request_id, 'method': method, 'params': params or {}})
            try:
                message = response.get(timeout=timeout)
            except queue.Empty:
                raise DeliveryUnknown('Native response timed out')
            if message is None:
                raise DeliveryUnknown('Native connection closed before acknowledgement')
            if 'error' in message:
                raise RpcError(json.dumps(message['error'], ensure_ascii=False))
            return message.get('result', {})
        finally:
            with self.lock:
                self.pending.pop(request_id, None)

    def initialize(self):
        result = self.call('initialize', {'clientInfo': {'name': 'agent_remote', 'title': 'Agent Remote', 'version': '0.1.0'},
                                          'capabilities': {'experimentalApi': True}})
        self.send({'method': 'initialized', 'params': {}})
        return result

    def _dispatch(self):
        while True:
            event = self.events.get()
            if event is None:
                return
            try:
                self.on_event(event)
            except Exception:
                # An observer failing must not strand unrelated RPC requests.
                continue

    def _read(self):
        try:
            messages = self.transport.messages() if self.transport else self.proc.stdout
            for line in messages:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                with self.lock:
                    target = self.pending.get(event.get('id')) if 'method' not in event else None
                if target is not None:
                    target.put(event)
                else:
                    self.events.put(event)
        except (EOFError, OSError, ValueError, DeliveryUnknown):
            pass
        finally:
            with self.lock:
                self.closed = True
                for target in self.pending.values():
                    target.put(None)
            self.events.put(None)

    def close(self):
        # Kill only our proxy. The shared daemon is not this process's child.
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        for stream in (self.proc.stdin, self.proc.stdout):
            if stream:
                stream.close()
