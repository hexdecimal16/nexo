import { type Component, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fitLines, type LivePanel, SafeContainer } from "./components.ts";
import { style } from "./theme.ts";

/** Fewest lines of a scrolled text worth a border around them: three of the text and the one saying which are shown. */
const MIN_BORDERED_BODY = 4;
/** Fewest rows a box can be answered in: one of its text, one choice and the keys. */
const MIN_ROWS = 3;
/** Columns kept free for a scroll mark like ` (12/345 ↕)` at the end of a line. */
const MARK_WIDTH = 12;

/** A box that asks the user something and can draw itself in any number of rows. */
export interface FittedBox extends Component {
	/** At most `maxRows` lines (at least one). The last call decides which keys the box takes. */
	renderWithin(width: number, maxRows: number): string[];
}

/** Where a text taller than its window is scrolled to. */
export class BoxScroll {
	private offset = 0;
	private last = 0;
	private page = 0;
	/** The first line to show of `total` in a window of `size` lines, keeping the place within range. */
	window(total: number, size: number): number {
		this.last = Math.max(0, total - size);
		this.page = Math.max(1, size - 1);
		this.offset = Math.min(this.offset, this.last);
		return this.offset;
	}
	/** The whole text is shown: there is nothing to scroll, but the place is kept for when there is. */
	allShown(): void {
		this.page = 0;
	}
	reset(): void {
		this.offset = 0;
	}
	/** Takes page up/down and ←→ (terminals often keep the page keys for their own scrollback). */
	handleInput(data: string): boolean {
		const back = matchesKey(data, "pageUp") || matchesKey(data, "left");
		if (!back && !matchesKey(data, "pageDown") && !matchesKey(data, "right")) return false;
		if (this.page > 0) this.offset = Math.max(0, Math.min(this.last, this.offset + (back ? -this.page : this.page)));
		return true;
	}
}

export interface BoxChoice {
	/** The styled row, with its marker. */
	row: string;
	/** What choosing it means. */
	about?: string;
}

/** What a box shows; every text is already escaped. */
export interface BoxContent {
	color: (s: string) => string;
	title: string;
	/** Starts the text when there is no room for a title row. */
	shortTitle?: string;
	/** The text to read before choosing, which scrolls when it does not fit. */
	body: { text: string; color?: (s: string) => string }[];
	choices: BoxChoice[];
	selected: number;
	/** Says `(2/5)` when the choices scroll. */
	countChoices: boolean;
	/** An empty row between the choices and the keys. */
	gap: boolean;
	hint: string;
	shortHint: string;
	/** The one line shown when the box does not fit at all. */
	noRoom: string;
}

/**
 * Draws a box in at most `maxRows` lines. Short of rows, it first describes only the highlighted choice, then scrolls
 * the text inside the border, then drops the border and scrolls the choices as well. Text is never cut without a mark
 * saying so, since an approval must not hide part of the command. `answerable` is false when only `noRoom` was shown.
 */
export function fitBox(content: BoxContent, scroll: BoxScroll, width: number, maxRows: number): { lines: string[]; answerable: boolean } {
	if (maxRows < MIN_ROWS) return { lines: [truncateToWidth(content.color(content.noRoom), width)], answerable: false };
	const lines = borderedBox(content, scroll, width, maxRows) ?? compactBox(content, scroll, width, maxRows);
	return { lines: fitLines(lines, width), answerable: true };
}

const wrapBody = (content: BoxContent, width: number): string[] => content.body.flatMap(({ text, color }) => wrapTextWithAnsi(text, width).map((line) => (color ? color(line) : line)));

const wrapAbout = (choice: BoxChoice | undefined, width: number): string[] =>
	choice?.about ? wrapTextWithAnsi(choice.about, Math.max(1, width - 4)).map((line) => style.gray(`    ${line}`)) : [];

/** The first `rows` lines, ending in `…` when that cuts some off. */
const cutLines = (lines: string[], rows: number, width: number): string[] =>
	lines.length <= rows ? lines : lines.slice(0, rows).map((line, i) => (i === rows - 1 ? `${truncateToWidth(line, width - 2, "")} ${style.gray("…")}` : line));

