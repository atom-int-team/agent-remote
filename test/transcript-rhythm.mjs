// Expanded activity is a readable journal: notes have previews, actions stay
// compact, and the answer remains visually separate. Test phone and desktop
// geometry and keyboard disclosure behavior in the real app.
// npm run build && node test/transcript-rhythm.mjs [--shots /tmp/rhythm]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { attachWebSocket } from "../packages/hub/dist/ws-client.js";

const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const id = "11111111-1111-1111-1111-111111111111";
let seq = 0;
const event = (value) => ({ type: "event", sessionId: id, seq: ++seq, ts: Date.now(), event: value });
const think = (...texts) => event({ type: "message_end", message: { role: "assistant", content: texts.map((thinking) => ({ type: "thinking", thinking })) } });
const say = (text) => event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
const ran = (cid, command) => [
	event({ type: "tool_execution_start", toolCallId: cid, toolName: "bash", args: { command } }),
	event({ type: "tool_execution_end", toolCallId: cid, toolName: "bash", result: { content: [{ type: "text", text: "ok" }] } }),
];
// Long enough to collapse into a summary row, where a taller tap target used to
// drop its slack below the text and open a gap the short rows never had.
const long =
	"Checking whether the periodic images stay consistent across the cell boundary, because the endpoint diagnostics only make sense once the force field agrees with the reference at the same cutoff, and a mismatch there would explain the drift.";

// A turn's thinking is folded into the work row beside it, so the column a
// reader scrolls is wake-ups, folded turns, and the thinking that has no work
// to be folded into. Those are the rows that have to share a pitch.
const wake = (text) => event({ type: "wake_message", text: `[automated wake-up from the hub]\n[w_1d4061d9] ${text}` });
const entries = [
	event({ type: "user_message", text: "Watch leg 1 and report." }),
	wake("leg 1 still running."),
	think(
		"## Fixing calibration detection\n\nThe initial offsets differ by only 7 × 10⁻⁸ eV/atom. The equality check appears too strict.",
		"## Archiving attempt artifacts\n\n" + long.repeat(4) + " ARCHIVE NOTE END",
		"## Preparing CPU job 90485\n\nThe corrected evaluation is ready for submission.",
	),
	event({ type: "tool_execution_start", toolCallId: "f1", toolName: "read", args: { path: "/home/common/project/evaluation_v1/evaluate.py" } }),
	event({ type: "tool_execution_end", toolCallId: "f1", toolName: "read", result: { content: [{ type: "text", text: "FILE CONTENT END" }] } }),
	...ran("t1", "squeue -u alice"),
	wake("leg 1 finished."),
	...ran("t2", "tail -n 40 leg1.out"),
	think("Reading leg1summary"),
	...ran("t3", "cat leg1/summary.json"),
	wake("endpoint diagnostics ready."),
	// Two blocks in ONE message: rows of the same list, not one run-on paragraph.
	think("Comparing NEP force outputs", "Preparing endpoint diagnostics"),
	...ran("t4", "python tools/report.py"),
	wake("leg 2 queued."),
	...ran("t5", "sbatch leg2.sh"),
	say(String.raw`Leg 1 is still running. The offset differs by \(7\times10^{-8}\) eV/atom. Completion monitoring is active.`),
	// A lone thought between two answers keeps its own row: there is no work
	// beside it to fold it into, and the row that replaced it would be one line
	// too. This one wraps, and a step row stands under it — the tall row used to
	// drop its slack below the text and open a gap the short rows never had.
	think(long),
	wake("leg 3 queued."),
	...ran("t6", "sbatch leg3.sh"),
	say("Diagnostics are on their way."),
	think("Sending diagnostic update"),
	say("Both legs are queued."),
	event({ type: "agent_end" }),
];
const summary = { sessionId: id, host: "lab", cwd: "/work/agent-remote", title: "Leg 1 watch", agent: "pi", state: "running", busy: false, seq, createdAt: 1, lastActivity: 2 };
const session = { meta: summary, get seq() { return seq; }, replay: async () => [], historyBefore: () => ({ entries, hasOlder: false }) };
let emit;
const registry = {
	subscribe: fn => { emit = fn; return () => {}; },
	subscribeRoster: () => () => {},
	hostRoster: () => ({ hosts: ["lab"], historyHosts: [], historyAgents: {} }),
	hostStatuses: () => [],
	list: () => [summary],
	get: (wanted) => (wanted === id ? session : undefined),
	isBusy: () => false,
	ensureAttached: async () => {},
	models: async (sessionId) => ({ sessionId, models: [], available: false, reasoningLevels: [] }),
};
const server = createHttpServer({ root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)), log: () => {} });
attachWebSocket({ server, registry, presence: { attach() {}, detach() {}, drop() {} }, token: "test-token", version: "test", log: () => {} });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();

