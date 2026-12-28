import { type Component, Container, CURSOR_MARKER, type Focusable, Markdown, type MarkdownTheme, Marked, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, escapeControl, oneLine, previewLines, resultLines, usd } from "./text.ts";
import { style } from "./theme.ts";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Shared animation frame for every running line; the chat advances it while a turn runs. */
export class Ticker {
	frame = 0;
	get spinner(): string {
		return SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] as string;
	}
}

/** Cuts every line to the width, so no child can make pi-tui throw on an over-wide line. */
export function fitLines(lines: readonly string[], width: number): string[] {
	return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
}

/** A component whose lines never exceed the width it renders at, so a SafeContainer does not check them again. */
export interface FitsWidth {
	readonly fitsWidth: true;
}

/** The lines of `component` cut to the width, unless the component already guarantees that they fit. */
function fitTo(component: Component, lines: readonly string[], width: number): readonly string[] {
	return (component as Partial<FitsWidth>).fitsWidth === true ? lines : fitLines(lines, width);
}

/**
 * A Container whose rendered lines never exceed the width. Children that declare FitsWidth are not checked again: the
 * chat checks each settled row once, so a long session is not measured line by line on every frame.
 */
export class SafeContainer extends Container {
	override render(width: number): string[] {
		const lines: string[] = [];
		for (const child of this.children) for (const line of fitTo(child, child.render(width), width)) lines.push(line);
		return lines;
	}
}

/** Markdown whose rendered lines never exceed the width. */
export class SafeMarkdown extends Markdown implements FitsWidth {
	readonly fitsWidth = true;
	override render(width: number): string[] {
		return fitLines(super.render(width), width);
	}
}

const blockLexer = new Marked();

/**
 * `text` without a table it ends with that is still being written, and that table's rows so far; `rows` is null when
 * nothing is held. A table is complete once a blank line or another block follows it.
 */
export function holdOpenTable(text: string): { text: string; rows: number | null } {
	if (!text.includes("|")) return { text, rows: null };
	const tokens = blockLexer.lexer(text);
	const last = tokens[tokens.length - 1] as { type?: string; raw?: string; rows?: unknown[] } | undefined;
	if (last?.type !== "table" || !last.raw || !text.endsWith(last.raw)) return { text, rows: null };
	return { text: text.slice(0, text.length - last.raw.length), rows: last.rows?.length ?? 0 };
}

/**
 * The answer while it streams: markdown, except that a table still being written shows as one line counting its rows.
 * A table's column widths change with its rows, and once its top has scrolled off the screen the main-screen renderer
 * can only redraw it by clearing the scrollback; held back, it is drawn once, complete. `finish()` ends the stream.
 */
export class StreamingMarkdown implements Component, FitsWidth {
	readonly fitsWidth = true;
	private readonly markdown: SafeMarkdown;
	private text = "";
	private shown = "";
	private open = true;
	/** Rows so far of the table held back at the end of the text; null when none is. */
	private heldRows: number | null = null;
	constructor(theme: MarkdownTheme) {
		this.markdown = new SafeMarkdown("", 0, 1, theme);
	}
	/** The answer so far, already redacted and control-escaped. */
	setText(text: string): void {
		this.text = text;
		this.update();
	}
	/** The answer is complete (the model called a tool, thought again, or the turn ended): a held table is drawn. */
	finish(): void {
		if (!this.open) return;
		this.open = false;
		this.update();
	}
	private update(): void {
		const held = this.open ? holdOpenTable(this.text) : { text: this.text, rows: null };
		this.heldRows = held.rows;
		if (held.text === this.shown) return;
		this.shown = held.text;
		this.markdown.setText(held.text);
	}
	render(width: number): string[] {
		const lines = this.markdown.render(width);
		const rows = this.heldRows;
		if (rows === null) return lines;
		const note = rows === 0 ? "writing a table…" : `writing a table · ${rows} row${rows === 1 ? "" : "s"} so far…`;
		return [...(lines.length > 0 ? lines : [""]), truncateToWidth(style.gray(note), width)];
	}
	invalidate(): void {
		this.markdown.invalidate();
	}
}

