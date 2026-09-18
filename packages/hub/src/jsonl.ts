/**
 * Strict JSONL framing.
 *
 * LF is the only record delimiter. Node's `readline` also splits on U+2028 and
 * U+2029, which are legal inside JSON strings — using it here silently corrupts
 * any agent output containing them. Pi's RPC documentation calls this out
 * explicitly, under Framing in its docs/rpc.md.
 */

import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

/** Incremental LF-only splitter for byte chunks arriving out of order. */
export class JsonlSplitter {
	private decoder = new StringDecoder("utf8");
	private buffer = "";

	push(chunk: Buffer | string): string[] {
		this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		const lines: string[] = [];
		for (;;) {
			const nl = this.buffer.indexOf("\n");
			if (nl === -1) break;
			const line = this.buffer.slice(0, nl);
			this.buffer = this.buffer.slice(nl + 1);
			lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
		}
		return lines;
	}

	/** Flush whatever is left when the stream ends without a trailing newline. */
	end(): string[] {
		this.buffer += this.decoder.end();
		if (!this.buffer) return [];
		const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
		this.buffer = "";
		return line ? [line] : [];
	}
}

export function attachJsonlReader(stream: Readable, onLine: (line: string) => void): () => void {
	const splitter = new JsonlSplitter();
	const onData = (chunk: Buffer | string) => {
		for (const line of splitter.push(chunk)) if (line) onLine(line);
	};
	const onEnd = () => {
		for (const line of splitter.end()) if (line) onLine(line);
	};
	stream.on("data", onData);
	stream.on("end", onEnd);
	return () => {
		stream.off("data", onData);
		stream.off("end", onEnd);
	};
}
