import "../lib/icons.ts";
import { ApiError, api, errorText } from "../lib/api.ts";
import { $, el, icon } from "../lib/dom.ts";
import { clock, duration, plural, shortDuration, usd } from "../lib/format.ts";
import { type MarkdownOptions, renderMarkdown } from "../lib/markdown.ts";
import { fileHref } from "../lib/paths.ts";
import type { AnswerRequest, ApprovalChoice, FilesResponse, PendingPrompt, QueuedItem, RemoteEvent, ReturnedDraft, SendResponse, SessionSnapshot, StopResponse, StreamEvent, ToolState, TurnsPage } from "../lib/types.ts";

type BlockEvent = Extract<RemoteEvent, { type: "block" }>;
type ToolEvent = Extract<RemoteEvent, { type: "tool" }>;
type SubagentEvent = Extract<RemoteEvent, { type: "subagent" }>;
type TurnEnd = Extract<RemoteEvent, { type: "turn_end" }>;
type QuestionPrompt = Extract<PendingPrompt, { kind: "question" }>;
type MarkState = "running" | "ok" | "error" | "think" | "think-live";

const sessionId = new URLSearchParams(location.search).get("id") ?? "";
if (!sessionId) location.replace("/");
const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
const DRAFT_KEY = `nexo-remote-draft:${sessionId}`;
const RETURNED_KEY = `nexo-remote-returned:${sessionId}`;
/** Lines of streaming thinking and of tool output shown under a collapsed row, as in the TUI. */
const PREVIEW_LINES = 4;
/** Taps on an approval or question card are ignored this long after it appears, as in the TUI. */
const GUARD_MS = 400;

const items = $("items");
const ta = $<HTMLTextAreaElement>("ta");
const send = $<HTMLButtonElement>("send");
const stop = $<HTMLButtonElement>("stop");
const expandButton = $<HTMLButtonElement>("expand");
const approvalCard = $("approval");
const questionCard = $("question");

interface ThinkingView {
	kind: "thinking";
	fold: HTMLDetailsElement;
	mark: HTMLElement;
	label: HTMLElement;
	lines: HTMLElement;
	body: HTMLElement;
	tail: HTMLElement;
	startedAt: number;
	/** When the block was first seen done; null while it streams. */
	endedAt: number | null;
	/** False for a block loaded already finished without a duration: the transcript keeps no timing, so it reads "Thought". */
	measured: boolean;
	done: boolean;
}
interface TextView {
	kind: "text";
	node: HTMLElement;
}
interface RowView {
	fold: HTMLDetailsElement;
	mark: HTMLElement;
	title: HTMLElement;
	dur: HTMLElement;
	body: HTMLElement;
	preview: HTMLElement;
	state: ToolState;
}

const blocks = new Map<string, ThinkingView | TextView>();
const tools = new Map<string, RowView>();
const subagents = new Map<string, RowView>();

let source: EventSource | null = null;
let lastEventId = "";
let connection: "connecting" | "online" | "reconnecting" | "offline" = "connecting";
let everConnected = false;
let running = false;
let stopping = false;
let sending = false;
let turnStartedAt: number | null = null;
let turnCost = 0;
let sessionCost = 0;
let cwd = "";
/** Which program owns the session: nexo remote for this phone, or a terminal chat that shares it. */
let where: "phone" | "terminal" = "phone";
let noticeTimer = 0;
let prompt: PendingPrompt | null = null;
let shownPromptId: string | null = null;
let queue: QueuedItem[] = [];
let expanded = false;
let firstTurn: number | null = null;
let earlierTurns = 0;
let reloadTimer = 0;
let backoffMs = 3000;
let errorTimer = 0;
let bannerTimer = 0;
/** Links paths in answers to the files page once the session's served folders are known. */
let markdownOptions: MarkdownOptions = {};

$<HTMLAnchorElement>("files").href = fileHref(sessionId);

/** Fetches the session's served folders once. On failure paths stay plain text and the next load tries again. */
async function loadFileRoots(): Promise<void> {
	if (markdownOptions.files) return;
	try {
		const res = await api<FilesResponse>(`${base}/files`);
		const roots = res.roots.map(({ path, label }) => ({ path, label }));
		markdownOptions = { files: { roots, href: (path) => fileHref(sessionId, path) } };
	} catch {
		// Answers still render, without file links.
	}
}

