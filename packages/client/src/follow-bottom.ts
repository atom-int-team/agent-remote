/**
 * Whether the transcript follows the agent as it writes.
 *
 * The old rule was a measurement taken on every redraw: if the view sits
 * within 120 px of the bottom, put it back at the bottom. Output streams in
 * many times a second and every chunk redraws, so an upward drag was measured
 * while it was still inside that window and undone before the finger had
 * travelled far enough to leave it. Scrolling up worked only in the gaps
 * between chunks — which is the "sometimes" in "sometimes I can't scroll up
 * while it is answering", and why the same gesture felt fine once the turn
 * had ended.
 *
 * So following is a mode, not a measurement. It is left by scrolling up at
 * all, and rejoined deliberately: by scrolling back down to the bottom, or by
 * an act that means "show me the newest thing" — sending a message, attaching
 * to a session. While a finger or a button is down inside the transcript the
 * pin is suspended outright. A gesture in progress is never argued with, and
 * on a phone the pin and the compositor's own scrolling fight visibly when it
 * is.
 */

/** Rounding: a sub-pixel difference is layout, not a gesture. */
const EPSILON = 2;

/**
 * How close to the bottom counts as arriving back at it.
 *
 * Wide enough that a fling need not land on the final pixel, and narrow
 * enough that it cannot be entered from above: the test runs only on a scroll
 * that did not move upward, so scrolling up never re-arms following however
 * short the drag.
 */
const RESUME_PX = 24;
/** A wheel burst or native fling can keep delivering motion after the tap. */
const MOMENTUM_QUIET_MS = 140;

export class FollowBottom {
	private following = true;
	private lastTop: number;
	/** The offset this object wrote, so its own pin is not read back as a gesture. */
	private written?: number;
	/** A pointer is down inside the transcript: the reader owns the scroll. */
	private held = false;
	private listeners = new AbortController();
	private resize?: ResizeObserver;
	private resizeFrame?: number;
	private jumpFrame?: number;
	private unlockTimer?: number;
	private lastScrollAt = -Infinity;
	private lastWheelAt = -Infinity;
	private lastWheelDelta = 0;

