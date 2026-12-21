// Read-only /ops/v1/* API: loopback isolation, dedicated revocable token,
// session/watch/overview endpoints, and bounded tail + forward transcript reads.
//
//   node test/ops-api.mjs
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpServer } from "../packages/hub/dist/http.js";
import { createOpsRoute } from "../packages/hub/dist/ops.js";
import { SessionLog } from "../packages/hub/dist/session-log.js";
import { SessionRegistry } from "../packages/hub/dist/session-registry.js";

const stateDir = mkdtempSync(join(tmpdir(), "ops-api-"));
const phoneToken = "phone-pairing-secret-token-123456";
const opsToken = "ops-readonly-secret-token-abcdef987654";
const tokenPath = join(stateDir, "ops-token");

const config = {
	stateDir,
	hosts: {},
	llm: { proxy: false, proxyPort: 8787 },
	supervision: { heartbeatSeconds: 20, idleGraceMinutes: 30, renewBeforeMinutes: 15 },
	watches: { enabled: true },
	agentControl: { enabled: false, port: 8788 },
};

const registry = new SessionRegistry(config, () => {});
const sessionsDir = join(stateDir, "sessions");

const liveId = "11111111-1111-4111-8111-111111111111";
const archivedId = "22222222-2222-4222-8222-222222222222";
const failedId = "33333333-3333-4333-8333-333333333333";

const live = new SessionLog(sessionsDir, {
	sessionId: liveId,
	host: "lab@cnode04",
	publicHost: "lab",
	agent: "codex",
	title: "Diamond NEB convergence check",
	cwd: "/home/alice/projects/diamond",
	createdAt: Date.now() - 60_000,
	createdBy: "phone",
	piAccounts: { openai: "acct-secret" },
	task: { id: "t1", status: "waiting", remainingWork: "Wait for job 12345", updatedAt: Date.now() },
});
live.append({ type: "event", sessionId: liveId, event: { type: "user_message", text: "First prompt on diamond" } });
live.append({
	type: "event",
	sessionId: liveId,
	event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "First reply done." }] } },
});
live.append({ type: "event", sessionId: liveId, event: { type: "user_message", text: "Second prompt check barriers" } });
live.append({
	type: "event",
	sessionId: liveId,
	event: {
		type: "tool_execution_end",
		toolCallId: "tc1",
		toolName: "bash",
		result: { content: [{ type: "text", text: "barrier=0.55 eV" }] },
	},
});
live.append({
	type: "event",
	sessionId: liveId,
	event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Barrier is 0.55 eV." }] } },
});
live.state = "running";
registry.sessions.set(liveId, live);

const archived = new SessionLog(sessionsDir, {
	sessionId: archivedId,
	host: "mycluster",
	agent: "atom-cli",
	title: "Completed cold starts",
	cwd: "/home/alice/runs/cold-starts",
	createdAt: Date.now() - 120_000,
	createdBy: "phone",
	task: { id: "t2", status: "completed", summary: "All 104 runs finished", updatedAt: Date.now() - 30_000 },
});
archived.state = "archived";
registry.sessions.set(archivedId, archived);

const failed = new SessionLog(sessionsDir, {
	sessionId: failedId,
	host: "lab",
	agent: "atom-cli",
	title: "Broken proxy run",
	cwd: "~/",
	createdAt: Date.now() - 90_000,
	createdBy: "agent",
	task: { id: "t3", status: "failed", summary: "Readiness probe timed out", updatedAt: Date.now() - 10_000 },
});
failed.state = "dead";
registry.sessions.set(failedId, failed);

const fakeWatches = {
	snapshot() {
		return [
			{
				watchId: "w_active01",
				sessionId: liveId,
				status: "active",
				kind: "slurm_job",
				host: "lab",
				spec: { jobId: "12345" },
				sink: `session:${liveId}`,
				label: "NEB job",
				intervalSeconds: 120,
				oneShot: true,
				createdAt: Date.now() - 10_000,
				expiresAt: Date.now() + 3_600_000,
				lastState: "RUNNING",
				failing: false,
			},
			{
				watchId: "w_fired02",
				sessionId: archivedId,
				status: "fired",
				kind: "slurm_job",
				host: "mycluster",
				spec: { jobId: "99999" },
				sink: "phone",
				label: "Old job",
				intervalSeconds: 120,
				oneShot: true,
				createdAt: Date.now() - 100_000,
				expiresAt: Date.now() + 3_600_000,
				lastState: "COMPLETED",
				failing: false,
			},
		];
	},
};

const opsRoute = createOpsRoute({
	stateDir,
	phoneToken,
	registry,
	watches: fakeWatches,
	log: () => {},
});