function store(kind: "local" | "session"): Storage | null {
	try {
		return kind === "local" ? localStorage : sessionStorage;
	} catch {
		return null;
	}
}

function nearBottom(): boolean {
	return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
}

function scrollEnd(): void {
	window.scrollTo(0, document.documentElement.scrollHeight);
}

/** A short status line under the title: the session moved or closed elsewhere. */
function showNotice(text: string): void {
	$("notice-text").textContent = text;
	$("notice").hidden = false;
	clearTimeout(noticeTimer);
	noticeTimer = window.setTimeout(() => {
		$("notice").hidden = true;
	}, 6000);
}

function showError(error: unknown): void {
	$("composer-error-text").textContent = errorText(error);
	$("composer-error").hidden = false;
	clearTimeout(errorTimer);
	errorTimer = window.setTimeout(() => {
		$("composer-error").hidden = true;
	}, 6000);
}

// ---- Rows: thinking, tool calls, subagents ----

function setMark(mark: HTMLElement, state: MarkState): void {
	if (state === "running") {
		mark.className = "mark run";
		mark.replaceChildren(icon("spinner", 16, "spin"));
	} else if (state === "ok") {
		mark.className = "mark ok";
		mark.replaceChildren(icon("check", 16));
	} else if (state === "error") {
		mark.className = "mark err";
		mark.replaceChildren(icon("cross", 16));
	} else {
		mark.className = "mark";
		mark.replaceChildren(state === "think-live" ? icon("spinner", 16, "spin") : icon("think", 16));
	}
}

function fold(className: string, mark: HTMLElement, title: HTMLElement, dur: HTMLElement, body: HTMLElement): HTMLDetailsElement {
	const details = el("details", { class: `fold ${className}` }, el("summary", {}, mark, title, dur, icon("chev", 14, "disc")), body);
	details.open = expanded;
	return details;
}

function rowView(className: string): RowView {
	const mark = el("span", { class: "mark" });
	const title = el("span", { class: "tw" });
	const dur = el("span", { class: "dur" });
	const body = el("div", { class: "body" });
	return { fold: fold(className, mark, title, dur, body), mark, title, dur, body, preview: el("div", { class: "preview" }), state: "running" };
}

function firstLines(text: string, count: number, fromEnd = false): string {
	const lines = text.split("\n").filter((line) => line.trim());
	return (fromEnd ? lines.slice(-count) : lines.slice(0, count)).join("\n");
}

function thinkingLabel(view: ThinkingView, durationMs: number | null): void {
	if (!view.done) view.label.textContent = `Thinking… ${duration(Date.now() - view.startedAt)}`;
	else if (durationMs !== null) view.label.textContent = `Thought for ${shortDuration(durationMs)}`;
	else if (view.measured) view.label.textContent = `Thought for ${shortDuration((view.endedAt ?? Date.now()) - view.startedAt)}`;
	else view.label.textContent = "Thought";
}

function renderBlock(e: BlockEvent, target: Node): void {
	const existing = blocks.get(e.blockId);
	if (e.kind === "text") {
		let view = existing?.kind === "text" ? existing : undefined;
		if (!view) {
			view = { kind: "text", node: el("div", { class: "msg assistant" }) };
			blocks.set(e.blockId, view);
			target.appendChild(view.node);
		}
		view.node.replaceChildren(renderMarkdown(e.text, markdownOptions));
		return;
	}
	let view = existing?.kind === "thinking" ? existing : undefined;
	if (!view) {
		const mark = el("span", { class: "mark" });
		const label = el("span", { class: "tw" });
		const lines = el("span", { class: "dur" });
		const body = el("div", { class: "body" });
		view = { kind: "thinking", fold: fold("think", mark, label, lines, body), mark, label, lines, body, tail: el("div", { class: "preview" }), startedAt: Date.now() - (e.durationMs ?? 0), endedAt: null, measured: !e.done || e.durationMs !== null, done: false };
		blocks.set(e.blockId, view);
		target.appendChild(view.fold);
		target.appendChild(view.tail);
	}
	view.done = e.done;
	if (e.done && view.endedAt === null) view.endedAt = Date.now();
	view.body.textContent = e.text;
	view.lines.textContent = plural(e.text.split("\n").filter((line) => line.trim()).length, "line", "lines");
	view.fold.classList.toggle("live", !e.done);
	setMark(view.mark, e.done ? "think" : "think-live");
	thinkingLabel(view, e.durationMs);
	// While nexo thinks, its latest lines show under the row; once it is done, only the row stays.
	view.tail.textContent = firstLines(e.text, PREVIEW_LINES, true);
	view.tail.hidden = e.done || !view.tail.textContent;
}

