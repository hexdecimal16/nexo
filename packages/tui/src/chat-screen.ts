import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { TuiMainScreen } from "@earendil-works/pi-tui";

/**
 * The lines to draw for a frame of the chat, given what the terminal shows (`shown`) and the first line on the screen
 * (`top`). pi-tui can only redraw lines that are on the screen: when a line above `top` changes, it clears the screen
 * and the scrollback and prints the whole session again. When the first change is in the live part of the chat (from
 * `liveStart`: the streaming answer or thinking), the lines above the screen keep what the terminal already shows and
 * only the lines on the screen change. A change above the screen anywhere else is left to pi-tui.
 */
export function holdScrolledOff(shown: readonly string[], next: readonly string[], top: number, liveStart: number | null): readonly string[] {
	if (liveStart === null || next.length < top) return next;
	const keep = Math.min(top, shown.length);
	let first = 0;
	while (first < keep && shown[first] === next[first]) first++;
	if (first >= keep || first < liveStart) return next;
	return shown.slice(0, keep).concat(next.slice(keep));
}

/**
 * The chat's main-screen TUI. The chat keeps what still changes on the screen (tool calls and subagents in the live
 * panel, a table held back until it is complete); as a last resort this class keeps the scrolled-off lines of the live
 * part as the terminal shows them (see `holdScrolledOff`), so a turn never clears the scrollback. The first frame, a
 * forced frame and a resize still redraw everything, which pi-tui needs to rewrap. It mirrors how pi-tui tracks the
 * first line on the screen: it only moves down, until everything is redrawn.
 */
export class ChatScreen extends TuiMainScreen {
	/** Where the live part of the chat began in the frame just rendered, or null when nothing is live. */
	liveStart: () => number | null = () => null;
	/** Rendered too whenever the chat asks for a frame: the ctrl+o transcript, while it is open. */
	follower: { requestRender(): void } | null = null;
	/** Frames that kept scrolled-off lines as shown instead of redrawing the whole session. */
	heldFrames = 0;
	private shown: readonly string[] = [];
	private shownLive: number | null = null;
	private shownWidth = -1;
	private shownRows = -1;
	private top = 0;

	override render(width: number): readonly string[] {
		const next = super.render(width);
		const rows = this.terminal.rows;
		const live = this.liveStart();
		// A component that stopped being live since the last frame may still change in this one (a finished thinking block
		// collapses), so the live part starts at the earlier of the two.
		const from = live === null ? this.shownLive : this.shownLive === null ? live : Math.min(live, this.shownLive);
		this.shownLive = live;
		if (width !== this.shownWidth || rows !== this.shownRows) {
			this.shownWidth = width;
			this.shownRows = rows;
			return this.remember(next, rows, true);
		}
		const lines = holdScrolledOff(this.shown, next, this.top, from);
		if (lines !== next) {
			this.heldFrames += 1;
			this.logHeld(from ?? 0, rows);
		}
		return this.remember(lines, rows, this.redrawsAll(lines, rows));
	}

	override requestRender(force = false): void {
		super.requestRender(force);
		this.follower?.requestRender();
	}

	protected override resetRenderState(): void {
		super.resetRenderState();
		this.shownWidth = -1;
	}

	/** Whether pi-tui redraws everything for `lines`: a change above the screen, or content shrinking past its top. */
	private redrawsAll(lines: readonly string[], rows: number): boolean {
		const shown = this.shown;
		const common = Math.min(shown.length, lines.length);
		let first = 0;
		while (first < common && shown[first] === lines[first]) first++;
		if (first === common && shown.length <= lines.length) return false;
		if (first >= lines.length) return Math.max(0, lines.length - 1) < this.top || shown.length - lines.length > rows;
		return first < this.top;
	}

	private remember(lines: readonly string[], rows: number, redrawn: boolean): readonly string[] {
		this.top = redrawn ? Math.max(0, lines.length - rows) : Math.max(this.top, lines.length - rows);
		this.shown = lines;
		return lines;
	}

	/** With PI_TUI_DEBUG_REDRAW=1, notes each held frame in pi-tui's redraw log next to its full redraws. */
	private logHeld(liveStart: number, rows: number): void {
		if (process.env.PI_TUI_DEBUG_REDRAW !== "1" || this.logDirectory === undefined) return;
		try {
			mkdirSync(this.logDirectory, { recursive: true });
			appendFileSync(join(this.logDirectory, "pi-tui-debug.log"), `[${new Date().toISOString()}] held: kept lines ${liveStart}-${this.top - 1} above the screen as shown (lines=${this.shown.length}, height=${rows})\n`);
		} catch {
			// A debug log that cannot be written changes nothing on screen.
		}
	}
}