try {
	for (const width of [390, 768, 1280]) {
		const phone = width < 800;
		const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: phone, hasTouch: phone, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" });
		await context.addInitScript(() => localStorage.setItem("agent-remote.token", "test-token"));
		const page = await context.newPage();
		await page.goto(`${base}/#/s/${id}`);
		await page.waitForSelector(".item-wake");
		await page.getByText("Sending diagnostic update", { exact: true }).waitFor();

		const group = page.locator("#transcript > .item-group").first();
		const trigger = group.locator(":scope > .group-head");
		assert.equal(await trigger.innerText(), "Activity · 2 actions");
		assert.equal(await group.locator(".thinking-note").count(), 0, "completed activity starts collapsed");
		assert.equal(await page.getByText(/\d+ thoughts?/).count(), 0, "transport blocks are not presented as progress counts");
		await trigger.click();
		const notes = group.locator(".thinking-note");
		assert.equal(await notes.count(), 3, "one expansion exposes every note in the message");
		assert.equal(await group.locator(".thinking-run").count(), 0, "there is no second note-group disclosure");
		assert.equal(await notes.first().getByText(/The initial offsets differ/).isVisible(), true, "a short note is readable immediately");
		assert.equal(await notes.first().locator("summary").count(), 0, "short notes do not need a disclosure");
		assert.equal(await notes.nth(1).locator(".thinking-preview").isVisible(), true, "long notes show an excerpt before expansion");
		const preview = await notes.nth(1).locator(".thinking-preview").evaluate(el => ({ height: el.clientHeight, line: parseFloat(getComputedStyle(el).lineHeight) }));
		assert.ok(preview.height <= preview.line * 3 + 1, "long previews use at most three lines");
		assert.equal(await group.locator(".tool-summary").first().innerText(), "evaluate.py", "file actions lead with the filename");
		const file = group.locator(".tool-head").first();
		await file.click();
		assert.match(await group.locator(".tool-body").innerText(), /\/home\/common\/project\/evaluation_v1\/evaluate.py/, "the complete path remains in the details");
		await file.click();
		const more = notes.nth(1).locator("summary");
		await more.focus();
		await page.keyboard.press("Enter");
		assert.equal(await notes.nth(1).locator("details").getAttribute("open"), "");
		assert.equal(await notes.nth(1).locator(".thinking-preview").isVisible(), false, "the full body replaces its preview without repeating it");
		assert.match(await notes.nth(1).locator("details > .prose").innerText(), /ARCHIVE NOTE END$/);
		assert.equal(await more.innerText(), "Show less");
		assert.equal(await more.evaluate(el => el === document.activeElement), true, "keyboard focus remains on the disclosure");
		// Rebuilding the group for another tool must preserve the open note and focus.
		await file.click();
		assert.equal(await notes.nth(1).locator("details").getAttribute("open"), "");
		await file.click();
		await more.click();
		if (phone) {
			for (const control of [trigger, file, more]) assert.ok((await control.boundingBox()).height >= 44, "phone controls retain full touch targets");
		}
		const noteType = await notes.first().locator(".thinking-text").evaluate(el => getComputedStyle(el).color);
		const actionType = await trigger.evaluate(el => getComputedStyle(el).color);
		assert.notEqual(noteType, actionType, "notes have more contrast than activity metadata");
		assert.equal(await page.locator("math").count(), 1, "the answer renders scientific notation as math");

		// The answer is a different beat, and reads as one: more air than the
		// steps take between themselves, on both sides.
		const before = await page.evaluate(() => {
			const answer = [...document.querySelectorAll("#transcript > .item-assistant:not(.item-thinking)")].find((el) => el.innerText.startsWith("Leg 1 is still running"));
			const step = answer.previousElementSibling.getBoundingClientRect();
			return Math.round(answer.getBoundingClientRect().top - step.bottom);
		});
		assert.ok(before >= 20, `the answer stands clear of the work behind it, got ${before}px at ${width}px`);

		assert.equal(await page.locator("#transcript").evaluate((el) => el.scrollWidth <= el.clientWidth), true, "no sideways overflow");
		await trigger.scrollIntoViewIfNeeded();
		if (shots) await page.screenshot({ path: join(shots, `rhythm-${width}.png`), fullPage: true });
		if (width === 390) {
			await page.emulateMedia({ colorScheme: "dark" });
			if (shots) await page.screenshot({ path: join(shots, "rhythm-dark-390.png") });
		}
		if (width === 390) {
			const publish = value => emit(id, event(value));
			publish({ type: "agent_start" });
			const content = [{ type: "thinking", thinking: "## Checking live diagnostics\n\n" + long.repeat(4) }];
			publish({ type: "message_update", message: { role: "assistant", content } });
			const live = page.locator(".group-running").last();
			await live.locator(":scope > .group-head").click();
			const liveMore = live.locator(".thinking-more > summary");
			await liveMore.click();
			await liveMore.focus();
			content[0].thinking += " STREAM UPDATE END";
			publish({ type: "message_update", message: { role: "assistant", content } });
			await live.getByText(/STREAM UPDATE END$/).waitFor();
			assert.equal(await liveMore.evaluate(el => el === document.activeElement), true, "streaming preserves focus on the open note control");
			assert.equal(await live.locator(".thinking-more").getAttribute("open"), "", "streaming preserves the open note");
			publish({ type: "message_end", message: { role: "assistant", content } });
			publish({ type: "tool_execution_start", toolCallId: "stream-tool", toolName: "bash", args: { command: "read diagnostics" } });
			publish({ type: "tool_execution_update", toolCallId: "stream-tool", toolName: "bash", partialResult: { content: [{ type: "text", text: "diagnostic line\n".repeat(120) }] } });
			const liveTool = live.locator(".tool-head");
			await liveTool.click();
			const output = live.locator(".tool-body");
			await output.getByText(/diagnostic line/).waitFor();
			const scrollTop = await output.evaluate(el => { el.scrollTop = 200; return el.scrollTop; });
			assert.ok(scrollTop > 0, "the fixture has scrollable tool output");
			publish({ type: "tool_execution_update", toolCallId: "stream-tool", toolName: "bash", partialResult: { content: [{ type: "text", text: "diagnostic line\n".repeat(121) + "LATEST OUTPUT" }] } });
			await output.getByText(/LATEST OUTPUT/).waitFor();
			assert.equal(await output.evaluate(el => el.scrollTop), scrollTop, "new output preserves the reader's position inside the tool");
			publish({ type: "tool_execution_end", toolCallId: "stream-tool", toolName: "bash", result: { content: [{ type: "text", text: "Finished" }] } });
			publish({ type: "agent_end" });
		}
		console.log(`PASS transcript rhythm at ${width}px${phone ? " (touch)" : ""}`);
		await context.close();
	}
} finally {
	await browser.close();
	server.close();
}
