import { randomBytes } from "node:crypto";
import { NexoError } from "@nexo/telemetry";
import type { ApprovalAnswer, ApprovalRequest, Prompter, QuestionAnswer, QuestionAnswerItem, QuestionRequest } from "@nexo/tools";
import type { PendingPrompt, PromptOutcome, PromptQuestion } from "../public/lib/types.ts";

/** Longest typed answer to an `ask_user` question that is passed on to the model. */
export const TYPED_ANSWER_CHARS = 2000;

const FROM_PHONE = " · from this phone";

/** How a waiting request ended. `summary` is redacted and is what the transcript and the terminal show. */
export interface PromptDone {
	requestId: string;
	kind: PendingPrompt["kind"];
	outcome: PromptOutcome;
	summary: string;
}

export interface RemotePrompterOptions {
	/** Applied to every string shown on the phone (the policy builds questions from unredacted tool arguments). */
	redact: (text: string) => string;
	/** A request reached the front of the queue and now waits for the phone. */
	onRequest: (prompt: PendingPrompt) => void;
	/** The waiting request ended: answered from the phone, or cancelled because its turn stopped. */
	onDone: (done: PromptDone) => void;
	newId?: () => string;
}

export interface RemotePrompter {
	/** Pass as `SessionDeps.prompter`. */
	readonly prompter: Prompter;
	/** The request waiting for the phone, or null. */
	pending(): PendingPrompt | null;
	/**
	 * Answers the waiting request with the body of `POST …/answer`. Throws INVALID_REQUEST for a malformed answer and
	 * CONFLICT when `requestId` is not the waiting request. `stop` is true when the answer also asks to stop the turn.
	 */
	answer(body: unknown): { stop: boolean };
}

interface Waiting {
	prompt: PendingPrompt;
	answer(body: Record<string, unknown>): { stop: boolean };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): NexoError {
	return new NexoError({ code: "INVALID_REQUEST", message });
}

/**
 * A policy Prompter answered from the phone. Approvals and `ask_user` questions share one queue, as in the TUI, so
 * concurrent subagents wait their turn and the phone shows one request at a time. An aborted signal denies (or
 * declines the questions), and a request whose `settled()` is true at the front of the queue is allowed without asking.
 */