function renderTool(e: ToolEvent, target: Node): void {
	let view = tools.get(e.toolCallId);
	if (!view) {
		view = rowView(e.depth > 0 ? "tool sub" : "tool");
		tools.set(e.toolCallId, view);
		target.appendChild(view.fold);
		target.appendChild(view.preview);
	}
	view.state = e.state;
	setMark(view.mark, e.state);
	view.title.replaceChildren(el("b", {}, e.name), e.summary ? ` ${e.summary}` : "");
	view.dur.textContent = e.state === "running" ? "running" : e.durationMs === null ? "" : shortDuration(e.durationMs);
	view.body.textContent = [e.args, e.output].filter(Boolean).join("\n");
	view.preview.textContent = firstLines(e.preview, PREVIEW_LINES);
	view.preview.hidden = !view.preview.textContent;
	paintWaiting();
}

/** While an approval or question is open, the unfinished tool calls wait on it: amber mark and "waiting for you". */
function paintWaiting(): void {
	for (const view of tools.values()) {
		if (view.state !== "running") continue;
		if (prompt) {
			view.mark.className = "mark warn";
			view.mark.replaceChildren(icon("alert", 16));
			view.dur.textContent = "waiting for you";
		} else {
			setMark(view.mark, "running");
			view.dur.textContent = "running";
		}
	}
}

function renderSubagent(e: SubagentEvent, target: Node): void {
	let view = subagents.get(e.runId);
	if (!view) {
		view = rowView("tool sub");
		subagents.set(e.runId, view);
		target.appendChild(view.fold);
		target.appendChild(view.preview);
	}
	setMark(view.mark, e.state);
	view.title.replaceChildren(el("b", {}, "subagent"), ` ${e.taskId || firstLines(e.instruction, 1)}`);
	view.dur.textContent = e.state === "running" ? "running" : e.state === "ok" ? "done" : "failed";
	view.body.textContent = e.instruction;
	view.preview.textContent = e.latest;
	view.preview.hidden = !e.latest;
}

function turnEnd(e: TurnEnd, target: Node, live: boolean): void {
	const parts: string[] = [];
	if (e.status === "aborted") parts.push(e.stoppedFromPhone ? "Stopped from this phone" : "Stopped");
	else if (e.status === "failed") parts.push(`Failed${e.error ? `: ${e.error}` : ""}`);
	else if (e.status === "budget_exceeded") parts.push(`Over budget${e.error ? `: ${e.error}` : ""}`);
	if (e.model) parts.push(e.model);
	if (e.durationMs !== null) parts.push(duration(e.durationMs));
	if (e.costUsd !== null) parts.push(usd(e.costUsd));
	if (e.returned && e.returned.texts.length > 0) parts.push(`${plural(e.returned.texts.length, "queued message", "queued messages")} moved back into the box`);
	const bad = e.status === "failed" || e.status === "budget_exceeded";
	target.appendChild(el("div", { class: bad ? "turn-foot bad" : "turn-foot" }, parts.join(" · ")));
	if (!live) return;
	running = false;
	turnStartedAt = null;
	for (const view of blocks.values()) {
		if (view.kind === "thinking" && !view.done) {
			view.done = true;
			view.endedAt = Date.now();
			view.fold.classList.remove("live");
			setMark(view.mark, "think");
			thinkingLabel(view, null);
			view.tail.hidden = true;
		}
	}
	if (e.returned) applyReturned(e.returned);
}

