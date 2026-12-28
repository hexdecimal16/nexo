import { Container, matchesKey, type SelectItem, SelectList } from "@earendil-works/pi-tui";
import type { ApprovalAnswer, ApprovalRequest, Prompter, QuestionAnswer, QuestionRequest } from "@nexo/tools";
import { BoxScroll, fitBox, type FittedBox } from "./box-fit.ts";
import { QuestionBox } from "./questions.ts";
import { escapeControl } from "./text.ts";
import { selectListTheme, style } from "./theme.ts";

/** The question, the optional note, the Allow once / Always allow / Deny list and a key hint, in a bordered box. */
class ApprovalBox extends Container implements FittedBox {
	private readonly question: string;
	private readonly note: string | undefined;
	readonly list: SelectList;
	private readonly labels: readonly SelectItem[];
	private readonly acceptInputAt: number;
	private readonly now: () => number;
	private readonly hint: string;
	private readonly scroll = new BoxScroll();
	/** False while the terminal is too small to show the command, which must not be approved unseen. */
	private answerable = true;
	constructor(question: string, note: string | undefined, labels: readonly SelectItem[], guardMs: number, now: () => number, hint: string) {
		super();
		this.hint = hint;
		this.question = question;
		this.note = note;
		this.labels = labels;
		this.list = new SelectList([...labels], labels.length, selectListTheme);
		this.now = now;
		this.acceptInputAt = now() + guardMs;
	}
	/** Keys typed ahead (for example an Enter meant for the editor) are dropped until the guard time has passed. */
	handleInput(data: string): void {
		if (this.now() < this.acceptInputAt) return;
		if (!this.answerable && !matchesKey(data, "escape") && !matchesKey(data, "ctrl+c")) return;
		if (this.scroll.handleInput(data)) return;
		this.list.handleInput(data);
	}
	override render(width: number): string[] {
		return this.renderWithin(width, Number.POSITIVE_INFINITY);
	}
	renderWithin(width: number, maxRows: number): string[] {
		const selected = this.list.getSelectedItem();
		const { lines, answerable } = fitBox(
			{
				color: style.yellow,
				title: "Approval needed",
				body: [{ text: this.question }, ...(this.note ? [{ text: this.note, color: style.gray }] : [])],
				choices: this.list.render(Math.max(1, width - 4)).map((row) => ({ row })),
				selected: this.labels.findIndex((item) => item.value === selected?.value),
				countChoices: true,
				gap: false,
				hint: this.hint,
				shortHint: "enter select · esc deny",
				noRoom: "Approval waiting: enlarge the terminal to answer · esc deny",
			},
			this.scroll,
			width,
			maxRows,
		);
		this.answerable = answerable;
		return lines;
	}
}

/** Where the approval box is drawn. */
export interface ApprovalHost {
	/** Shows the box (focused) in place of the editor and returns a function that puts the editor back. */
	show(box: FittedBox): () => void;
}

export interface ApprovalPrompterOptions {
	/** How long the box ignores input after it appears (default 400 ms). */
	guardMs?: number;
	now?: () => number;
	/** Applied to every question before it is shown (the policy builds it from unredacted tool arguments). */
	redact?: (text: string) => string;
	/** Read when a box opens: another way to answer it, added to the key hint ("or answer on your phone"); null for none. */
	extraHint?: () => string | null;
}

const KEY_HINT = "↑↓ choose · enter select · esc deny · ctrl-c deny and stop the turn";

/**
 * A policy Prompter that asks in a bordered box with Allow once, Always allow (when the request offers it) and Deny, drawn by the host in place of the editor. Questions are
 * queued, so concurrent subagents get one box each in turn. An aborted signal (Ctrl-C, turn end) closes the box and
 * denies. Deny is preselected and input is ignored for `guardMs`, so a keystroke typed ahead cannot approve a tool.
 */
export function createApprovalPrompter(host: ApprovalHost, options: ApprovalPrompterOptions = {}): Prompter {
	const guardMs = options.guardMs ?? 400;
	const now = options.now ?? Date.now;
	const redact = options.redact ?? ((text: string) => text);
	const extraHint = options.extraHint ?? (() => null);
	let queue: Promise<unknown> = Promise.resolve();

	const ask = (request: ApprovalRequest, signal: AbortSignal | undefined): Promise<ApprovalAnswer> =>
		new Promise<ApprovalAnswer>((resolve) => {
			if (signal?.aborted) return resolve("deny");
			if (request.settled?.()) return resolve("once");
			const options = [
				{ value: "once", label: "Allow once" },
				...(request.alwaysLabel ? [{ value: "always", label: escapeControl(redact(request.alwaysLabel)) }] : []),
				{ value: "deny", label: "Deny" },
			];
			const note = request.note ? escapeControl(redact(request.note)) : undefined;
			const extra = extraHint();
			const box = new ApprovalBox(escapeControl(redact(request.question)), note, options, guardMs, now, extra ? `${KEY_HINT} · ${extra}` : KEY_HINT);
			const { list } = box;
			list.setSelectedIndex(options.length - 1);
			const hide = host.show(box);
			let settled = false;
			const finish = (answer: ApprovalAnswer) => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				hide();
				resolve(answer);
			};
			const onAbort = () => finish("deny");
			signal?.addEventListener("abort", onAbort, { once: true });
			list.onSelect = (item) => finish(item.value as ApprovalAnswer);
			list.onCancel = () => finish("deny");
		});

	const askQuestions = (request: QuestionRequest, signal: AbortSignal | undefined): Promise<QuestionAnswer | null> =>
		new Promise<QuestionAnswer | null>((resolve) => {
			if (signal?.aborted) return resolve(null);
			let settled = false;
			let hide = () => {};
			const finish = (answer: QuestionAnswer | null) => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				hide();
				resolve(answer);
			};
			const onAbort = () => finish(null);
			const box = new QuestionBox(request, finish, { guardUntil: now() + guardMs, now, clean: (text) => escapeControl(redact(text)) });
			hide = host.show(box);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	return {
		interactive: true,
		approve(request, signal) {
			const next = queue.then(() => ask(request, signal));
			queue = next.catch(() => undefined);
			return next;
		},
		// Shares the approval queue, so a question box and an approval box never overlap.
		ask(request, signal) {
			const next = queue.then(() => askQuestions(request, signal));
			queue = next.catch(() => undefined);
			return next;
		},
	};
}