/**
 * The conversation. Components that still change (the streaming answer, the thinking block) are marked live, and
 * `liveStart` says on which line the first of them began in the last render: only those lines may change once they
 * have scrolled off the screen (see ChatScreen).
 *
 * Every other row is settled: it is rendered and cut to the width once, and its lines are reused on later frames until
 * the width or the view mode (ctrl+o's verbose view) changes. A row that is not live must therefore not change once it
 * has been drawn: rows that still change wait in the live panel, or are marked live until they are done.
 */
export class ChatLog extends Container implements FitsWidth {
	readonly fitsWidth = true;
	private readonly live = new Set<Component>();
	private settled = new WeakMap<Component, { width: number; verbose: boolean; lines: readonly string[] }>();
	private readonly view: ViewMode | undefined;
	liveStart: number | null = null;
	constructor(view?: ViewMode) {
		super();
		this.view = view;
	}
	setLive(component: Component, live: boolean): void {
		if (live) this.live.add(component);
		else this.live.delete(component);
		this.settled.delete(component);
	}
	override removeChild(component: Component): void {
		super.removeChild(component);
		this.live.delete(component);
		this.settled.delete(component);
	}
	override clear(): void {
		super.clear();
		this.live.clear();
		this.settled = new WeakMap();
	}
	/** The theme may have changed: every row is rendered again. */
	override invalidate(): void {
		this.settled = new WeakMap();
		super.invalidate();
	}
	/**
	 * Chat rows take no mouse input. Container's hit test would render every row again, uncached, for each pointer event
	 * the ctrl+o transcript receives (one per cell the pointer crosses).
	 */
	override handleMouse(): undefined {
		return undefined;
	}
	override render(width: number): string[] {
		const verbose = this.view?.verbose ?? false;
		const lines: string[] = [];
		this.liveStart = null;
		for (const child of this.children) {
			let part: readonly string[];
			if (this.live.has(child)) {
				if (this.liveStart === null) this.liveStart = lines.length;
				part = fitTo(child, child.render(width), width);
			} else {
				let entry = this.settled.get(child);
				if (!entry || entry.width !== width || entry.verbose !== verbose) {
					entry = { width, verbose, lines: fitTo(child, child.render(width), width) };
					this.settled.set(child, entry);
				}
				part = entry.lines;
			}
			for (const line of part) lines.push(line);
		}
		return lines;
	}
}

/** One line whose text is computed at render time, cut to the width. */
export class DynamicLine implements Component {
	private readonly text: () => string;
	constructor(text: () => string) {
		this.text = text;
	}
	render(width: number): string[] {
		return [truncateToWidth(this.text(), width)];
	}
	invalidate(): void {}
}

/** Most queued messages listed before the rest collapse into `+N more`. */
export const QUEUE_SHOWN = 3;

/** Messages waiting for the running turn to end, one dim line each; renders nothing when empty. */
export class QueuedList implements Component {
	private readonly items: () => readonly string[];
	constructor(items: () => readonly string[]) {
		this.items = items;
	}
	render(width: number): string[] {
		const items = this.items();
		if (items.length === 0) return [];
		const lines = [""];
		items.slice(0, QUEUE_SHOWN).forEach((item, i) => {
			lines.push(truncateToWidth(style.dim(`  ⏵ ${i + 1} ${escapeControl(oneLine(item, 200))}`), width));
		});
		if (items.length > QUEUE_SHOWN) lines.push(truncateToWidth(style.gray(`  … +${items.length - QUEUE_SHOWN} more`), width));
		return lines;
	}
	invalidate(): void {}
}

