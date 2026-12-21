import { existsSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
export const WORKFLOW_VERSION = "2026-09-17.1";
/**
 * agent-remote — let the agent start and drive other agent sessions.
 *
 * Deployed to the cluster at ~/.pi/agent/extensions/agent-remote-sessions.js
 * by scripts/deploy-cluster.sh. Phase 3 of docs/agent-control-plane.md.
 *
 * Every tool here is one verb of the hub's control plane (`ControlRequest` in
 * packages/hub/src/protocol.ts), reached over a loopback HTTP port that the hub
 * reverse-forwards onto this machine with `ssh -R` — the same mechanism that
 * carries the LLM proxy. Three properties of that design shape this file:
 *
 *   1. **The caller never names itself.** The bearer token resolves to exactly
 *      one session and every verb is scoped from it, so there is no "as me"
 *      parameter to get wrong. A child that claims to be its parent gets a 403.
 *   2. **Reads come back projected, not raw.** A live transcript is ~96%
 *      `message_update` snapshots; the hub collapses them to prompts, finished
 *      messages, tool names with one-line results, and status changes. That is
 *      why `session_read` is safe to call in a loop and `--follow`-style
 *      tailing of the raw log is not offered at all.
 *   3. **Waiting is not a held turn.** `session_wait` is capped at 60 s by the
 *      hub on purpose. A child that takes an hour is waited on by ending the
 *      turn and reading again later, never by pinning this session mid-turn.
 *
 * If AGENT_REMOTE_CONTROL_URL and AGENT_REMOTE_CONTROL_TOKEN are not both set,
 * this registers nothing at all: the file lives in the user's global extensions
 * directory and must stay invisible to ordinary interactive Pi use on the
 * same account.
 *
 * **No external dependencies.** Tool `parameters` are written as plain JSON
 * Schema rather than TypeBox. Pi accepts either — it checks for TypeBox
 * metadata and falls back to a JSON-Schema path when it is absent (see
 * `hasTypeBoxMetadata` in packages/ai/src/utils/validation.ts) — and using only Node built-ins keeps this a single file that `scp` can deploy, that runs
 * identically under the Node and bun builds, and that the hub's own test suite
 * can load directly without a resolver. `renderCall`/`renderResult` are omitted
 * for the same reason: they would pull in Pi's TUI package, and the fallback
 * rendering of a text result is fine for a tool nobody watches in a TUI.
 */

const CONTROL_URL = process.env.AGENT_REMOTE_CONTROL_URL;
const CONTROL_TOKEN = process.env.AGENT_REMOTE_CONTROL_TOKEN;
const DEPTH = Number(process.env.AGENT_REMOTE_DEPTH ?? 0) || 0;
/**
 * Whether this hub can hold watches.
 *
 * Set by the hub from `[watches] enabled`, for the same reason the whole file
 * is gated on CONTROL_URL: a tool that is registered and always refused is
 * worse than a missing one — a model reads the refusal as its own mistake and
 * spends turns rephrasing before it gives up.
 */
const WATCHES = process.env.AGENT_REMOTE_WATCHES === "1";

/**
 * How long to give each verb before giving up on the hub.
 *
 * These are not uniform because the verbs are not: `session_start` returns as
 * soon as the session record exists and lets the allocation come up in the
 * background, but `session_say` waits for the child to actually be open, which
 * on a cold host means waiting out the Slurm queue. `session_wait` gets its own
 * budget, computed from the timeout asked for, plus slack for the round trip.
 */
const TIMEOUTS = {
	sessions_list: 30_000,
	models_list: 30_000,
	codex_threads: 60_000,
	codex_read: 60_000,
	session_start: 60_000,
	session_say: 200_000,
	session_read: 30_000,
	session_stop: 60_000,
	watch_create: 30_000,
	watch_list: 30_000,
	watch_cancel: 30_000,
};
const WAIT_SLACK_MS = 15_000;

/** Matches the hub's own cap (`MAX_WAIT_SECONDS` in control.ts). */
const MAX_WAIT_SECONDS = 60;

export default function (pi) {
	if (!CONTROL_URL || !CONTROL_TOKEN) return;
	let needsTitle = false;
	pi.on?.("session_start", async () => {
		needsTitle = false;
		try {
			const hello = await call("session_hello", { version: WORKFLOW_VERSION }, undefined, 10_000);
			needsTitle = hello.needsTitle === true;
		} catch { /* A legacy hub may not support handshakes yet. */ }
	});
	pi.on?.("before_agent_start", async event => {
		if (needsTitle) {
			event = { ...event, systemPrompt: event.systemPrompt + "\n\nSession naming: once you understand the user's task, call session_set_title once with a specific 4–8 word title (at most 60 characters), in the user's language. Preserve distinguishing project or scientific names. Describe the task, not a claimed result; avoid generic labels like 'Help with code'. Continue the requested work normally. If naming is unavailable, skip it." };
			needsTitle = false; // Never start a naming-only turn or keep nudging.
		}
		const roots = [...new Set([homedir(), process.cwd(), (() => { try { return realpathSync(homedir()); } catch { return homedir(); } })()])];
		const envs = roots.flatMap(root => ["miniconda3", "anaconda3", "miniforge3", ".venv"].map(name => join(root, name))).filter(existsSync);
		return { systemPrompt: `${event.systemPrompt}\n\nVerified runtime: host=${hostname()}; cwd=${process.cwd()}; home=${homedir()}; host alias=${process.env.AGENT_REMOTE_HOST ?? "unknown"}. Environment directories present: ${envs.join(", ") || "none among common locations"}. PATH absence does not prove software is uninstalled. Check the intended interpreter, modules, and these directories before reporting availability. Use bounded probes and report which environment was checked. For delegated tasks, call session_result with outcome, evidence/artifact paths, and remaining work before your final reply. If waiting for an external job, create its watch and end your turn; after wake-up verify outputs and finish the requested deliverable. Do not mark a submission as a completed evaluation.` };
	});

	// ── the one HTTP call ─────────────────────────────────────────────────────

	/**
	 * Speak one control verb.
	 *
	 * Throws on refusal, which is what Pi reads as a failed tool call — and
	 * the hub's refusals are written to be read by an agent: they say what was
	 * refused and what would work instead. Passing that string through unchanged
	 * is better than any wrapper this file could invent.
	 */
	async function call(op, params, signal, timeoutMs) {
		// Checked before the listener is attached, not instead of it: an
		// already-aborted signal never fires `abort` again, so a tool cancelled
		// before it started would otherwise run the call to completion and report
		// success for work the user had already called off.
		if (signal?.aborted) throw new Error(`${op} was cancelled`);

		const controller = new AbortController();
		const abort = () => controller.abort();
		signal?.addEventListener?.("abort", abort, { once: true });
		const timer = setTimeout(abort, timeoutMs);
		try {
			const res = await fetch(`${CONTROL_URL}/control`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${CONTROL_TOKEN}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ op, ...params }),
				signal: controller.signal,
			});
			let body;
			try {
				body = await res.json();
			} catch {
				body = {};
			}
			if (!res.ok || body.ok === false) {
				throw new Error(body.error || `${op} failed (HTTP ${res.status})`);
			}
			return body;
		} catch (err) {
			if (signal?.aborted) throw new Error(`${op} was cancelled`);
			if (controller.signal.aborted) {
				throw new Error(`${op} got no answer from the hub within ${Math.round(timeoutMs / 1000)}s`);
			}
			// A network-level failure here is almost always the tunnel, not the
			// hub: this port only exists because of an `ssh -R` that can be torn
			// down and rebuilt under us. Say so, because "fetch failed" sends an
			// agent looking in entirely the wrong place.
			if (err instanceof TypeError) {
				throw new Error(
					`cannot reach the hub's control port at ${CONTROL_URL} (${err.message}) — ` +
						"the ssh tunnel carrying it is probably being rebuilt; this session is unaffected, so retry shortly",
				);
			}
			throw err;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener?.("abort", abort);
		}
	}

	const text = (body, details) => ({ content: [{ type: "text", text: body }], details: details ?? {} });

	pi.registerTool({
		name: "session_set_title", label: "Name this session",
		promptSnippet: "Give this session a concise task title once the task is clear",
		description: "Suggest a specific 4–8 word title, at most 60 characters, in the user's language. Keep distinguishing project names. Only names your own session, once; manual, parent-supplied and existing generated titles are protected. If the title is kept, continue your work without retrying.",
		parameters: { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 60 } }, required: ["title"], additionalProperties: false },
		async execute(_id, { title }, signal) {
			const body = await call("session_set_title", { title }, signal, 5_000);
			needsTitle = false;
			return text(body.updated ? `Session named: ${body.title}` : `Session title kept: ${body.title}. Continue without retrying.`, body);
		}
	});

	pi.registerTool({
		name: "session_result", label: "Record task outcome",
		promptSnippet: "Record the verified outcome and artifacts of a delegated task",
		description: "Record your delegated task outcome before your final reply. completed means the requested deliverable is verified. Use partial with remainingWork for unfinished work, or failed with the reason. For a running external job, create a watch and end the turn instead; resume and finish on wake-up.",
		parameters: {
			type: "object", properties: {
				status: { type: "string", enum: ["completed", "partial", "failed"] },
				summary: { type: "string" }, artifacts: { type: "array", items: { type: "string" } }, remainingWork: { type: "string" }
			}, required: ["status", "summary"], additionalProperties: false
		},
		async execute(_id, params, signal) {
			const body = await call("session_result", params, signal, 30_000);
			return text(`Task outcome recorded: ${body.task.status}. End your turn with a concise report.`, body);
		}
	});
	// ── tools ─────────────────────────────────────────────────────────────────

	pi.registerTool({
		name: "session_start",
		label: "Start session",
		description:
			"Start another agent session on a cluster host and give it a task. Returns immediately with a " +
			"sessionId; the allocation comes up in the background and may sit in the Slurm queue for minutes, " +
			"so the new session is not ready the moment this returns; by default the hub watches it and wakes " +
			"you when it finishes. The new " +
			"session is a full session: it has its own transcript, it survives this one, and the user can open " +
			"it on their phone and take over. " +
			`This session is at delegation depth ${DEPTH}; the hub caps depth and how many children one ` +
			"session may run, and refuses past either with a message saying so.",
		promptSnippet: "Start another agent session on a cluster host and hand it a task",
		promptGuidelines: [
			"Use session_start to run work on the cluster as another agent, never `salloc`/`sbatch` with an agent inside it — an allocation made that way is invisible to the hub, is never renewed or released, and produces no transcript anyone can read.",
			"When the user names an agent, pass its configured name in agent (Codex: codex; Pi: pi). Omitting agent uses the host default, regardless of the task or title. Report the agent returned by the tool.",
			"When the user names a model, pass it in model as provider/id or provider/id:level, and its reasoning effort in effort. A child does NOT inherit your model — omitting it uses the host default — so pass your own model explicitly if the task needs the capability you are running on.",
			"Delegate at the host default unless something specific argues otherwise: routine preparation, execution and reporting are cheap work, and most of a long task is routine. Spend a stronger model or a higher effort on the step where a silent mistake would invalidate everything after it — a labelling convention, a leakage check, a scientific judgement — and split that step into its own child rather than raising the effort of the whole task.",
			"effort above the host default must come with effortReason naming the specific risk that needs it. If you cannot name one, the default is the right choice; call models_list if you do not know what this host runs or what it defaults to.",
			"After session_start, END YOUR TURN. The hub watches the child for you and starts a new turn on you when it finishes, so there is nothing to wait for and nothing to poll; use session_read only when you want its output before then.",
		],
		parameters: {
			type: "object",
			properties: {
				task: {
					type: "string",
					description:
						"The first prompt for the new session. Include task boundaries, completion criteria, relevant environment paths, and expected artifacts. Write a complete, standalone brief: the new " +
						"agent starts with an empty context and cannot see this conversation.",
				},
				host: {
					type: "string",
					description:
						"Configured host to run on. Defaults to this session's own host. Use sessions_list to see " +
						"what other sessions are running on, and pick a bigger host when the task needs more cores.",
				},
				cwd: { type: "string", description: "Working directory for the new session. Defaults to the host's configured default." },
				agent: {
					type: "string",
					description: "Configured agent to run, such as codex or pi. Set this when the user requests a particular agent. Defaults to the host's configured agent; mentioning Codex in the task or title does not select it.",
				},
				title: { type: "string", description: "Short label shown in the user's session list. Defaults to the first line of the task." },
				model: {
					type: "string",
					description:
						"Pin the new session to a model, as provider/id (for example openai-codex/gpt-5.6-sol). " +
						"Defaults to the host's configured model — NOT to yours, so a child does not inherit your " +
						"model unless you name it. Set it when the task wants a different capability than the host " +
						"default, or when the user asked for one. models_list shows what this host runs; the hub " +
						"refuses anything else and lists the alternatives.",
				},
				effort: {
					type: "string",
					enum: ["low", "medium", "high", "xhigh"],
					description:
						"Reasoning effort for the new session. Omit it to take the host's default, which is the " +
						"right choice for routine work — it is NOT the model's own default, which on some models is " +
						"the most expensive setting they have. Cost per token rises steeply with this, so raise it " +
						"only for a step where a silent error would invalidate the work, and lower it (low) for " +
						"mechanical file-shuffling. Applies to whichever model the child runs, including the host " +
						"default, so \"the usual model, but cheaper\" is effort alone with no model.",
				},
				effortReason: {
					type: "string",
					description:
						"Why this task needs more effort than the host default — required when effort is above it, " +
						"and one short sentence naming the specific risk, not a restatement of the task. It is " +
						"recorded with the session so the user can see what the extra reasoning was bought for.",
				},
				watch: {
					type: "boolean",
					description:
						"Whether the hub should wake you when this child finishes. Defaults to true, which is almost always " +
						"what you want: it is what lets you end your turn instead of polling. Pass false only for a child " +
						"whose result you will never read.",
				},
			},
			required: ["task"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call(
				"session_start",
				{
					task: params.task,
					host: params.host,
					cwd: params.cwd,
					title: params.title,
					agent: params.agent,
					model: params.model,
					effort: params.effort,
					effortReason: params.effortReason,
					watch: params.watch,
				},
				signal,
				TIMEOUTS.session_start,
			);
			// The follow-up sentence is the point of this tool result. Told only that
			// a session exists, an agent waits for it by polling or by ending the turn
			// and going quiet; told that it will be woken, it can do neither.
			const next = body.watchId
				? "The hub is watching it and will start a new turn on you when it finishes, so END YOUR TURN now " +
					"unless you have other work to do — do not poll it. A turn that says it came from a watch is the " +
					"hub, not the user: carry on from here rather than greeting them."
				: `Nothing is watching it, so read it with session_read({ sessionId: "${body.sessionId}" }) when you next need its output.`;
			// The effort is spelled out rather than left inside the pin string: the
			// hub now resolves an unqualified model to a level, and a parent that
			// cannot see which one it got cannot tell a deliberate choice from a
			// default it never made.
			const effort = body.effort && !String(body.model ?? "").endsWith(`:${body.effort}`)
				? ` at ${body.effort} effort` : "";
			return text(
				`Started session ${body.sessionId}${body.agent ? ` with agent ${body.agent}` : ""}` +
					`${body.model ? ` on ${body.model}` : ""}${effort} on ${body.host} in ${body.cwd}.\n` +
					`It is coming up now — an allocation can take minutes. ${next}`,
				body,
			);
		},
	});

	pi.registerTool({
		name: "sessions_list",
		label: "List sessions",
		description:
			"List the agent sessions you can see: this one and everything started below it. Sessions started " +
			"by other people or by the user's phone are not included.",
		promptSnippet: "List the agent sessions started from this one",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_id, _params, signal) {
			const body = await call("sessions_list", {}, signal, TIMEOUTS.sessions_list);
			const sessions = body.sessions ?? [];
			if (!sessions.length) return text("No sessions visible from here.", body);
			return text(sessions.map(formatSummary).join("\n"), body);
		},
	});

	pi.registerTool({
		name: "models_list",
		label: "List models",
		description:
			"List the models a new session can be started on for one host, with the reasoning efforts each " +
			"offers and the model and effort this host uses when you name none. Call it before choosing " +
			"anything other than the default — the hub refuses a model the host cannot run, and the default " +
			"is usually the right answer anyway.",
		promptSnippet: "List the models a delegated session could run on",
		promptGuidelines: [
			"Check models_list rather than naming a model from memory: the catalogue is per host and changes without this session being told.",
			"Prefer the model marked as the host default. Pick another only for a capability it lacks, and say which in the task brief.",
		],
		parameters: {
			type: "object",
			properties: {
				host: { type: "string", description: "Host to list for. Defaults to this session's own host." },
				agent: { type: "string", description: "Agent the models must run under, such as codex or pi. Defaults to the host's." },
			},
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call("models_list", { host: params.host, agent: params.agent }, signal, TIMEOUTS.models_list);
			return text(formatModels(body), body);
		},
	});

	pi.registerTool({
		name: "session_read",
		label: "Read session",
		description:
			"Read a session's transcript, projected down to prompts, finished assistant messages, tool names " +
			"with one-line results, and status changes — never the raw event stream. Pass the `seq` it returns " +
			"back as `since` to read on from where you stopped; call it with no `since` to read from the start.",
		promptSnippet: "Read another session's transcript, projected to a summary",
		promptGuidelines: [
			"When session_read reports output was truncated, call it again with `since` set to the `seq` it returned rather than raising `limit` — the cap drops the newest entries, so continuing from the cursor loses nothing.",
		],
		parameters: {
			type: "object",
			properties: {
				sessionId: { type: "string", description: "The session to read. Must be this session or one below it." },
				since: { type: "number", description: "Read only entries after this seq. Use the seq from a previous read." },
				limit: { type: "number", description: "Maximum entries to return. The hub applies its own lower cap." },
			},
			required: ["sessionId"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call(
				"session_read",
				{ sessionId: params.sessionId, since: params.since, limit: params.limit },
				signal,
				TIMEOUTS.session_read,
			);
			return text(formatRead(body, params.since ?? 0), body);
		},
	});

	pi.registerTool({
		name: "session_wait",
		label: "Wait for session",
		description:
			`Wait up to ${MAX_WAIT_SECONDS} seconds for a session to go idle with something new to say, then ` +
			"return whatever it produced. This is a short poll for \"is it up yet\", not a way to wait out a " +
			"long job: it returns done=false if the session is still working, and a session queued or still " +
			"starting is treated as working no matter how quiet its log is.",
		promptSnippet: "Briefly wait for another session to finish what it is doing",
		promptGuidelines: [
			"Do not call session_wait repeatedly to wait out work that takes longer than a couple of minutes — end your turn instead and read the session later; holding this turn open burns context on nothing and dies with the allocation.",
		],
		parameters: {
			type: "object",
			properties: {
				sessionId: { type: "string", description: "The session to wait on. Must be this session or one below it." },
				since: { type: "number", description: "Consider the session idle only once it has produced something after this seq." },
				timeoutSeconds: { type: "number", description: `Seconds to wait, capped at ${MAX_WAIT_SECONDS}.` },
			},
			required: ["sessionId"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const seconds = Math.min(Math.max(Number(params.timeoutSeconds) || 20, 1), MAX_WAIT_SECONDS);
			const body = await call(
				"session_wait",
				{ sessionId: params.sessionId, since: params.since, timeoutSeconds: seconds },
				signal,
				seconds * 1000 + WAIT_SLACK_MS,
			);
			const head = body.done
				? "The session is idle (no task turn is running)."
				: `No idle state reached within ${seconds}s. Read busy and task status below; unread output is separate.`;
			return text(`${head}\n\n${formatRead(body, params.since ?? 0)}`, body);
		},
	});

	pi.registerTool({
		name: "session_say",
		label: "Prompt session",
		description:
			"Send a message to a session you started. If it is mid-answer the message steers that answer rather " +
			"than queueing behind it. May take a while to return on a cold host, because it waits for the " +
			"session's agent to actually be running before it can deliver anything.",
		promptSnippet: "Send a follow-up message to a session you started",
		parameters: {
			type: "object",
			properties: {
				sessionId: { type: "string", description: "The session to prompt. Only sessions you started, not this one and not a sibling." },
				message: { type: "string", description: "What to say to it." },
			},
			required: ["sessionId", "message"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call("session_say", { sessionId: params.sessionId, message: params.message }, signal, TIMEOUTS.session_say);
			return text(
				body.watchId ? "Task accepted; the hub will resume this conversation with the result. End your turn unless you have independent work." : `Sent. No automatic watch was created; read the reply with session_read({ sessionId: "${params.sessionId}" }).`,
				{ sessionId: params.sessionId },
			);
		},
	});

	pi.registerTool({
		name: "session_stop",
		label: "Stop session",
		description:
			"Close a session you started, releasing it. Its transcript is kept and stays readable by the user; " +
			"the agent process is not. Stop sessions you are finished with — they count against how many you " +
			"are allowed to run at once.",
		promptSnippet: "Close a session you started",
		parameters: {
			type: "object",
			properties: {
				cancel: { type: "boolean", description: "Explicitly cancel unfinished work. Omit for normal cleanup; completed tasks release capacity automatically." },
				sessionId: { type: "string", description: "The session to stop. Only sessions you started." },
			},
			required: ["sessionId"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			await call("session_stop", { sessionId: params.sessionId, cancel: params.cancel }, signal, TIMEOUTS.session_stop);
			return text(
				`Stopped ${params.sessionId}. Its transcript is archived, not deleted — the user can still open it, ` +
					"and it no longer counts against your session limit.",
				{ sessionId: params.sessionId },
			);
		},
	});
	// ── watches ───────────────────────────────────────────────────────────────
	//
	// The answer to "wait for this to finish" for anything slower than a minute.
	// Polling in a loop pins this turn for hours, burns context on nothing and
	// dies with the allocation; a watch is owned by the hub, survives all three,
	// and costs no tokens between firing. So the shape of the work is: create a
	// watch, END THE TURN, get woken.

	if (WATCHES) {
		pi.registerTool({
			name: "watch_create",
			label: "Watch for something",
			description:
				"Ask the hub to watch something and wake you when it happens, so you can end this turn instead of " +
				"waiting. Use it for anything slower than a minute: a Slurm job you submitted, a session you " +
				"started, a command whose output will change, a codex thread finishing. The hub polls from the " +
				"always-on machine, so it keeps watching after this allocation ends and after a hub restart. " +
				"When it fires you are given a new turn whose text says it came from a watch — that is not the " +
				"user speaking, so continue the work rather than greeting them.",
			promptSnippet: "Have the hub watch something slow and wake you when it happens",
			promptGuidelines: [
				"To wait for anything slower than about a minute — a Slurm job, a long child session — create a watch with watch_create and then END YOUR TURN. Do not loop on session_wait or sleep: holding the turn open burns context on nothing and dies with the allocation.",
				"After submitting a job with sbatch, watch it with watch_create({ kind: \"slurm_job\", spec: { jobId } }) rather than polling squeue yourself.",
			],
			parameters: {
				type: "object",
				properties: {
					kind: {
						type: "string",
						enum: ["session", "slurm_job", "command", "codex_thread"],
						description:
							"session — another session finishing its turn. slurm_job — a job reaching a terminal state, " +
							"read from sacct rather than guessed from squeue going quiet. command — a shell command on the " +
							"login node whose exit code changes or whose output matches a regex. codex_thread — a codex " +
							"conversation completing its task, without adopting it.",
					},
					spec: {
						type: "object",
						description:
							"What to watch, by kind: { sessionId } | { jobId } or { jobName } | { command, match? } | { threadId }.",
						properties: {
							sessionId: { type: "string" },
							jobId: { type: "string" },
							jobName: { type: "string" },
							command: { type: "string" },
							match: { type: "string", description: "Regex over stdout. Without it, a change in exit code is the signal." },
							threadId: { type: "string" },
						},
						additionalProperties: false,
					},
					host: { type: "string", description: "Which cluster to ask. Defaults to this session's own host. Unused for kind=session." },
					sink: {
						type: "string",
						description:
							"Where the answer goes: \"session:<id>\" wakes that session (default: this one), \"phone\" tells the user. " +
							"Use phone when the user asked to be told; use the default when you are the one waiting.",
					},
					notifyOn: {
						type: "string",
						enum: ["terminal", "change"],
						description: "\"terminal\" (default) fires once when it is finally done; \"change\" fires on every state change.",
					},
					intervalSeconds: { type: "number", description: "How often to check. The hub applies its own floor." },
					oneShot: { type: "boolean", description: "Delete the watch after it fires. Default true." },
					label: { type: "string", description: "What to call it in the notification, e.g. \"the 512-core run\"." },
				},
				required: ["kind", "spec"],
				additionalProperties: false,
			},
			async execute(_id, params, signal) {
				const body = await call(
					"watch_create",
					{
						kind: params.kind,
						spec: params.spec,
						host: params.host,
						sink: params.sink,
						notifyOn: params.notifyOn,
						intervalSeconds: params.intervalSeconds,
						oneShot: params.oneShot,
						label: params.label,
					},
					signal,
					TIMEOUTS.watch_create,
				);
				const watch = body.watch ?? {};
				const woken = String(watch.sink ?? "").startsWith("session:");
				return text(
					`Watching ${describeWatch(watch)} every ${watch.intervalSeconds}s until ${new Date(watch.expiresAt).toISOString()}.\n` +
						(woken
							? "End your turn now. You will be given a new turn when it fires — nothing more is needed from you until then."
							: "The user will be told when it fires.") +
						`\nCancel it with watch_cancel({ watchId: "${watch.watchId}" }).`,
					body,
				);
			},
		});

		pi.registerTool({
			name: "watch_list",
			label: "List watches",
			description:
				"List the watches this session created, with what each last saw. A watch reported as failing has " +
				"been unable to check for a while — that is said out loud rather than left to look like quiet.",
			promptSnippet: "List the watches this session has running",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute(_id, _params, signal) {
				const body = await call("watch_list", {}, signal, TIMEOUTS.watch_list);
				const watches = body.watches ?? [];
				if (!watches.length) return text("No watches running.", body);
				return text(watches.map(formatWatch).join("\n"), body);
			},
		});

		pi.registerTool({
			name: "watch_cancel",
			label: "Cancel watch",
			description:
				"Stop a watch this session created. Do this when the thing it was waiting for stopped mattering — " +
				"watches count against a per-session limit, and one that fires after you no longer care costs a turn.",
			promptSnippet: "Stop a watch this session created",
			parameters: {
				type: "object",
				properties: { watchId: { type: "string", description: "From watch_create or watch_list." } },
				required: ["watchId"],
				additionalProperties: false,
			},
			async execute(_id, params, signal) {
				await call("watch_cancel", { watchId: params.watchId }, signal, TIMEOUTS.watch_cancel);
				return text(`Cancelled ${params.watchId}.`, { watchId: params.watchId });
			},
		});
	}

	// ── codex history ─────────────────────────────────────────────────────────
	//
	// A codex thread is a conversation on the cluster's filesystem, not a hub
	// session — reading one creates nothing and costs nothing. It becomes a
	// session only when adopted, which is what makes it promptable and puts it
	// in the user's list.

	pi.registerTool({
		name: "codex_threads",
		label: "List codex threads",
		description:
			"List the user's own codex conversations on a cluster host — the ones they started in a terminal, " +
			"newest first. These are history, not running sessions: listing one costs nothing and starts nothing. " +
			"Use codex_read to see what a thread contains, and session_start with its threadId to continue it.",
		promptSnippet: "List the user's past codex conversations on a host",
		parameters: {
			type: "object",
			properties: {
				host: { type: "string", description: "Which host's history to list. Defaults to this session's own host." },
			},
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call("codex_threads", { host: params.host }, signal, TIMEOUTS.codex_threads);
			const threads = body.threads ?? [];
			if (!threads.length) return text(`No codex history on ${body.host}.`, body);
			return text(threads.map(formatThread).join("\n"), body);
		},
	});

	pi.registerTool({
		name: "codex_read",
		label: "Read codex thread",
		description:
			"Read a past codex conversation, projected the same way session_read projects a session: prompts, " +
			"finished answers, and tool calls with one-line results. Pass the returned cursor back as `since` to " +
			"read on. Reading does not resume the thread and does not spend anything on the model.",
		promptSnippet: "Read one of the user's past codex conversations",
		promptGuidelines: [
			"Use codex_read to find out what a past codex thread was about before suggesting the user continue it — reading is free, resuming is not.",
		],
		parameters: {
			type: "object",
			properties: {
				threadId: { type: "string", description: "From codex_threads." },
				host: { type: "string", description: "Defaults to this session's own host." },
				since: { type: "number", description: "Read only entries after this cursor." },
				limit: { type: "number", description: "Maximum entries. The hub applies its own lower cap." },
			},
			required: ["threadId"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call(
				"codex_read",
				{ threadId: params.threadId, host: params.host, since: params.since, limit: params.limit },
				signal,
				TIMEOUTS.codex_read,
			);
			const lines = (body.entries ?? []).map((e) => `[${e.seq}] ${e.kind}: ${e.text}`);
			if (!lines.length) return text(`Nothing after cursor ${params.since ?? 0} in ${params.threadId}.`, body);
			const footer = body.truncated
				? `— capped: read on with since=${body.cursor}.`
				: `— end of thread. Cursor ${body.cursor}.`;
			return text(`${lines.join("\n")}\n${footer}`, body);
		},
	});

	pi.registerTool({
		name: "codex_adopt",
		label: "Continue codex thread",
		description:
			"Continue one of the user's past codex conversations as a real session: same thread, same history, now " +
			"supervised by the hub and open on their phone. Returns immediately with a sessionId; drive it with " +
			"session_say and session_read like any other session. Use this rather than repeating the work — the " +
			"thread already knows what was done.",
		promptSnippet: "Continue a past codex conversation as a live session",
		promptGuidelines: [
			"Use codex_adopt when the user wants to carry on earlier codex work, rather than starting a fresh session that has to rediscover the context.",
		],
		parameters: {
			type: "object",
			properties: {
				threadId: { type: "string", description: "From codex_threads." },
				task: { type: "string", description: "What to say to it first, in the user's own words wherever possible." },
				host: { type: "string", description: "Where the thread lives. Defaults to this session's own host." },
				cwd: { type: "string", description: "Working directory. Defaults to the host's default, not the thread's original one." },
				title: { type: "string", description: "Short label for the user's session list." },
			},
			required: ["threadId", "task"],
			additionalProperties: false,
		},
		async execute(_id, params, signal) {
			const body = await call(
				"session_start",
				{
					task: params.task,
					host: params.host,
					cwd: params.cwd,
					title: params.title,
					threadId: params.threadId,
					agent: "codex",
				},
				signal,
				TIMEOUTS.session_start,
			);
			return text(
				`Continuing codex thread ${params.threadId} as session ${body.sessionId} on ${body.host}.\n` +
					"It keeps the whole earlier conversation. Read it with " +
					`session_read({ sessionId: "${body.sessionId}" }).`,
				body,
			);
		},
	});
}

// ── formatting ────────────────────────────────────────────────────────────────
//
// The hub hands back structured JSON. Handing that to a model verbatim spends
// its context on braces, so everything below turns a response into the fewest
// lines that still carry the seq an agent needs to continue from.

/**
 * The model menu, as few lines as will still support a choice.
 *
 * Ordered by the host's configured ladder because that order was written by a
 * person; models the hub only knows from a live catalogue follow, unranked. No
 * price is printed unless the agent published one — subscription routes report
 * zero, and "$0" would read as a licence to take the biggest model on the list.
 */
function formatModels(body) {
	const lines = [];
	if (body.default) {
		lines.push(`Default for ${body.host}${body.agent ? ` (${body.agent})` : ""}: ${body.default} — this is what you get when you name no model and no effort.`);
	} else {
		lines.push(`No configured default model for ${body.host}${body.agent ? ` (${body.agent})` : ""}.`);
	}
	if (body.defaultEffort) lines.push(`Unqualified models are started at ${body.defaultEffort} effort; anything above it needs effortReason.`);
	const models = body.models ?? [];
	const ranked = [...models].sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99) || a.id.localeCompare(b.id));
	for (const model of ranked) {
		const bits = [`- ${model.id}`];
		if (model.isDefault) bits.push("(host default)");
		if (model.efforts?.length) bits.push(`efforts: ${model.efforts.join(", ")}`);
		if (model.contextWindow) bits.push(`context: ${Math.round(model.contextWindow / 1000)}k`);
		if (model.cost) bits.push(`$${model.cost.input}/${model.cost.output} per Mtok in/out`);
		lines.push(bits.join("  "));
	}
	if (models.some((model) => !model.cost)) {
		lines.push("Models with no price shown are on a subscription route that publishes none — cost still rises with effort and with model size.");
	}
	if (body.detail) lines.push(body.detail);
	return lines.join("\n");
}

function formatThread(t) {
	const bits = [t.threadId];
	if (t.name) bits.push(`"${t.name}"`);
	if (t.cwd) bits.push(`in ${t.cwd}`);
	if (t.modified) bits.push(`last touched ${ago(t.modified)}`);
	return `- ${bits.join("  ")}`;
}

function describeWatch(watch) {
	const spec = watch.spec ?? {};
	switch (watch.kind) {
		case "session":
			return `session ${spec.sessionId}`;
		case "slurm_job":
			return `job ${spec.jobId ?? spec.jobName}${watch.host ? ` on ${watch.host}` : ""}`;
		case "codex_thread":
			return `codex thread ${spec.threadId}${watch.host ? ` on ${watch.host}` : ""}`;
		default:
			return `\`${spec.command}\`${watch.host ? ` on ${watch.host}` : ""}${spec.match ? ` for /${spec.match}/` : ""}`;
	}
}

function formatWatch(watch) {
	const bits = [`${watch.watchId}  ${describeWatch(watch)}`];
	if (watch.label) bits.push(`"${watch.label}"`);
	// Last seen, or the absence of it, is the whole reason to list watches: it is
	// how "still waiting" is told apart from "has not managed to look yet".
	bits.push(watch.lastState ? `last seen ${watch.lastState}` : "not checked yet");
	if (watch.failing) bits.push("FAILING — cannot be checked at the moment");
	bits.push(`→ ${watch.sink}`);
	return `- ${bits.join("  ")}`;
}

function formatSummary(s) {
	const bits = [`${s.sessionId}  [${s.state}]  ${s.host}`];
	if (s.agent) bits.push(`agent=${s.agent}`);
	// What a session costs to run is a property of the session, and until this
	// was printed the only way to find out was to ask the user what their phone
	// showed.
	if (s.model) bits.push(`model=${s.model}`);
	if (s.title) bits.push(`"${s.title}"`);
	if (s.detail) bits.push(`(${s.detail})`);
	// Not "started by agent": the hub's own `detail` for a healthy session is the
	// string "agent started", and the two sat next to each other saying opposite
	// things — one about the agent process, one about who asked for it.
	if (s.parentId) bits.push(`child of ${s.parentId}`);
	if (s.lastActivity) bits.push(`last active ${ago(s.lastActivity)}`);
	return `- ${bits.join("  ")}`;
}

function formatRead(body, since) {
	const task = body.task;
	const prefix = `busy=${Boolean(body.busy ?? body.streaming)}, hasNewOutput=${Boolean(body.hasNewOutput ?? body.entries?.length)}` + (task ? `, task=${task.status} (${task.id})${task.summary ? "\n" + task.summary : ""}${task.remainingWork ? "\nRemaining: " + task.remainingWork : ""}` : "");
	return prefix + "\n" + formatReadEntries(body, since);
}
function formatReadEntries(body, since) {
	const entries = body.entries ?? [];
	const lines = entries.map((e) => `[${e.seq}] ${e.kind}: ${e.text}`);

	// The state line is not decoration. "no entries" means two entirely different
	// things depending on it — a job still in the queue has said nothing yet, a
	// running session that has said nothing is genuinely idle — and an agent
	// reading only the entries cannot tell those apart.
	const status = [`state=${body.state}`];
	if (body.streaming) status.push("mid-answer");
	if (body.state === "starting" || body.state === "queued") status.push("the allocation is not up yet, so silence here is expected");

	if (!lines.length) {
		return `No new output${since ? ` since seq ${since}` : ""}. ${status.join(", ")}. Cursor stays at ${body.seq}.`;
	}

	const footer = body.truncated
		? `— ${status.join(", ")}. Output was capped: call session_read again with since=${body.seq} for the rest.`
		: `— ${status.join(", ")}. Continue from since=${body.seq}.`;
	return `${lines.join("\n")}\n${footer}`;
}

function ago(ts) {
	const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
	if (seconds < 90) return `${seconds}s ago`;
	const minutes = Math.round(seconds / 60);
	return minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}