/** Draws one render item. `live` items come from the stream and also change the turn's state; snapshot items do not. */
function apply(event: RemoteEvent, target: Node, live: boolean): void {
	switch (event.type) {
		case "turn_start":
			target.appendChild(el("div", { class: "turn-sep" }, `Turn ${event.turnIndex}${event.at ? ` · ${clock(event.at)}` : ""}`));
			target.appendChild(el("div", { class: "msg user" }, event.text));
			// What the terminal did is labelled; what this phone did is not.
			if (event.source === "terminal") target.appendChild(el("div", { class: "steer-cap" }, "from the terminal"));
			if (live) {
				running = true;
				turnStartedAt = event.at ? Date.parse(event.at) : Date.now();
				turnCost = 0;
			}
			return;
		case "block":
			renderBlock(event, target);
			return;
		case "tool":
			renderTool(event, target);
			return;
		case "subagent":
			renderSubagent(event, target);
			return;
		case "steer_injected":
			target.appendChild(el("div", { class: "msg user steered" }, event.text));
			target.appendChild(el("div", { class: "steer-cap" }, event.source === "terminal" ? "from the terminal · sent into the running turn" : "sent into the running turn"));
			return;
		case "note":
			target.appendChild(el("div", { class: "turn-foot" }, event.text));
			return;
		case "cost":
			turnCost = event.turnCostUsd;
			return;
		case "prompt":
			prompt = event.prompt;
			showPrompt();
			return;
		case "prompt_done":
			if (prompt?.requestId === event.requestId) {
				prompt = null;
				showPrompt();
			}
			target.appendChild(el("div", { class: "answered" }, event.summary));
			return;
		case "queue":
			queue = event.items;
			renderQueue();
			return;
		case "session":
			setTitle(event.title);
			sessionCost = event.costUsd;
			renderWhere();
			return;
		case "turn_end":
			turnEnd(event, target, live);
			return;
	}
}

function setTitle(title: string): void {
	const text = title.trim() || "(untitled)";
	$("title").textContent = text;
	document.title = `nexo remote · ${text}`;
}

function renderWhere(): void {
	$("where").textContent = `${cwd} · ${usd(sessionCost)}`;
}

function renderEarlier(): void {
	const button = $<HTMLButtonElement>("earlier");
	button.hidden = earlierTurns <= 0 || firstTurn === null;
	button.textContent = `Show ${plural(Math.min(earlierTurns, 3), "earlier turn", "earlier turns")}`;
}

// ---- Composer: message box, queue, stop, approvals and questions ----

function renderComposer(): void {
	const waiting = prompt !== null;
	const offline = connection === "offline" || connection === "reconnecting";
	$("inputbar").hidden = waiting;
	$("status").hidden = !running || waiting;
	ta.placeholder = offline ? "Waiting for the Mac. Your draft is kept." : running ? "Steer the running turn…" : "Message nexo";
	$("steer-hint").hidden = !(running && !waiting && ta.value.trim());
	send.disabled = sending || offline || !ta.value.trim();
	send.setAttribute("aria-label", running ? "Send to the running turn" : "Send");
	tickStatus();
}

function tickStatus(): void {
	if (!running || stopping) return;
	const elapsed = turnStartedAt === null ? "" : ` · ${duration(Date.now() - turnStartedAt)}`;
	$("status-text").textContent = `Running${elapsed} · ${usd(turnCost)}`;
}