/** Static text, wrapped to the width (text must already be control-escaped). */
export class Block implements Component {
	private text: string;
	private readonly color: (s: string) => string;
	private readonly prefix: string;
	constructor(text: string, color: (s: string) => string = (s) => s, prefix = "") {
		this.text = text;
		this.color = color;
		this.prefix = prefix;
	}
	setText(text: string): void {
		this.text = text;
	}
	render(width: number): string[] {
		const pad = visibleWidth(this.prefix);
		const out: string[] = [""];
		const lines = this.text.split("\n");
		lines.forEach((line, i) => {
			const wrapped = wrapTextWithAnsi(line, Math.max(1, width - pad));
			wrapped.forEach((w, j) => {
				const lead = i === 0 && j === 0 ? this.prefix : " ".repeat(pad);
				out.push(truncateToWidth(this.color(lead + w), width));
			});
		});
		return out;
	}
	invalidate(): void {}
}

type LineState = "running" | "ok" | "error";

/** Whether tool lines show their full arguments and output, and thinking blocks all their lines (ctrl+o); shared by every line in the chat. */
export class ViewMode {
	verbose = false;
}

/**
 * `● tool(args)` with a spinner while running, then `✓`/`✗`, duration and a short result preview, or everything when
 * verbose. It runs in the live panel and moves into the chat once every call of its step is done.
 */
export class ToolLine implements Component {
	private state: LineState = "running";
	/** Null for a call replayed from a resumed session: the transcript keeps no timing. */
	private durationMs: number | null = null;
	private preview: string[] = [];
	private output: string[] = [];
	/** Why the call ran without asking, shown under it. */
	private approval = "";
	private readonly summary: string;
	private readonly fullSummary: string;
	private readonly ticker: Ticker;
	private readonly view: ViewMode;
	/** The header line only, for when the live panel is short on rows. */
	compact = false;
	constructor(summary: string, fullSummary: string, ticker: Ticker, view: ViewMode) {
		this.summary = summary;
		this.fullSummary = fullSummary;
		this.ticker = ticker;
		this.view = view;
	}
	finish(isError: boolean, durationMs: number | null, output: string): void {
		this.state = isError ? "error" : "ok";
		this.durationMs = durationMs;
		this.preview = previewLines(output);
		this.output = resultLines(output);
	}
	/** Marks a line still running when its turn ended (aborted or failed). */
	interrupt(): void {
		if (this.state === "running") this.state = "error";
	}
	get running(): boolean {
		return this.state === "running";
	}
	/** Shows why the policy let the call run without asking (already redacted and control-escaped). */
	approved(reason: string): void {
		this.approval = reason;
	}
	render(width: number): string[] {
		const mark = this.state === "running" ? style.cyan(this.ticker.spinner) : this.state === "ok" ? style.green("✓") : style.red("✗");
		const tail = this.state === "running" || this.durationMs === null ? "" : style.gray(` ${duration(this.durationMs)}`);
		const head = truncateToWidth(`${mark} ${style.bold(this.summary)}${tail}`, width);
		if (this.compact) return [head];
		const approval = this.approval ? [truncateToWidth(style.gray(`    auto-allowed: ${this.approval}`), width)] : [];
		if (!this.view.verbose) {
			const lines = ["", head];
			this.preview.forEach((line, i) => {
				lines.push(truncateToWidth(style.gray(`${i === 0 ? "  ⎿ " : "    "}${line}`), width));
			});
			return lines.concat(approval);
		}
		const lines = [""];
		wrapTextWithAnsi(`${style.bold(this.fullSummary)}${tail}`, Math.max(1, width - 2)).forEach((w, i) => {
			lines.push(truncateToWidth(`${i === 0 ? `${mark} ` : "  "}${w}`, width));
		});
		this.output.forEach((line, i) => {
			wrapTextWithAnsi(line, Math.max(1, width - 4)).forEach((w, j) => {
				lines.push(truncateToWidth(style.gray(`${i === 0 && j === 0 ? "  ⎿ " : "    "}${w}`), width));
			});
		});
		return lines.concat(approval);
	}
	invalidate(): void {}
}

/** Lines of a thinking block shown until ctrl+o expands it: the latest ones, so a long block shows its current step. */
export const THINKING_TAIL_LINES = 4;
const THINKING_INDENT = "    ";

/**
 * The model's reasoning before or between its answer and tool calls. While it streams: a spinner, `thinking… 3.2s` and
 * its latest lines in gray italics. Once done, as on the phone, one line: `✻ thought for 9.1s · 12 lines`. The verbose
 * view (the ctrl+o transcript) shows every line under the head; `**step titles**` are bold.
 */
