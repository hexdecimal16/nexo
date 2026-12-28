import { Container, matchesKey } from "@earendil-works/pi-tui";
import type { Question, QuestionAnswer, QuestionAnswerItem, QuestionRequest } from "@nexo/tools";
import { type BoxChoice, BoxScroll, fitBox, type FittedBox } from "./box-fit.ts";
import { style } from "./theme.ts";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ESC = "\u001b";
const OTHER_LABEL = "Type your own answer";
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

export interface QuestionBoxOptions {
	/** Input before this time is dropped, so a keystroke typed ahead cannot answer. */
	guardUntil: number;
	now: () => number;
	/** Escapes and redacts model text before it is drawn. */
	clean: (text: string) => string;
}

/**
 * An `ask_user` box: one question at a time, ↑↓ to move, space to toggle (multi-select), enter to answer, and a
 * "Type your own answer" row that opens a one-line text field. Esc declines the whole request.
 */
export class QuestionBox extends Container implements FittedBox {
	private index = 0;
	private cursor = 0;
	private picked = new Set<number>();
	private typing = false;
	private draft = "";
	private inPaste = false;
	private pasteBuffer = "";
	private readonly scroll = new BoxScroll();
	/** False while the terminal is too small to show the question. */
	private answerable = true;
	private readonly answers: QuestionAnswerItem[] = [];
	private readonly request: QuestionRequest;
	private readonly onDone: (answer: QuestionAnswer | null) => void;
	private readonly options: QuestionBoxOptions;

	constructor(request: QuestionRequest, onDone: (answer: QuestionAnswer | null) => void, options: QuestionBoxOptions) {
		super();
		this.request = request;
		this.onDone = onDone;
		this.options = options;
	}

	private get question(): Question {
		return this.request.questions[this.index] as Question;
	}

	handleInput(data: string): void {
		if (this.options.now() < this.options.guardUntil) return;
		if (!this.answerable) {
			if (matchesKey(data, "escape")) this.onDone(null);
			return;
		}
		if (!this.inPaste && this.scroll.handleInput(data)) return;
		const q = this.question;
		const other = q.options.length;
		if (this.typing) {
			if (this.inPaste || data.includes(PASTE_START)) {
				this.paste(data);
				return;
			}
			if (data === "\r" || data === "\n") {
				if (this.draft.trim()) this.commit([], this.draft.trim());
				else this.typing = false;
			} else if (data === ESC) this.typing = false;
			else if (data === "\x7f" || data === "\b") this.draft = [...this.draft].slice(0, -1).join("");
			else if (!data.includes(ESC)) this.draft += data.replace(/[\u0000-\u001f\u007f]/g, "");
			return;
		}
		const rows = other + 1;
		if (data === UP) this.cursor = (this.cursor - 1 + rows) % rows;
		else if (data === DOWN) this.cursor = (this.cursor + 1) % rows;
		else if (data === " " && q.multiSelect && this.cursor < other) {
			if (this.picked.has(this.cursor)) this.picked.delete(this.cursor);
			else this.picked.add(this.cursor);
		} else if (data === "\r" || data === "\n") {
			if (this.cursor === other) {
				this.typing = true;
				this.draft = "";
			} else if (q.multiSelect) {
				if (this.picked.size === 0) this.picked.add(this.cursor);
				this.commit(q.options.filter((_, i) => this.picked.has(i)).map((o) => o.label));
			} else this.commit([(q.options[this.cursor] as { label: string }).label]);
		} else if (data === ESC) this.onDone(null);
	}

	/** Bracketed paste (the terminal wraps pasted text in ESC[200~ … ESC[201~), possibly split across chunks. */
	private paste(data: string): void {
		const start = data.indexOf(PASTE_START);
		if (start !== -1) {
			this.inPaste = true;
			this.pasteBuffer = "";
			data = data.slice(start + PASTE_START.length);
		}
		this.pasteBuffer += data;
		const end = this.pasteBuffer.indexOf(PASTE_END);
		if (end === -1) return;
		const text = this.pasteBuffer.slice(0, end);
		const rest = this.pasteBuffer.slice(end + PASTE_END.length);
		this.inPaste = false;
		this.pasteBuffer = "";
		// One-line field: newlines and tabs become spaces, other control characters are dropped.
		this.draft += text.replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "");
		if (rest) this.handleInput(rest);
	}

	private commit(selected: string[], text?: string): void {
		this.answers.push({ question: this.question.question, selected, ...(text ? { text } : {}) });
		this.index++;
		this.cursor = 0;
		this.scroll.reset();
		this.picked = new Set();
		this.typing = false;
		this.draft = "";
		this.inPaste = false;
		this.pasteBuffer = "";
		if (this.index >= this.request.questions.length) this.onDone({ answers: [...this.answers] });
	}

	override render(width: number): string[] {
		return this.renderWithin(width, Number.POSITIVE_INFINITY);
	}

	renderWithin(width: number, maxRows: number): string[] {
		if (this.index >= this.request.questions.length) return [];
		const clean = this.options.clean;
		const q = this.question;
		const total = this.request.questions.length;
		const title = `Question${total > 1 ? ` ${this.index + 1}/${total}` : ""}${q.header ? ` · ${clean(q.header)}` : ""}`;
		const pick = (label: string, here: boolean) => (here ? style.bold(`→ ${label}`) : `  ${label}`);
		const choices: BoxChoice[] = q.options.map((o, i) => {
			const mark = q.multiSelect ? (this.picked.has(i) ? "[x] " : "[ ] ") : "";
			return { row: pick(`${mark}${clean(o.label)}`, this.cursor === i), ...(o.description ? { about: clean(o.description) } : {}) };
		});
		choices.push({ row: pick(OTHER_LABEL, this.cursor === q.options.length) });
		if (this.typing) choices.push({ row: `  › ${this.draft}▏` });
		const { lines, answerable } = fitBox(
			{
				color: style.cyan,
				title,
				shortTitle: title,
				body: [{ text: clean(q.question) }],
				choices,
				selected: this.typing ? choices.length - 1 : this.cursor,
				countChoices: !this.typing,
				gap: true,
				hint: this.typing
					? "type your answer · enter send · esc back to the options"
					: `↑↓ choose${q.multiSelect ? " · space toggle" : ""} · enter answer · esc skip all questions · ctrl-c stop the turn`,
				shortHint: this.typing ? "enter send · esc back" : `${q.multiSelect ? "space toggle · " : ""}enter answer · esc skip`,
				noRoom: "Question waiting: enlarge the terminal to answer · esc skip",
			},
			this.scroll,
			width,
			maxRows,
		);
		this.answerable = answerable;
		return lines;
	}
}