	constructor(private el: HTMLElement, composer?: HTMLElement, private onScrollUp?: () => void) {
		const { signal } = this.listeners;
		this.lastTop = el.scrollTop;
		el.addEventListener("scroll", () => this.onScroll(), { passive: true, signal });
		el.addEventListener("pointerdown", () => {
			this.cancelJump();
			this.held = true;
		}, { passive: true, signal });
		el.addEventListener("wheel", (event) => {
			const now = performance.now();
			const delta = event.deltaY;
			// WheelEvent has no portable momentum phase. A reversal, renewed
			// acceleration, or a pause gives control back to the reader.
			const tail = now - this.lastWheelAt <= MOMENTUM_QUIET_MS && Math.sign(delta) === Math.sign(this.lastWheelDelta)
				&& Math.abs(delta) <= Math.abs(this.lastWheelDelta) + 1;
			this.lastWheelAt = now;
			this.lastWheelDelta = delta;
			if (!tail) this.cancelJump();
			else if (this.unlockTimer !== undefined) this.unlockAfterMomentum();
		}, { passive: true, signal });
		el.addEventListener("keydown", (event) => {
			if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) this.cancelJump();
		}, { signal });
		// The pointer may be lifted anywhere — over the composer, past the edge
		// of the screen — so the release is watched on the window rather than on
		// the element that saw it go down, and captured so a stopped event still
		// ends the hold.
		for (const type of ["pointerup", "pointercancel"] as const) {
			window.addEventListener(type, () => { this.held = false; }, { capture: true, passive: true, signal });
		}
		if (composer) {
			// Reserve the floating footer's actual height, including wrapped chips,
			// drafts and safe areas. The last line stays above the fade when pinned.
			this.resize = new ResizeObserver(() => {
				if (this.resizeFrame !== undefined) cancelAnimationFrame(this.resizeFrame);
				this.resizeFrame = requestAnimationFrame(() => {
					this.resizeFrame = undefined;
					el.style.setProperty("--composer-height", `${composer.getBoundingClientRect().height}px`);
					composer.style.setProperty("--scrollbar-gutter", `${el.offsetWidth - el.clientWidth}px`);
					this.pin();
				});
			});
			this.resize.observe(composer, { box: "border-box" });
			this.resize.observe(el, { box: "border-box" });
		}
	}

	/** Drop the listeners when the screen that owns the element is replaced. */
	dispose(): void {
		this.cancelJump();
		this.listeners.abort();
		this.resize?.disconnect();
		if (this.resizeFrame !== undefined) cancelAnimationFrame(this.resizeFrame);
	}

	/** Is the view still tracking the newest output? */
	get active(): boolean {
		return this.following;
	}

	get pointerHeld(): boolean {
		return this.held;
	}

	private setFollowing(following: boolean): void {
		if (this.following === following) return;
		this.following = following;
		this.el.toggleAttribute("data-follow-paused", !following);
	}

	private cancelJump(): void {
		if (this.jumpFrame !== undefined) cancelAnimationFrame(this.jumpFrame);
		this.jumpFrame = undefined;
		clearTimeout(this.unlockTimer);
		this.unlockTimer = undefined;
		this.el.removeAttribute("data-jump-scrolling");
	}

	private unlockAfterMomentum(): void {
		clearTimeout(this.unlockTimer);
		this.unlockTimer = window.setTimeout(() => this.cancelJump(), MOMENTUM_QUIET_MS);
	}

	jumpToLatest(): void {
		if (this.jumpFrame !== undefined) return;
		clearTimeout(this.unlockTimer);
		this.unlockTimer = undefined;
		// Cancel any native smooth scroll during activation, before the next
		// frame. During a fling the compositor can also have unconsumed deltas.
		this.el.scrollTo({ top: this.el.scrollTop, behavior: "instant" });
		const moving = performance.now() - Math.max(this.lastScrollAt, this.lastWheelAt) < MOMENTUM_QUIET_MS;
		this.el.toggleAttribute("data-jump-scrolling", moving);
		const finish = () => {
			this.jumpFrame = undefined;
			this.setFollowing(true);
			this.el.scrollTop = this.el.scrollHeight;
			this.settle();
			if (moving) this.unlockAfterMomentum();
		};
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			finish();
			return;
		}
		const duration = 360;
		const endTime = performance.now() + duration;
		let previousRemaining = duration;
		const advance = (now: number) => {
			const remaining = Math.min(previousRemaining, endTime - now);
			if (remaining <= 0) {
				finish();
				return;
			}
			// A prepended history page can shift both the reader and the bottom.
			// Apply the remaining portion of the ease from their current positions.
			const bottom = this.el.scrollHeight - this.el.clientHeight;
			const distance = bottom - this.el.scrollTop;
			this.el.scrollTop = bottom - distance * (remaining / previousRemaining) ** 3;
			previousRemaining = remaining;
			this.settle();
			this.jumpFrame = requestAnimationFrame(advance);
		};
		this.jumpFrame = requestAnimationFrame(advance);
	}

	/**
	 * Put the view back at the bottom, if it is still following.
	 *
	 * `force` is the answer to a deliberate act, where landing on the newest
	 * output is the entire point, so it rejoins following rather than merely
	 * obeying it — and it overrides a held pointer, because the act that asked
	 * for it happened somewhere other than the transcript.
	 */
	pin(force = false): void {
		if (force) {
			this.cancelJump();
			this.setFollowing(true);
		} else if (!this.following || this.held || this.jumpFrame !== undefined) return;
		this.el.scrollTop = this.el.scrollHeight;
		this.written = this.el.scrollTop;
		this.lastTop = this.written;
	}

	/**
	 * Adopt a scroll position written by someone else.
	 *
	 * History paging and the composer's mode swap move `scrollTop` by hand to
	 * hold the reader's place across a change in height. Those writes are not
	 * gestures and must not be read as a decision to leave the bottom.
	 */
	settle(): void {
		this.written = this.el.scrollTop;
		this.lastTop = this.written;
	}

	private onScroll(): void {
		const top = this.el.scrollTop;
		// One event's worth of credit: a pin that moved nothing leaves this set,
		// and the next real gesture clears it on its way past.
		const ours = this.written !== undefined && Math.abs(top - this.written) <= EPSILON;
		this.written = undefined;
		const movedUp = top < this.lastTop - EPSILON;
		this.lastTop = top;
		if (ours) return;
		const remaining = this.el.scrollHeight - top - this.el.clientHeight;
		if (this.jumpFrame !== undefined) return;
		// A touch offset already queued on the compositor can be reported once
		// after an instant jump. Consume it before paint while the surface is locked.
		if (this.unlockTimer !== undefined) {
			if (remaining > EPSILON) this.pin();
			return;
		}
		this.lastScrollAt = performance.now();
		if (remaining <= EPSILON) this.setFollowing(true);
		else if (movedUp) this.setFollowing(false);
		else if (remaining <= RESUME_PX) this.setFollowing(true);
		if (movedUp) this.onScrollUp?.();
	}
}