export class ThinkingBlock implements Component {
	private text = "";
	private endedAt: number | null = null;
	private readonly startedAt = Date.now();
	/** False for a block replayed from a resumed session: the transcript keeps no timing, so it reads `✻ thought`. */
	private measured = true;
	private wrapped: { text: string; width: number; lines: string[] } | null = null;
	private counted: { text: string; count: number } | null = null;
	private readonly ticker: Ticker;
	private readonly view: ViewMode;
	constructor(ticker: Ticker, view: ViewMode) {
		this.ticker = ticker;
		this.view = view;
	}
	/** A finished block from a resumed session's transcript (text already redacted and control-escaped). */
	static replayed(text: string, ticker: Ticker, view: ViewMode): ThinkingBlock {
		const block = new ThinkingBlock(ticker, view);
		block.setText(text);
		block.measured = false;
		block.finish();
		return block;
	}
	/** The thinking so far, already redacted and control-escaped (newlines kept). */
	setText(text: string): void {
		this.text = text;
	}
	/** Stops the clock: the model answered, called a tool, or the turn ended. */
	finish(): void {
		this.endedAt ??= Date.now();
	}
	render(width: number): string[] {
		const elapsed = duration((this.endedAt ?? Date.now()) - this.startedAt);
		if (this.endedAt !== null) {
			const head = style.gray(this.measured ? `✻ thought for ${elapsed}` : "✻ thought");
			if (!this.view.verbose) {
				const count = this.lineCount();
				return ["", truncateToWidth(head + (count > 0 ? style.gray(` · ${count} line${count === 1 ? "" : "s"}`) : ""), width)];
			}
			return ["", truncateToWidth(head, width), ...this.bodyLines(Math.max(1, width - THINKING_INDENT.length)).map((line) => this.bodyLine(line, width))];
		}
		const body = this.bodyLines(Math.max(1, width - THINKING_INDENT.length));
		const hidden = this.view.verbose ? 0 : Math.max(0, body.length - THINKING_TAIL_LINES);
		const head = `${style.cyan(this.ticker.spinner)} ${style.gray(`thinking… ${elapsed}`)}`;
		const more = hidden > 0 ? style.gray(` · ${hidden} earlier line${hidden === 1 ? "" : "s"} (ctrl+o to expand)`) : "";
		return ["", truncateToWidth(head + more, width), ...body.slice(hidden).map((line) => this.bodyLine(line, width))];
	}
	private bodyLine(line: string, width: number): string {
		return truncateToWidth(style.gray(style.italic(THINKING_INDENT + line)), width);
	}
	/** Non-blank lines of the thinking, unwrapped, as the phone counts them. */
	private lineCount(): number {
		if (this.counted?.text !== this.text) this.counted = { text: this.text, count: this.text.split("\n").filter((line) => line.trim()).length };
		return this.counted.count;
	}
	/** Non-blank lines wrapped to the width; cached because the ticker re-renders the block many times a second. */
	private bodyLines(width: number): string[] {
		if (this.wrapped && this.wrapped.text === this.text && this.wrapped.width === width) return this.wrapped.lines;
		const lines: string[] = [];
		for (const line of this.text.split("\n")) {
			if (!line.trim()) continue;
			const shown = line.replace(/\t/g, "  ").replace(/\*\*([^*]+)\*\*/g, (_match, title: string) => style.bold(title));
			lines.push(...wrapTextWithAnsi(shown, width));
		}
		this.wrapped = { text: this.text, width, lines };
		return lines;
	}
	invalidate(): void {}
}