function fit(): void {
	ta.style.height = "auto";
	ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`;
}

function saveDraft(): void {
	const local = store("local");
	if (!local) return;
	if (ta.value) local.setItem(DRAFT_KEY, ta.value);
	else local.removeItem(DRAFT_KEY);
}

/** Queued messages a stopped or failed turn handed back go into the box once, ahead of the draft, as in the TUI. */
function applyReturned(draft: ReturnedDraft): void {
	if (draft.texts.length === 0) return;
	const key = JSON.stringify([draft.id, draft.texts]);
	const session = store("session");
	if (session?.getItem(RETURNED_KEY) === key) return;
	session?.setItem(RETURNED_KEY, key);
	ta.value = [...draft.texts, ta.value.trim()].filter(Boolean).join("\n\n");
	saveDraft();
	fit();
	renderComposer();
}

function renderQueue(): void {
	$("queue").replaceChildren(
		...queue.map((item) => {
			const remove = el("button", { class: "x iconbtn small", type: "button", "aria-label": "Remove queued message" }, icon("cross", 14));
			remove.addEventListener("click", () => {
				remove.disabled = true;
				void api<{ queue: QueuedItem[] }>(`${base}/queue/${encodeURIComponent(item.id)}`, { method: "DELETE" })
					.then((r) => {
						queue = r.queue;
						renderQueue();
					})
					.catch((error: unknown) => {
						remove.disabled = false;
						showError(error);
					});
			});
			const how = item.steered ? " · reaches nexo at its next step: " : " · runs when this turn ends: ";
			const from = item.source === "terminal" ? " from the terminal" : "";
			return el("div", { class: "queued" }, el("span", {}, el("b", {}, "Queued"), from, how, el("span", { class: "t" }, item.text)), remove);
		}),
	);
}

/** Buttons and fields of a card wake up GUARD_MS after it appears, so a tap meant for something else cannot answer it. */
function arm(card: HTMLElement, after?: () => void): void {
	const controls = card.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input");
	for (const control of controls) control.disabled = true;
	window.setTimeout(() => {
		for (const control of controls) control.disabled = false;
		after?.();
	}, GUARD_MS);
}

async function answer(body: AnswerRequest, card: HTMLElement, rearm: () => void): Promise<void> {
	for (const control of card.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) control.disabled = true;
	try {
		await api(`${base}/answer`, { method: "POST", body });
		prompt = null;
		showPrompt();
	} catch (error) {
		showError(error);
		if (error instanceof ApiError && error.status === 409) {
			prompt = null;
			showPrompt();
		} else rearm();
	}
}

function buildApproval(p: Extract<PendingPrompt, { kind: "approval" }>): void {
	const choice = (value: ApprovalChoice, label: string, description: string, className: string, mono = false): HTMLButtonElement =>
		el("button", { class: className ? `choice ${className}` : "choice", type: "button", "data-a": value }, el("span", {}, el("b", {}, label), el("span", { class: mono ? "d mono" : "d" }, description)));
	const always = p.alwaysLabel ? p.alwaysLabel.replace(/^Always allow\s+/i, "").replace(/`/g, "") : null;
	approvalCard.replaceChildren(
		el("div", { class: "cap" }, icon("alert", 15), "Approval needed"),
		el("p", { class: "q" }, p.question),
		...(p.note ? [el("p", { class: "note" }, p.note)] : []),
		...(where === "terminal" ? [el("p", { class: "note" }, "Also waiting in the Mac’s terminal. The first answer counts.")] : []),
		el(
			"div",
			{ class: "choices" },
			choice("once", "Allow once", "Run it this time", "primary"),
			always ? choice("always", "Always allow", always, "", true) : null,
			choice("deny", "Deny", "nexo is told no and carries on", "deny"),
		),
		el("div", { class: "actions" }, el("button", { class: "btn ghost subtle", type: "button", "data-a": "deny_stop" }, "Deny and stop the turn")),
	);
	arm(approvalCard);
}

approvalCard.addEventListener("click", (event) => {
	const button = (event.target as Element).closest<HTMLButtonElement>("[data-a]");
	if (!button || button.disabled || prompt?.kind !== "approval") return;
	void answer({ requestId: prompt.requestId, approval: button.dataset.a as ApprovalChoice }, approvalCard, () => arm(approvalCard));
});

