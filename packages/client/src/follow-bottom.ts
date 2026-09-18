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

export class FollowBottom {
	private following = true;
	private lastTop: number;
	/** The offset this object wrote, so its own pin is not read back as a gesture. */
	private written?: number;
	/** A pointer is down inside the transcript: the reader owns the scroll. */
	private held = false;
	private listeners = new AbortController();

	constructor(private el: HTMLElement) {
		const { signal } = this.listeners;
		this.lastTop = el.scrollTop;
		el.addEventListener("scroll", () => this.onScroll(), { passive: true, signal });
		el.addEventListener("pointerdown", () => { this.held = true; }, { passive: true, signal });
		// The pointer may be lifted anywhere — over the composer, past the edge
		// of the screen — so the release is watched on the window rather than on
		// the element that saw it go down, and captured so a stopped event still
		// ends the hold.
		for (const type of ["pointerup", "pointercancel"] as const) {
			window.addEventListener(type, () => { this.held = false; }, { capture: true, passive: true, signal });
		}
	}

	/** Drop the listeners when the screen that owns the element is replaced. */
	dispose(): void {
		this.listeners.abort();
	}

	/** Is the view still tracking the newest output? */
	get active(): boolean {
		return this.following;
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
		if (force) this.following = true;
		else if (!this.following || this.held) return;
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
		if (movedUp) this.following = false;
		else if (this.el.scrollHeight - top - this.el.clientHeight <= RESUME_PX) this.following = true;
	}
}
