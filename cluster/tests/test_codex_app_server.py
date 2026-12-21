"""Fake managed proxy exercising real binary subprocess pipes; no Codex needed."""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import sys
import threading
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'codex_app_server.py'
spec = importlib.util.spec_from_file_location('rpc', SCRIPT)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def fake_proxy(mode):
    r, w = sys.stdin.buffer, sys.stdout.buffer
    def exact(n):
        data = b''
        while len(data) < n:
            part = r.read(n - len(data))
            if not part:
                raise EOFError()
            data += part
        return data
    def frame(op, data=b'', final=True):
        head = bytes([(128 if final else 0) | op])
        if len(data) < 126:
            head += bytes([len(data)])
        elif len(data) < 65536:
            head += bytes([126]) + struct.pack('!H', len(data))
        else:
            head += bytes([127]) + struct.pack('!Q', len(data))
        w.write(head + data)
        w.flush()
    def receive():
        a, b = exact(2)
        assert b & 128, 'client must mask every frame'
        length = b & 127
        if length == 126:
            length = struct.unpack('!H', exact(2))[0]
        elif length == 127:
            length = struct.unpack('!Q', exact(8))[0]
        mask = exact(4)
        data = exact(length)
        return a & 15, bytes(value ^ mask[i % 4] for i, value in enumerate(data))
    headers = b''
    while not headers.endswith(b'\r\n\r\n'):
        headers += exact(1)
    if mode == 'timeout':
        time.sleep(10)
        return
    key = next(line.split(b':', 1)[1].strip() for line in headers.split(b'\r\n') if line.lower().startswith(b'sec-websocket-key:'))
    accept = base64.b64encode(hashlib.sha1(key + b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest())
    w.write(b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + (b'wrong' if mode == 'invalid' else accept) + b'\r\n\r\n')
    w.flush()
    first = True
    try:
        while True:
            op, payload = receive()
            if op == 10:
                assert payload == b'ping-test'
                continue
            if op == 8:
                return
            request = json.loads(payload)
            if first:
                frame(1, json.dumps({'method': 'notice', 'params': {'message': 'event'}}).encode())
                first = False
            if request.get('method') == 'close':
                frame(8, struct.pack('!H', 1000))
                continue
            if request.get('method') == 'malformed':
                w.write(b'\x81\x7f' + struct.pack('!Q', m.WebSocketPipe.MAX_MESSAGE + 1))
                w.flush()
                continue
            if 'id' not in request:
                continue
            response = json.dumps({'id': request['id'], 'result': request['params']}).encode()
            half = len(response) // 2
            frame(1, response[:half], False)
            frame(9, b'ping-test')
            frame(0, response[half:])
    except (EOFError, BrokenPipeError):
        return


class ProxyTests(unittest.TestCase):
    def proxy(self, callback=None, mode='normal', **kwargs):
        rpc = m.Rpc([sys.executable, str(Path(__file__).resolve()), '--proxy', mode], on_event=callback, websocket=True, **kwargs)
        self.addCleanup(rpc.close)
        return rpc

    def test_fragmented_rpc_concurrent_requests_and_callback_call(self):
        seen = threading.Event()
        callback_results = []
        def on_event(event):
            self.assertEqual(event['method'], 'notice')
            callback_results.append(rpc.call('nested', {'nested': True}, timeout=3))
            seen.set()
        rpc = self.proxy(on_event)
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda n: rpc.call('echo', {'n': n}, timeout=3), range(8)))
        self.assertEqual(results, [{'n': n} for n in range(8)])
        self.assertTrue(seen.wait(3))
        self.assertEqual(callback_results, [{'nested': True}])

    def test_extended_lengths_and_utf8(self):
        rpc = self.proxy()
        for count in (300, 140000):
            data = {'text': 'Я' * count}
            self.assertEqual(rpc.call('echo', data, timeout=5), data)

    def test_close_wakes_pending_calls(self):
        rpc = self.proxy()
        with self.assertRaisesRegex(m.DeliveryUnknown, 'closed'):
            rpc.call('close', timeout=3)

    def test_oversize_frame_wakes_pending_calls(self):
        rpc = self.proxy()
        with self.assertRaises(m.DeliveryUnknown):
            rpc.call('malformed', timeout=3)

    def test_invalid_accept_refused(self):
        with self.assertRaisesRegex(m.DeliveryUnknown, 'invalid upgrade'):
            self.proxy(mode='invalid')

    def test_startup_timeout(self):
        start = time.monotonic()
        with self.assertRaisesRegex(m.DeliveryUnknown, 'timed out'):
            self.proxy(mode='timeout', startup_timeout=0.1)
        self.assertLess(time.monotonic() - start, 2)

    def test_jsonl_compatibility(self):
        code = 'import sys,json\nfor line in sys.stdin:\n r=json.loads(line); print(json.dumps(dict(id=r["id"],result=r["params"])),flush=True)'
        rpc = m.Rpc([sys.executable, '-u', '-c', code])
        self.addCleanup(rpc.close)
        self.assertEqual(rpc.call('echo', {'old': True}), {'old': True})


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--proxy':
        fake_proxy(sys.argv[2])
    else:
        unittest.main()