/** One entry per spawned subagent: task id, model, elapsed time, current tool or latest thinking line and, on failure, the error. */
export class SubagentLine implements Component {
	private state: LineState = "running";
	private costUsd = 0;
	private status = "";
	private error = "";
	private tool = "";
	/** The latest line of the subagent's thinking, shown while no tool runs. */
	private thinking = "";
	private approval = "";
	private toolCalls = 0;
	private endedAt: number | null = null;
	private readonly startedAt = Date.now();
	private readonly summary: string;
	private readonly ticker: Ticker;
	private readonly depth: number;
	private readonly label: string;
	/** One line only (no current-tool, approval or error line), for when the live panel is short on rows. */
	compact = false;
	constructor(summary: string, depth: number, ticker: Ticker, label: string) {
		this.summary = summary;
		this.depth = depth;
		this.ticker = ticker;
		this.label = label;
	}
	toolStarted(summary: string): void {
		this.tool = summary;
		this.thinking = "";
		this.toolCalls++;
	}
	toolEnded(): void {
		this.tool = "";
	}
	/** Shows the latest line of the subagent's thinking (redacted and control-escaped) until its next tool call. */
	thought(line: string): void {
		this.thinking = line;
	}
	/** Keeps only the latest auto-approval reason; it replaces the previous one instead of piling up in the chat. */
	approved(reason: string): void {
		this.approval = reason;
	}
	finish(status: string, costUsd: number, error = ""): void {
		this.state = status === "succeeded" ? "ok" : "error";
		this.status = status;
		this.costUsd = costUsd;
		this.error = error;
		this.tool = "";
		this.approval = "";
		this.endedAt = Date.now();
	}
	get running(): boolean {
		return this.state === "running";
	}
	interrupt(): void {
		if (this.state === "running") {
			this.state = "error";
			this.status = "interrupted";
			this.tool = "";
			this.approval = "";
			this.endedAt = Date.now();
		}
	}
	render(width: number): string[] {
		const indent = "  ".repeat(Math.max(0, this.depth - 1));
		const mark = this.state === "running" ? style.cyan(this.ticker.spinner) : this.state === "ok" ? style.green("✓") : style.red("✗");
		const elapsed = duration((this.endedAt ?? Date.now()) - this.startedAt);
		const calls = this.toolCalls > 0 ? ` · ${this.toolCalls} tool${this.toolCalls === 1 ? "" : "s"}` : "";
		const tail = this.state === "running" ? style.gray(` ${elapsed}${calls}`) : style.gray(` ${this.status} · ${elapsed}${calls} · ${usd(this.costUsd)}`);
		const lines = [truncateToWidth(`${indent}  ↳ ${mark} ${style.bold(this.label)} ${this.summary}${tail}`, width)];
		if (this.compact) return lines;
		if (this.state === "running" && this.tool) lines.push(truncateToWidth(style.gray(`${indent}      ${this.tool}`), width));
		if (this.state === "running" && !this.tool && this.thinking) lines.push(truncateToWidth(style.gray(`${indent}      ✻ ${this.thinking}`), width));
		if (this.state === "running" && this.approval) lines.push(truncateToWidth(style.gray(`${indent}      auto-allowed: ${this.approval}`), width));
		if (this.state === "error" && this.error) lines.push(truncateToWidth(style.red(`${indent}      ${this.error}`), width));
		return lines;
	}
	invalidate(): void {}
}

/** A row of the live panel: a tool call or a subagent. */
export interface LiveRow extends Component {
	readonly running: boolean;
	/** One line only, for when the panel is short on rows. */
	compact: boolean;
}

/**
 * The tool calls and subagents of the running step, pinned below the chat. Their rows animate (spinner, elapsed time)
 * and grow when they finish, and the main-screen renderer clears scrollback and redraws everything whenever a line
 * above the screen changes, so rows that still change must never sit in the chat where new output can push them off
 * screen. Finished rows wait here until every row is done and are then moved into the chat in one go, in start order
 * (see `takeAll`), where they never change again. The panel never renders more than `maxRows()` lines: first finished
 * rows collapse into one line, then running rows go one line each, then the rest are counted.
 */