function buildQuestion(p: QuestionPrompt): void {
	const answers = p.questions.map(() => ({ selected: [] as string[], text: "" }));
	const count = p.questions.length;
	let index = 0;
	const isAnswered = (i: number): boolean => {
		const a = answers[i];
		return a !== undefined && (a.selected.length > 0 || a.text.trim().length > 0);
	};
	const tabs: HTMLButtonElement[] = [];
	const panes: HTMLElement[] = [];
	const skip = el("button", { class: "btn", type: "button" }, "Skip");
	const next = el("button", { class: "btn primary", type: "button" }, "Next");
	const sync = (): void => {
		tabs.forEach((tab, i) => {
			tab.classList.toggle("done", isAnswered(i));
			const tick = tab.querySelector<SVGElement>(".tick");
			if (tick) tick.style.display = isAnswered(i) ? "" : "none";
		});
		const last = index === count - 1;
		next.textContent = last ? (count > 1 ? "Send answers" : "Send answer") : "Next";
		next.disabled = last ? !answers.every((_, i) => isAnswered(i)) : !isAnswered(index);
	};
	const show = (i: number): void => {
		index = i;
		tabs.forEach((tab, j) => tab.setAttribute("aria-selected", String(i === j)));
		panes.forEach((pane, j) => {
			pane.hidden = i !== j;
		});
		sync();
	};
	p.questions.forEach((q, i) => {
		const answer = answers[i] ?? { selected: [], text: "" };
		const input = el("input", { type: "text", placeholder: "Or type your own answer", "aria-label": `Your own answer to: ${q.question}` });
		const choices = el("div", { class: "choices" });
		const paint = (): void => {
			for (const node of choices.querySelectorAll<HTMLButtonElement>(".choice")) {
				const on = answer.selected.includes(node.dataset.label ?? "");
				node.classList.toggle("picked", on);
				node.setAttribute("aria-pressed", String(on));
			}
		};
		for (const option of q.options) {
			const node = el("button", { class: "choice", type: "button", "aria-pressed": "false", "data-label": option.label }, el("span", {}, el("b", {}, option.label), option.description ? el("span", { class: "d" }, option.description) : null));
			node.addEventListener("click", () => {
				if (q.multiSelect) answer.selected = answer.selected.includes(option.label) ? answer.selected.filter((l) => l !== option.label) : [...answer.selected, option.label];
				else {
					answer.selected = [option.label];
					answer.text = "";
					input.value = "";
				}
				paint();
				sync();
			});
			choices.append(node);
		}
		input.addEventListener("input", () => {
			answer.text = input.value;
			if (!q.multiSelect && input.value.trim()) {
				answer.selected = [];
				paint();
			}
			sync();
		});
		const pane = el("div", { id: `qp${i}`, role: count > 1 ? "tabpanel" : undefined }, el("p", { class: "q" }, q.question), q.multiSelect ? el("p", { class: "note" }, "Pick any that apply") : null, choices, el("div", { class: "typed-answer" }, input));
		pane.hidden = i !== 0;
		panes.push(pane);
		if (count > 1) {
			const tab = el("button", { class: "qtab", role: "tab", type: "button", "aria-selected": String(i === 0), "aria-controls": `qp${i}` }, q.header ?? `Question ${i + 1}`, icon("check", 13, "tick"));
			tab.addEventListener("click", () => show(i));
			tabs.push(tab);
		}
	});
	next.addEventListener("click", () => {
		if (prompt?.kind !== "question") return;
		if (index < count - 1) {
			show(index + 1);
			return;
		}
		const sent = answers.map((a, i) => {
			const order = p.questions[i]?.options.map((o) => o.label) ?? a.selected;
			const selected = order.filter((label) => a.selected.includes(label));
			const text = a.text.trim();
			return text ? { selected, text } : { selected };
		});
		void answer({ requestId: prompt.requestId, answers: sent }, questionCard, () => arm(questionCard, sync));
	});
	skip.addEventListener("click", () => {
		if (prompt?.kind !== "question") return;
		void answer({ requestId: prompt.requestId, answers: null }, questionCard, () => arm(questionCard, sync));
	});
	questionCard.replaceChildren(
		el("div", { class: "cap" }, icon("ask", 15), count > 1 ? `nexo is asking · ${count} questions` : "nexo is asking"),
		...(count > 1 ? [el("div", { class: "qtabs", role: "tablist" }, ...tabs)] : []),
		...panes,
		el("div", { class: "actions" }, skip, next),
	);
	sync();
	arm(questionCard, sync);
}

/** The waiting approval or question takes the message box's place, as the TUI's box takes the editor's. */
function showPrompt(): void {
	if ((prompt?.requestId ?? null) !== shownPromptId) {
		shownPromptId = prompt?.requestId ?? null;
		if (prompt?.kind === "approval") buildApproval(prompt);
		else approvalCard.replaceChildren();
		if (prompt?.kind === "question") buildQuestion(prompt);
		else questionCard.replaceChildren();
	}
	approvalCard.hidden = prompt?.kind !== "approval";
	questionCard.hidden = prompt?.kind !== "question";
	paintWaiting();
	renderComposer();
}

