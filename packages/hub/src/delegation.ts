/** Durable admission queue. Transcript retention does not consume execution slots. */
import type { Config } from "./config.js";
import { wakeRetryDelay, WAKE_FAILURES_BEFORE_ALARM, type Notifier, type Notification } from "./notify.js";
import type { SessionRegistry } from "./session-registry.js";

export class DelegationScheduler {
	private timer?: NodeJS.Timeout;
	private ticking = false;
	private delivering = new Set<string>();
	private recovering = new Set<string>();
	constructor(private registry: SessionRegistry, private config: Config, private log: (message: string) => void, private notifier?: Pick<Notifier, "deliver">) { }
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
				if (this.registry.get(s.sessionId)?.meta.pendingPrompt || this.delivering.has(s.sessionId)) continue;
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
				if ((session.meta.wakeRetry?.at ?? 0) > Date.now()) continue;
				const live = this.registry.agentCreated().filter(x => !x.meta.pendingPrompt || this.delivering.has(x.meta.sessionId));
				if (live.length >= this.config.agentControl.maxLive) break;
				if (live.filter(x => x.meta.parentId === s.parentId).length >= this.config.agentControl.maxChildren) continue;
				const message = session.meta.pendingPrompt;
				const origin = session.meta.pendingOrigin;
				this.delivering.add(s.sessionId);
				// A retry clears the note the failed attempt left.
				this.registry.setTask(s.sessionId, { status: "running", ...(session.meta.wakeRetry ? { remainingWork: undefined } : {}) });
				// Reserve synchronously, then deliver without blocking admission on a cold cluster.
				void (async () => {
					try {
						if (session.state === "archived" || session.state === "dead") await this.registry.resume(s.sessionId);
						await this.registry.prompt(s.sessionId, message, { origin });
						const retry = session.meta.wakeRetry;
						this.registry.clearQueuedPrompt(s.sessionId);
						if (retry?.alarmed) await this.notify({ event: "wake_recovered", sessionId: s.sessionId, title: `${session.meta.title ?? s.sessionId.slice(0, 8)} was woken`, body: `The queued wake-up was delivered after ${retry.failures} failed attempts.` });
					} catch (error) {
						if (origin === "wake") {
							// A wake-up carries a dependency's result the child has not seen
							// yet. Failing the task here threw that result away and told the
							// parent the child had failed, when only its host was unreachable.
							const reason = (error as Error).message;
							const previous = session.meta.wakeRetry;
							const failures = (previous?.failures ?? 0) + 1;
							const delay = wakeRetryDelay(failures);
							const alarm = !previous?.alarmed && failures >= WAKE_FAILURES_BEFORE_ALARM;
							this.registry.setWakeRetry(s.sessionId, { failures, at: Date.now() + delay, alarmed: previous?.alarmed || alarm });
							this.registry.setTask(s.sessionId, { status: "waiting", remainingWork: `A dependency answered, but this session could not be resumed to hear it (${reason}). Retrying in ${Math.round(delay / 1000)}s.` });
							this.log(`[delegation] ${s.sessionId.slice(0, 8)} wake retained (attempt ${failures}): ${reason}`);
							if (alarm) await this.notify({ event: "wake_failing", sessionId: s.sessionId, title: `${session.meta.title ?? s.sessionId.slice(0, 8)} cannot be woken`, body: `${failures} attempts in a row failed: ${reason}. The wake-up is kept and retried, more slowly.` });
							return;
						}
						this.registry.clearQueuedPrompt(s.sessionId);
						this.registry.setTask(s.sessionId, { status: "failed", summary: `Could not start task: ${(error as Error).message}` });
						await this.registry.archive(s.sessionId);
						this.log(`[delegation] ${s.sessionId}: ${(error as Error).message}`);
					} finally { this.delivering.delete(s.sessionId); }
				})();
			}
		} finally { this.ticking = false; }
	}
	private async notify(notification: Notification): Promise<void> {
		try { await this.notifier?.deliver(notification, { kind: "phone" }); }
		catch (error) { this.log(`[delegation] wake notification failed: ${(error as Error).message}`); }
	}

}
