/** Durable admission queue. Transcript retention does not consume execution slots. */
import type { Config } from "./config.js";
import type { SessionRegistry } from "./session-registry.js";

export class DelegationScheduler {
	private timer?: NodeJS.Timeout;
	private ticking = false;
	private delivering = new Set<string>();
	private recovering = new Set<string>();
	constructor(private registry: SessionRegistry, private config: Config, private log: (message: string) => void) { }
	start(): void {
		this.timer = setInterval(() => void this.tick().catch(error => this.log(`[delegation] ${error.message}`)), 1000);
		this.timer.unref();
	}
	stop(): void { clearInterval(this.timer); }
	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			const all = this.registry.list();
			const queued = all.filter(s => this.registry.get(s.sessionId)?.meta.pendingPrompt && !this.delivering.has(s.sessionId));
			// Release settled children, retaining their native conversation for follow-ups.
			// Waiting tasks resume from their saved context when a dependency wakes them.
			for (const s of all) {
				if (s.createdBy === "agent" && s.state === "reconnecting" && !s.task?.turnEnded && !this.registry.get(s.sessionId)?.meta.pendingPrompt && !this.recovering.has(s.sessionId)) {
					this.recovering.add(s.sessionId);
					void this.registry.reconcileDelegated(s.sessionId).catch(error => this.log(`[delegation] recovery: ${error.message}`)).finally(() => this.recovering.delete(s.sessionId));
				}
				if (s.createdBy !== "agent" || (s.state !== "running" && !(s.state === "reconnecting" && s.task?.turnEnded)) || this.registry.isBusy(s.sessionId)) continue;
				const terminal = s.task && ["completed", "partial", "failed", "cancelled", "waiting"].includes(s.task.status);
				if (terminal) await this.registry.archive(s.sessionId);
				else if (!s.task && queued.length > 0 && Date.now() - s.lastActivity > 30_000) {
					try { await this.registry.suspendLegacyIfIdle(s.sessionId); } catch (error) { this.log(`[delegation] idle verification failed: ${(error as Error).message}`); }
				}
			}
			for (const s of queued) {
				const session = this.registry.get(s.sessionId);
				if (!session?.meta.pendingPrompt) continue;
				const live = this.registry.agentCreated().filter(x => !x.meta.pendingPrompt || this.delivering.has(x.meta.sessionId));
				if (live.length >= this.config.agentControl.maxLive) break;
				if (live.filter(x => x.meta.parentId === s.parentId).length >= this.config.agentControl.maxChildren) continue;
				const message = session.meta.pendingPrompt;
				const origin = session.meta.pendingOrigin;
				this.delivering.add(s.sessionId);
				this.registry.setTask(s.sessionId, { status: "running" });
				// Reserve synchronously, then deliver without blocking admission on a cold cluster.
				void (async () => {
					try {
						if (session.state === "archived" || session.state === "dead") await this.registry.resume(s.sessionId);
						await this.registry.prompt(s.sessionId, message, { origin });
						this.registry.clearQueuedPrompt(s.sessionId);
					} catch (error) {
						this.registry.clearQueuedPrompt(s.sessionId);
						this.registry.setTask(s.sessionId, { status: "failed", summary: `Could not start task: ${(error as Error).message}` });
						await this.registry.archive(s.sessionId);
						this.log(`[delegation] ${s.sessionId}: ${(error as Error).message}`);
					} finally { this.delivering.delete(s.sessionId); }
				})();
			}
		} finally { this.ticking = false; }
	}
}