export function createRemotePrompter(options: RemotePrompterOptions): RemotePrompter {
	const { redact } = options;
	const newId = options.newId ?? (() => randomBytes(9).toString("base64url"));
	let queue: Promise<unknown> = Promise.resolve();
	let current: Waiting | null = null;

	const askApproval = (request: ApprovalRequest, signal: AbortSignal | undefined): Promise<ApprovalAnswer> =>
		new Promise<ApprovalAnswer>((resolve) => {
			if (signal?.aborted) return resolve("deny");
			if (request.settled?.()) return resolve("once");
			const alwaysLabel = request.alwaysLabel ? redact(request.alwaysLabel) : null;
			const prompt: PendingPrompt = { requestId: newId(), kind: "approval", question: redact(request.question), note: request.note ? redact(request.note) : null, alwaysLabel };
			let settled = false;
			const finish = (answer: ApprovalAnswer, outcome: PromptOutcome, summary: string): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				current = null;
				options.onDone({ requestId: prompt.requestId, kind: "approval", outcome, summary });
				resolve(answer);
			};
			const onAbort = (): void => finish("deny", "cancelled", "Not answered · the turn stopped");
			signal?.addEventListener("abort", onAbort, { once: true });
			current = {
				prompt,
				answer: (body) => {
					const choice = body.approval;
					if (choice !== "once" && choice !== "always" && choice !== "deny" && choice !== "deny_stop") throw invalid("approval must be once, always, deny or deny_stop");
					if (choice === "always" && !alwaysLabel) throw invalid("This request has no Always allow choice");
					if (choice === "once") finish("once", "allowed", `Allowed once${FROM_PHONE}`);
					else if (choice === "always") finish("always", "allowed", `${(alwaysLabel ?? "").replace(/^Always allow\b/, "Always allowed:")}${FROM_PHONE}`);
					else if (choice === "deny") finish("deny", "denied", `Denied${FROM_PHONE}`);
					else finish("deny", "denied", `Denied · turn stopped${FROM_PHONE}`);
					return { stop: choice === "deny_stop" };
				},
			};
			options.onRequest(prompt);
		});

	const askQuestions = (request: QuestionRequest, signal: AbortSignal | undefined): Promise<QuestionAnswer | null> =>
		new Promise<QuestionAnswer | null>((resolve) => {
			if (signal?.aborted) return resolve(null);
			const questions: PromptQuestion[] = request.questions.map((q) => ({
				question: redact(q.question),
				header: q.header ? redact(q.header) : null,
				options: q.options.map((o) => ({ label: redact(o.label), description: o.description ? redact(o.description) : null })),
				multiSelect: q.multiSelect === true,
			}));
			const prompt: PendingPrompt = { requestId: newId(), kind: "question", questions };
			let settled = false;
			const finish = (answer: QuestionAnswer | null, outcome: PromptOutcome, summary: string): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				current = null;
				options.onDone({ requestId: prompt.requestId, kind: "question", outcome, summary });
				resolve(answer);
			};
			const onAbort = (): void => finish(null, "cancelled", "Not answered · the turn stopped");
			signal?.addEventListener("abort", onAbort, { once: true });
			current = {
				prompt,
				answer: (body) => {
					if (body.answers === null) {
						finish(null, "skipped", "Skipped · nexo carries on without answers");
						return { stop: false };
					}
					const count = request.questions.length;
					if (!Array.isArray(body.answers) || body.answers.length !== count) throw invalid(`answers must be null or a list with one answer for each of the ${count} question(s)`);
					const answers: QuestionAnswerItem[] = [];
					const parts: string[] = [];
					for (let i = 0; i < count; i++) {
						const asked = request.questions[i];
						const shown = questions[i];
						const raw: unknown = body.answers[i];
						if (!asked || !shown || !isRecord(raw)) throw invalid(`Answer ${i + 1} must be an object with selected and text`);
						const picked = raw.selected === undefined ? [] : raw.selected;
						if (!Array.isArray(picked) || picked.some((label) => typeof label !== "string")) throw invalid(`Answer ${i + 1}: selected must be a list of option labels`);
						// The phone only saw redacted labels, so a picked label is matched by position and the model gets the original.
						const indexes = new Set<number>();
						for (const label of picked as string[]) {
							const index = shown.options.findIndex((o, j) => o.label === label || asked.options[j]?.label === label);
							if (index < 0) throw invalid(`Answer ${i + 1}: "${label.slice(0, 80)}" is not one of the options`);
							indexes.add(index);
						}
						if (indexes.size > 1 && !asked.multiSelect) throw invalid(`Answer ${i + 1}: this question takes one option`);
						if (raw.text !== undefined && typeof raw.text !== "string") throw invalid(`Answer ${i + 1}: text must be a string`);
						const text = typeof raw.text === "string" ? raw.text.trim().slice(0, TYPED_ANSWER_CHARS) : "";
						const order = [...indexes].sort((a, b) => a - b);
						answers.push({ question: asked.question, selected: order.map((j) => asked.options[j]?.label ?? ""), ...(text ? { text } : {}) });
						const said = [...order.map((j) => shown.options[j]?.label ?? ""), ...(text ? [redact(text)] : [])];
						parts.push(`${shown.header ?? `Q${i + 1}`}: ${said.length > 0 ? said.join(", ") : "no answer"}`);
					}
					finish({ answers }, "answered", `Answered · ${parts.join(" · ")}`);
					return { stop: false };
				},
			};
			options.onRequest(prompt);
		});

	return {
		prompter: {
			interactive: true,
			approve(request, signal) {
				const next = queue.then(() => askApproval(request, signal));
				queue = next.catch(() => undefined);
				return next;
			},
			// Shares the approval queue, so a question and an approval never wait on the phone at the same time.
			ask(request, signal) {
				const next = queue.then(() => askQuestions(request, signal));
				queue = next.catch(() => undefined);
				return next;
			},
		},
		pending: () => current?.prompt ?? null,
		answer(body) {
			if (!isRecord(body) || typeof body.requestId !== "string") throw invalid("The answer needs a requestId");
			if (!current || current.prompt.requestId !== body.requestId) {
				throw new NexoError({
					code: "CONFLICT",
					message: "That request is no longer waiting for an answer",
					hint: "It was answered already or its turn stopped",
					context: { requestId: body.requestId.slice(0, 64) },
				});
			}
			return current.answer(body);
		},
	};
}