async function sendMessage(): Promise<void> {
	const text = ta.value.trim();
	if (!text || send.disabled) return;
	sending = true;
	renderComposer();
	try {
		const result = await api<SendResponse>(`${base}/messages`, { method: "POST", body: { text } });
		ta.value = "";
		saveDraft();
		fit();
		queue = result.queue;
		renderQueue();
		if (result.result === "started" && !running) {
			running = true;
			turnStartedAt = Date.now();
			turnCost = 0;
		}
		scrollEnd();
	} catch (error) {
		showError(error);
	} finally {
		sending = false;
		renderComposer();
	}
}

$("inputbar").addEventListener("submit", (event) => {
	event.preventDefault();
	void sendMessage();
});
ta.addEventListener("keydown", (event) => {
	// A hardware keyboard sends with Enter; on a touch screen Enter is a new line and the button sends.
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
		event.preventDefault();
		void sendMessage();
	}
});
ta.addEventListener("input", () => {
	saveDraft();
	fit();
	renderComposer();
});

// Stop: the turn ends and queued messages come back into the box, so nothing starts on its own.
stop.addEventListener("click", () => {
	if (stopping) return;
	stopping = true;
	stop.disabled = true;
	$("status-text").textContent = "Stopping…";
	void api<StopResponse>(`${base}/stop`, { method: "POST" })
		.then((result) => {
			if (result.returned) applyReturned(result.returned);
		})
		.catch(showError)
		.finally(() => {
			stopping = false;
			stop.disabled = false;
			renderComposer();
		});
});

// ctrl+o in the TUI: one control opens or closes every thinking block and tool output.
expandButton.addEventListener("click", () => {
	expanded = !expanded;
	for (const details of document.querySelectorAll<HTMLDetailsElement>("details.fold")) details.open = expanded;
	expandButton.setAttribute("aria-pressed", String(expanded));
	expandButton.setAttribute("aria-label", expanded ? "Collapse thinking and tool output" : "Expand thinking and tool output");
	expandButton.replaceChildren(icon(expanded ? "collapse" : "expand", 22));
});

$("earlier").addEventListener("click", () => {
	const button = $<HTMLButtonElement>("earlier");
	if (firstTurn === null || button.disabled) return;
	button.disabled = true;
	button.textContent = "Loading…";
	void (async () => {
		try {
			const page = await api<TurnsPage>(`${base}/turns?before=${firstTurn}`);
			const fragment = document.createDocumentFragment();
			for (const item of page.items) apply(item, fragment, false);
			const height = document.documentElement.scrollHeight;
			items.prepend(fragment);
			window.scrollBy(0, document.documentElement.scrollHeight - height);
			firstTurn = page.firstTurn ?? firstTurn;
			earlierTurns = page.earlierTurns;
		} catch (error) {
			showError(error);
		} finally {
			button.disabled = false;
			renderEarlier();
		}
	})();
});

// ---- Connection: snapshot, then the event stream, with replay after a reconnect ----

function setConnection(state: typeof connection, replayed = 0): void {
	const was = connection;
	connection = state;
	$("conn").className = `conn ${state === "online" ? "online" : state === "offline" ? "offline" : "reconnecting"}`;
	$("conn-text").textContent = state === "online" ? "connected" : state;
	const banner = $("banner");
	clearTimeout(bannerTimer);
	if (state === "reconnecting" || state === "offline") {
		banner.hidden = false;
		banner.classList.toggle("bad", state === "offline");
		$("banner-text").textContent =
			state === "offline" ? "Can’t reach the Mac. A running turn keeps going there; tap Retry once the Mac is reachable." : "Reconnecting to the Mac. A running turn keeps going there.";
		$("retry").hidden = false;
	} else if (state === "online" && everConnected && (was === "reconnecting" || was === "offline")) {
		banner.hidden = false;
		banner.classList.remove("bad");
		$("banner-text").textContent = replayed > 0 ? `Connected again. Caught up on ${plural(replayed, "event", "events")} you missed.` : "Connected again.";
		$("retry").hidden = true;
		bannerTimer = window.setTimeout(() => {
			banner.hidden = true;
		}, 2500);
	} else banner.hidden = true;
	if (state === "online") everConnected = true;
	renderComposer();
}