/** Null when the border and its rows leave too little for the text and the highlighted choice's description. */
function borderedBox(content: BoxContent, scroll: BoxScroll, width: number, maxRows: number): string[] | null {
	const inner = Math.max(1, width - 4);
	const { color, choices } = content;
	const row = (s: string) => `${color("│")} ${truncateToWidth(s, inner, "…", true)} ${color("│")}`;
	const body = wrapBody(content, inner);
	const hint = wrapTextWithAnsi(content.hint, inner).map((line) => style.gray(line));
	const draw = (text: string[], options: string[]) => [
		color(`╭${"─".repeat(inner + 2)}╮`),
		...[style.bold(color(content.title)), ...text, "", ...options, ...(content.gap ? [""] : []), ...hint].map(row),
		color(`╰${"─".repeat(inner + 2)}╯`),
	];

	const described = choices.flatMap((choice) => [choice.row, ...wrapAbout(choice, inner)]);
	const whole = draw(body, described);
	if (whole.length <= maxRows) {
		scroll.allShown();
		return whole;
	}
	const room = maxRows - (whole.length - body.length - described.length) - choices.length;
	const least = Math.min(body.length, MIN_BORDERED_BODY);
	const about = wrapAbout(choices[content.selected], inner);
	// The description, or the start of it, is worth more than the border.
	if (room < least + Math.min(about.length, 1)) return null;
	const bodyRows = Math.min(body.length, Math.max(least, room - about.length));
	const shownAbout = room > bodyRows ? cutLines(about, room - bodyRows, inner) : [];
	const options = choices.flatMap((choice, i) => (i === content.selected ? [choice.row, ...shownAbout] : [choice.row]));
	if (bodyRows === body.length) {
		scroll.allShown();
		return draw(body, options);
	}
	const size = bodyRows - 1;
	const first = scroll.window(body.length, size);
	const mark = style.gray(`lines ${first + 1}–${first + size} of ${body.length} · pgup/pgdn or ←→ to scroll`);
	return draw([...body.slice(first, first + size), mark], options);
}

function compactBox(content: BoxContent, scroll: BoxScroll, width: number, maxRows: number): string[] {
	const { choices, selected } = content;
	const titled: BoxContent = content.shortTitle ? { ...content, body: content.body.map((part, i) => (i === 0 ? { ...part, text: `${content.shortTitle} · ${part.text}` } : part)) } : content;
	const room = maxRows - 1;
	let body = wrapBody(titled, width);
	const bodyRows = Math.min(body.length, Math.max(1, room - choices.length, Math.floor(room / 3)));
	const choiceRows = Math.min(choices.length, room - bodyRows);

	let hint = content.shortHint;
	if (bodyRows === body.length) scroll.allShown();
	else {
		// Wrapped again so that the mark takes no text away.
		body = wrapBody(titled, Math.max(10, width - MARK_WIDTH));
		const first = scroll.window(body.length, bodyRows);
		const end = first + bodyRows;
		const mark = style.gray(` (${end}/${body.length} ${first === 0 ? "↓" : end === body.length ? "↑" : "↕"})`);
		body = body.slice(first, end).map((line, i) => (i === bodyRows - 1 ? line + mark : line));
		hint += " · pgup/pgdn or ←→ scroll";
	}

	const firstChoice = Math.max(0, Math.min(selected - Math.floor(choiceRows / 2), choices.length - choiceRows));
	const spare = room - bodyRows - choiceRows;
	const options = choices.slice(firstChoice, firstChoice + choiceRows).flatMap((choice, i) => {
		if (firstChoice + i !== selected) return [choice.row];
		const count = content.countChoices && choiceRows < choices.length ? style.gray(` (${selected + 1}/${choices.length} ↕)`) : "";
		return [count ? truncateToWidth(choice.row, Math.max(1, width - MARK_WIDTH), "…") + count : choice.row, ...(spare > 0 ? cutLines(wrapAbout(choice, width), spare, width) : [])];
	});
	return [...body, ...options, style.gray(hint)];
}

export interface BelowChatParts {
	/** The terminal's height. */
	rows: () => number;
	panel: LivePanel;
	status: Component;
	queue: Component;
	/** The editor, or what replaces it. */
	slot: Component;
	footer: Component;
	/** The box in the slot, while one asks something. */
	box: () => FittedBox | null;
}

/**
 * Everything under the conversation. Its rows change in place, and pi-tui reprints the whole session when a line above
 * the screen changes, so while a box is open they are kept to the height of the screen: the box gets the rows the
 * others leave, and when that is too few, the live rows shrink to one line and the status and queue make way.
 */
export class BelowChat extends SafeContainer {
	private readonly parts: BelowChatParts;
	constructor(parts: BelowChatParts) {
		super();
		this.parts = parts;
		for (const part of [parts.panel, parts.status, parts.queue, parts.slot, parts.footer]) this.addChild(part);
	}
	override render(width: number): string[] {
		const box = this.parts.box();
		if (!box) return super.render(width);
		const { panel, status, queue } = this.parts;
		const rows = this.parts.rows();
		const footer = rows > 1 ? fitLines(this.parts.footer.render(width), width) : [];
		const limit = Math.max(1, rows - footer.length);
		const others = fitLines([...panel.render(width), ...status.render(width), ...queue.render(width)], width);
		const whole = box.renderWithin(width, Number.POSITIVE_INFINITY);
		if (others.length + whole.length <= limit) return [...others, ...whole, ...footer];
		const summary = panel.summary(width);
		const around = limit >= 10 ? ["", ...summary] : limit >= 6 ? summary : [];
		return [...around, ...box.renderWithin(width, limit - around.length), ...footer];
	}
}