export class LivePanel implements Component {
	private readonly rows: LiveRow[] = [];
	private readonly maxRows: () => number;
	constructor(maxRows: () => number) {
		this.maxRows = maxRows;
	}
	add(row: LiveRow): void {
		this.rows.push(row);
	}
	get anyRunning(): boolean {
		return this.rows.some((row) => row.running);
	}
	/** Removes and returns every row, in start order, expanded for the chat. */
	takeAll(): LiveRow[] {
		const taken = this.rows.splice(0);
		for (const row of taken) row.compact = false;
		return taken;
	}
	clear(): void {
		this.rows.length = 0;
	}
	/** Every row in full, whatever the budget: for the ctrl+o transcript. */
	renderAll(width: number): string[] {
		for (const row of this.rows) row.compact = false;
		const lines = this.rows.flatMap((row) => row.render(width));
		if (lines.length > 0 && lines[0] !== "") lines.unshift("");
		return lines;
	}
	/** One line counting the rows, for when a box needs the space; nothing when there are none. */
	summary(width: number): string[] {
		if (this.rows.length === 0) return [];
		const running = this.rows.filter((row) => row.running).length;
		const done = this.rows.length - running;
		const counts = [...(running > 0 ? [`${running} running`] : []), ...(done > 0 ? [`${done} finished`] : [])];
		return [truncateToWidth(style.gray(`  ↳ ${counts.join(" · ")}`), width)];
	}
	render(width: number): string[] {
		if (this.rows.length === 0) return [];
		const budget = Math.max(3, this.maxRows());
		const full = this.renderAll(width);
		if (full.length <= budget) return full;
		const running = this.rows.filter((row) => row.running);
		const done = this.rows.length - running.length;
		const out = [""];
		if (done > 0) out.push(truncateToWidth(style.gray(`  ↳ ${done} finished`), width));
		for (const row of running) row.compact = true;
		const room = budget - out.length;
		const shown = running.length <= room ? running : running.slice(0, Math.max(0, room - 1));
		for (const row of shown) out.push(...row.render(width));
		const hidden = running.length - shown.length;
		if (hidden > 0) out.push(truncateToWidth(style.gray(`  ↳ … +${hidden} more running`), width));
		return out;
	}
	invalidate(): void {}
}

/**
 * Single-line secret entry. Shows one bullet per character and nothing else; the value is handed to `onSubmit` and
 * dropped. It keeps no history, undo or kill ring.
 */
export class MaskedInput implements Component, Focusable {
	focused = false;
	onSubmit?: (value: string) => void;
	onCancel?: () => void;
	private value = "";
	private inPaste = false;
	private pasteBuffer = "";
	private readonly prompt: string;
	constructor(prompt: string) {
		this.prompt = prompt;
	}
	get length(): number {
		return this.value.length;
	}
	handleInput(data: string): void {
		if (this.inPaste && (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))) {
			this.clear();
			this.onCancel?.();
			return;
		}
		if (data.includes("\x1b[200~")) {
			this.inPaste = true;
			this.pasteBuffer = "";
			data = data.replace("\x1b[200~", "");
		}
		if (this.inPaste) {
			this.pasteBuffer += data;
			const end = this.pasteBuffer.indexOf("\x1b[201~");
			if (end === -1) return;
			this.value += this.pasteBuffer.slice(0, end).replace(/[\r\n]/g, "");
			this.pasteBuffer = "";
			this.inPaste = false;
			return;
		}
		if (matchesKey(data, "enter")) {
			const value = this.value;
			this.clear();
			this.onSubmit?.(value);
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.clear();
			this.onCancel?.();
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.value = this.value.slice(0, -1);
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.value = "";
			return;
		}
		// Printable characters only; escape sequences (arrows, function keys) are ignored.
		if (!data.startsWith("\x1b") && !/[\u0000-\u001f\u007f]/.test(data)) this.value += data;
	}
	clear(): void {
		this.value = "";
		this.pasteBuffer = "";
		this.inPaste = false;
	}
	render(width: number): string[] {
		const bullets = "•".repeat(Math.min(this.value.length, Math.max(0, width - visibleWidth(this.prompt) - 2)));
		const cursor = this.focused ? CURSOR_MARKER : "";
		return [truncateToWidth(`${this.prompt}${bullets}${cursor}`, width)];
	}
	invalidate(): void {}
}
