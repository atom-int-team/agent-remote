// Stands in for api.anthropic.com so the LLM-proxy path can be tested end to
// end without a real key or a real spend. Records what the hub actually sent.
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

const seen = [];

createServer((req, res) => {
	let body = "";
	req.on("data", (c) => {
		body += c;
	});
	req.on("end", () => {
		seen.push({
			path: req.url,
			apiKey: req.headers["x-api-key"] ?? null,
			authorization: req.headers.authorization ?? null,
			version: req.headers["anthropic-version"] ?? null,
			bodyPreview: body.slice(0, 200),
		});
		writeFileSync("mockupstream-seen.json", JSON.stringify(seen, null, 2));

		// Minimal but valid Anthropic Messages SSE stream.
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
		send("message_start", {
			type: "message_start",
			message: {
				id: "msg_mock",
				type: "message",
				role: "assistant",
				model: "claude-haiku-4-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 12, output_tokens: 0 },
			},
		});
		send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
		// Two deltas, flushed separately: if the proxy buffered, they would arrive
		// together and streaming would silently be broken.
		send("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "MOCK_UPSTREAM_REACHED " },
		});
		setTimeout(() => {
			send("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "and the key was injected by the hub." },
			});
			send("content_block_stop", { type: "content_block_stop", index: 0 });
			send("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 9 },
			});
			send("message_stop", { type: "message_stop" });
			res.end();
		}, 300);
	});
}).listen(9999, "127.0.0.1", () => console.log("mock upstream on 127.0.0.1:9999"));