const server = createHttpServer({
	root: join(stateDir, "empty-dist"),
	log: () => {},
	routes: [opsRoute],
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

function request(path, { method = "GET", headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ hostname: "127.0.0.1", port, path, method, headers },
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = raw ? JSON.parse(raw) : null;
					} catch {}
					resolve({ status: res.statusCode, headers: res.headers, raw, json });
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}

try {
	// 1. Inert when ops-token does not exist
	const disabled = await request("/ops/v1/sessions", { headers: { authorization: `Bearer ${opsToken}` } });
	assert.equal(disabled.status, 404);

	// 2. Refused when permissions are group/world readable
	writeFileSync(tokenPath, `${opsToken}\n`, { mode: 0o644 });
	chmodSync(tokenPath, 0o644);
	const loosePerm = await request("/ops/v1/sessions", { headers: { authorization: `Bearer ${opsToken}` } });
	assert.equal(loosePerm.status, 404);

	// 3. Refused when ops-token reuses the phone pairing token
	writeFileSync(tokenPath, `${phoneToken}\n`, { mode: 0o600 });
	chmodSync(tokenPath, 0o600);
	const reusedPhone = await request("/ops/v1/sessions", { headers: { authorization: `Bearer ${phoneToken}` } });
	assert.equal(reusedPhone.status, 404);

	// 4. Valid dedicated token
	writeFileSync(tokenPath, `${opsToken}\n`, { mode: 0o600 });
	chmodSync(tokenPath, 0o600);
	const auth = { authorization: `Bearer ${opsToken}` };

	// Wrong/missing bearer rejected
	assert.equal((await request("/ops/v1/sessions")).status, 401);
	assert.equal((await request("/ops/v1/sessions", { headers: { authorization: `Bearer ${phoneToken}` } })).status, 401);

	// Proxied / non-loopback Host rejected
	assert.equal((await request("/ops/v1/sessions", { headers: { ...auth, "x-forwarded-for": "1.2.3.4" } })).status, 404);
	assert.equal((await request("/ops/v1/sessions", { headers: { ...auth, host: "alice.agent.example.org:8443" } })).status, 404);

	// Mutations rejected
	const postRes = await request("/ops/v1/sessions", { method: "POST", headers: auth });
	assert.equal(postRes.status, 405);
	assert.equal(postRes.headers.allow, "GET, HEAD");

	// Overview
	const overview = await request("/ops/v1/overview", { headers: auth });
	assert.equal(overview.status, 200);
	assert.equal(overview.headers["cache-control"], "no-store");
	assert.equal(overview.json.sessionCounts.total, 3);
	assert.equal(overview.json.sessionCounts.active, 1);
	assert.equal(overview.json.recentFailed.length, 1);
	assert.equal(overview.json.recentFailed[0].sessionId, failedId);
	assert.equal(overview.json.watches.live, 1);

	// Sessions list & filters + sanitization
	const labSessions = await request("/ops/v1/sessions?host=lab", { headers: auth });
	assert.equal(labSessions.status, 200);
	assert.equal(labSessions.json.total, 2, "publicHost=lab matches lab@cnode04 as well as lab");
	const liveRow = labSessions.json.sessions.find((s) => s.sessionId === liveId);
	assert.equal(liveRow.piAccounts, undefined, "internal piAccounts stripped");
	assert.equal(liveRow.task.status, "waiting");

	const search = await request("/ops/v1/sessions?q=104%20runs", { headers: auth });
	assert.equal(search.status, 200);
	assert.equal(search.json.total, 1);
	assert.equal(search.json.sessions[0].sessionId, archivedId);

	const activeOnly = await request("/ops/v1/sessions?activeOnly=1", { headers: auth });
	assert.equal(activeOnly.json.total, 1);
	assert.equal(activeOnly.json.sessions[0].sessionId, liveId);

	// Transcript tail mode + backward paging
	const tail1 = await request(`/ops/v1/sessions/${liveId}/transcript?limit=2`, { headers: auth });
	assert.equal(tail1.status, 200);
	assert.equal(tail1.json.mode, "tail");
	assert.equal(tail1.json.entries.length, 2);
	assert.equal(tail1.json.entries[1].text, "Barrier is 0.55 eV.");
	assert.equal(tail1.json.hasOlder, true);
	assert.ok(tail1.json.olderCursor > 0);

	const tail2 = await request(`/ops/v1/sessions/${liveId}/transcript?limit=10&before=${tail1.json.olderCursor}`, { headers: auth });
	assert.equal(tail2.status, 200);
	assert.ok(tail2.json.entries.some((e) => e.text.includes("First prompt on diamond")));

	// Transcript forward mode
	const fwd = await request(`/ops/v1/sessions/${liveId}/transcript?since=0&limit=2`, { headers: auth });
	assert.equal(fwd.status, 200);
	assert.equal(fwd.json.mode, "forward");
	assert.equal(fwd.json.entries.length, 2);
	assert.equal(fwd.json.entries[0].text, "First prompt on diamond");
	assert.equal(fwd.json.hasMore, true);

	// Unknown session
	assert.equal((await request("/ops/v1/sessions/does-not-exist/transcript", { headers: auth })).status, 404);

	// Watches filters
	const liveW = await request("/ops/v1/watches", { headers: auth });
	assert.equal(liveW.status, 200);
	assert.equal(liveW.json.total, 1);
	assert.equal(liveW.json.watches[0].watchId, "w_active01");

	const allW = await request("/ops/v1/watches?status=all", { headers: auth });
	assert.equal(allW.json.total, 2);

	const clusterW = await request("/ops/v1/watches?status=all&host=mycluster", { headers: auth });
	assert.equal(clusterW.json.total, 1);
	assert.equal(clusterW.json.watches[0].watchId, "w_fired02");

	// 5. Immediate revocation without restart
	unlinkSync(tokenPath);
	assert.equal((await request("/ops/v1/sessions", { headers: auth })).status, 404);

	console.log("PASS read-only /ops/v1 API enforces loopback, dedicated revocable auth, filtering, and tail/forward projection");
} finally {
	await new Promise((resolve) => server.close(resolve));
	rmSync(stateDir, { recursive: true, force: true });
}