function connect(): void {
	source?.close();
	const stream = new EventSource(`${base}/events${lastEventId ? `?after=${encodeURIComponent(lastEventId)}` : ""}`);
	source = stream;
	stream.onmessage = (message) => {
		if (source !== stream) return;
		if (message.lastEventId) lastEventId = message.lastEventId;
		let event: StreamEvent;
		try {
			event = JSON.parse(message.data as string) as StreamEvent;
		} catch {
			return;
		}
		if (event.type === "hello") {
			setConnection("online", event.replayed);
			return;
		}
		if (event.type === "reset") {
			// The session moved, closed in the terminal, or was reopened since the last event seen: reload it.
			stream.close();
			source = null;
			if (event.reason === "moved") showNotice("Moved to the Mac’s terminal. You can keep going here.");
			else if (event.reason === "closed") showNotice("The terminal closed this session. It’s open here now.");
			window.setTimeout(() => void load(), event.reason ? 600 : 0);
			return;
		}
		const stick = nearBottom();
		apply(event, items, true);
		renderComposer();
		if (stick) scrollEnd();
	};
	stream.onerror = () => {
		if (source !== stream) return;
		if (stream.readyState === EventSource.CLOSED) {
			// The server refused the stream (signed out, or the session is locked): the snapshot says which.
			source = null;
			setConnection("offline");
			scheduleLoad();
		} else setConnection("reconnecting");
	};
}

function scheduleLoad(): void {
	clearTimeout(reloadTimer);
	reloadTimer = window.setTimeout(() => void load(), backoffMs);
	backoffMs = Math.min(backoffMs * 2, 30_000);
}

function showLoadError(error: unknown): void {
	// The server's message says where the session is open (another app, an older nexo) and what to do.
	const locked = error instanceof ApiError && error.code === "CONFLICT";
	const text = errorText(error);
	items.replaceChildren(
		el("div", { class: "load-error" }, el("div", { class: "inline-error", role: "alert" }, icon("alert", 16), el("span", {}, text)), el("a", { class: "btn block", href: "/" }, "Back to sessions")),
	);
	$("composer").hidden = true;
	setTitle(locked ? "Session is locked" : "Session unavailable");
	connection = "offline";
	$("conn").className = "conn offline";
	$("conn-text").textContent = locked ? "locked" : "unavailable";
}

function draw(snap: SessionSnapshot): void {
	blocks.clear();
	tools.clear();
	subagents.clear();
	setTitle(snap.title);
	where = snap.where;
	$("where-strip").hidden = where !== "terminal";
	cwd = snap.cwd;
	sessionCost = snap.costUsd;
	renderWhere();
	firstTurn = snap.firstTurn;
	earlierTurns = snap.earlierTurns;
	renderEarlier();
	const fragment = document.createDocumentFragment();
	for (const item of snap.items) apply(item, fragment, false);
	items.replaceChildren(fragment);
	running = snap.running;
	turnStartedAt = snap.turnStartedAt ? Date.parse(snap.turnStartedAt) : null;
	turnCost = snap.turnCostUsd;
	queue = snap.queue;
	renderQueue();
	prompt = snap.prompt;
	shownPromptId = null;
	showPrompt();
	if (snap.returned) applyReturned(snap.returned);
	lastEventId = snap.lastEventId;
	$("composer").hidden = false;
	renderComposer();
	scrollEnd();
}

async function load(): Promise<void> {
	clearTimeout(reloadTimer);
	let snap: SessionSnapshot;
	try {
		[snap] = await Promise.all([api<SessionSnapshot>(base), loadFileRoots()]);
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) return;
		if (error instanceof ApiError && error.code === "OFFLINE") {
			setConnection("offline");
			scheduleLoad();
			return;
		}
		showLoadError(error);
		return;
	}
	backoffMs = 3000;
	draw(snap);
	connect();
}

$("retry").addEventListener("click", () => {
	backoffMs = 3000;
	if (source) connect();
	else void load();
});

// A phone that slept or switched apps often comes back with a dead stream: reconnect when the page is shown again.
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState !== "visible") return;
	if (!source || source.readyState === EventSource.CLOSED) void load();
});

window.setInterval(() => {
	tickStatus();
	for (const view of blocks.values()) if (view.kind === "thinking" && !view.done) thinkingLabel(view, null);
}, 1000);

ta.value = store("local")?.getItem(DRAFT_KEY) ?? "";
fit();
renderComposer();
void load();
