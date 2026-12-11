import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { EngineEvent } from "@nexo/core";
import type { RunStatus, TranscriptLine } from "@nexo/store";
import { NexoError, type Redactor, toErrorPayload } from "@nexo/telemetry";
import type { Prompter } from "@nexo/tools";
import type {
	CreateSessionResponse,
	PendingPrompt,
	QueuedItem,
	RemoteEvent,
	ReturnedDraft,
	SendResponse,
	SessionLive,
	SessionSnapshot,
	StopResponse,
	TurnStatus,
	TurnsPage,
} from "../public/lib/types.ts";
import { createRemotePrompter, type PromptDone, type RemotePrompter } from "./prompter.ts";
import { capOutput, fitOutputs, homeLabel, SNAPSHOT_TURNS, toolArgsText, toolSummary, type TurnRunInfo, turnsPage } from "./render.ts";

/** Events kept per open session for `Last-Event-ID` replay. */
export const EVENT_BUFFER_SIZE = 2000;
/** How long a session with no page, no running turn and no waiting request stays open in nexo remote. */
export const IDLE_CLOSE_MS = 120_000;
/** Thinking and answer text reaches the phone at most this often. */
export const BLOCK_THROTTLE_MS = 150;
/** Longest message the phone can send, in characters. */
export const MAX_MESSAGE_CHARS = 32_000;
/** Most messages that can wait behind a running turn. */
export const MAX_QUEUED = 20;

const SHUTDOWN_WAIT_MS = 10_000;
const SUBAGENT_LINE_CHARS = 200;

/** What a finished turn reports; `RunResult` of `@nexo/core` fits. */
export interface HubTurnResult {
	status: RunStatus;
	costUsd: number;
	error?: { code: string; message: string; hint?: string };
	model: { id: string } | null;
}

/** The slice of `Session` the hub drives; tests pass fakes. */
export interface HubSession {
	readonly id: string;
	readonly title: string;
	readonly cwd: string;
	readonly turns: number;
	readonly costUsd: number;
	turn(instruction: string, options: { signal?: AbortSignal; onEvent?: (event: EngineEvent) => void }): Promise<HubTurnResult>;
	steer(text: string): boolean;
	clearSteering(): void;
	transcript(): readonly TranscriptLine[];
	close(): void;
}

export interface HubOptions {
	/** Applied to every string before it leaves the hub (events, snapshots, log lines). */
	redact: Redactor;
	/** Reopens a session with this prompter; throws NOT_FOUND or CONFLICT as `resumeSession` does. */
	openSession(id: string, prompter: Prompter): HubSession;
	/** Starts a new session in `cwd` with this prompter. */
	createSession(cwd: string, prompter: Prompter): HubSession;
	/** Run index rows of a session's turns, for the footers of recorded turns. */
	turnRuns?: (sessionId: string) => TurnRunInfo[];
	/** One line per thing worth showing in the Mac's terminal; the text is already redacted. */
	log?: (line: string) => void;
	now?: () => number;
	idleCloseMs?: number;
	bufferSize?: number;
	blockThrottleMs?: number;
	/** Home directory written as `~` in directory labels. */
	home?: string;
}

export type HubListener = (id: string, event: RemoteEvent) => void;

/** A live subscription, or `reset` when the requested event id cannot be continued from (the page refetches the snapshot). */
export type SubscribeResult = { reset: true } | { reset: false; replay: { id: string; event: RemoteEvent }[]; lastEventId: string; unsubscribe(): void };

type ToolEvent = Extract<RemoteEvent, { type: "tool" }>;
type SubagentEvent = Extract<RemoteEvent, { type: "subagent" }>;
type Timer = ReturnType<typeof setTimeout>;

interface Buffered {
	seq: number;
	event: RemoteEvent;
}

interface LiveBlock {
	blockId: string;
	runId: string;
	kind: "thinking" | "text";
	/** Everything streamed so far, unredacted. */
	raw: string;
	startedAt: number;
	timer: Timer | null;
}

interface ActiveTurn {
	controller: AbortController;
	startedAt: number;
	turnIndex: number;
	costUsd: number;
	/** Stop was pressed on the phone. */
	stopRequested: boolean;
	block: LiveBlock | null;
	/** Tool calls that have started and not ended. */
	tools: Map<string, ToolEvent>;
	subagents: Map<string, SubagentEvent>;
	/** Resolves when the turn has ended and its end was announced; never rejects. */
	done: Promise<void>;
}

interface Queued {
	id: string;
	/** As typed; redacted only when shown. */
	text: string;
	steered: boolean;
}

interface HubContext {
	redact: Redactor;
	now: () => number;
	log: (line: string) => void;
	idleCloseMs: number;
	bufferSize: number;
	blockThrottleMs: number;
	turnRuns: (sessionId: string) => TurnRunInfo[];
	home: string;
	closing: () => boolean;
	onIdle: (entry: OpenSession) => void;
}

function conflict(message: string, hint?: string): NexoError {
	return new NexoError({ code: "CONFLICT", message, ...(hint ? { hint } : {}) });
}

function shortId(id: string): string {
	return id.slice(0, 10);
}

function firstLine(text: string): string {
	const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
	return line.length > SUBAGENT_LINE_CHARS ? `${line.slice(0, SUBAGENT_LINE_CHARS)}…` : line;
}

/** Where the text can be cut so that no word still being streamed is shown: just after its last whitespace. */
function lastBreak(text: string): number {
	const match = /\s\S*$/.exec(text);
	return match ? match.index + 1 : 0;
}

/** Events that replace their earlier version in the replay buffer, because each one carries the whole current state. */
function coalesceKey(event: RemoteEvent): string | null {
	if (event.type === "block") return `block:${event.blockId}`;
	if (event.type === "subagent") return `subagent:${event.runId}`;
	if (event.type === "cost") return "cost";
	return null;
}

/** The message text of a request body: a non-empty string of at most MAX_MESSAGE_CHARS characters, trimmed. */
export function messageText(value: unknown): string {
	if (typeof value !== "string" || !value.trim()) throw new NexoError({ code: "INVALID_REQUEST", message: "The message is empty" });
	const text = value.trim();
	if (text.length > MAX_MESSAGE_CHARS) throw new NexoError({ code: "INVALID_REQUEST", message: `The message is longer than ${MAX_MESSAGE_CHARS} characters` });
	return text;
}

/** One session open in nexo remote: its turn, its waiting request, the queue behind the turn and the event buffer. */
class OpenSession {
	readonly session: HubSession;
	closed = false;
	private readonly ctx: HubContext;
	private readonly prompter: RemotePrompter;
	/** Changes every time the session is opened, so an event id from an earlier opening is never continued from. */
	private readonly epoch = randomBytes(6).toString("hex");
	private seq = 0;
	/** Highest event number that fell out of the buffer. */
	private droppedThrough = 0;
	private buffer: Buffered[] = [];
	private readonly subscribers = new Set<HubListener>();
	private turn: ActiveTurn | null = null;
	/** Render items of the running turn, which the transcript does not hold yet. */
	private liveItems: RemoteEvent[] = [];
	/** Items of the last turn when it was not recorded (a refused turn), shown until the next one starts. */
	private tail: RemoteEvent[] = [];
	private queue: Queued[] = [];
	private returned: ReturnedDraft | null = null;
	private lastReturnedId = 0;
	private blockCount = 0;
	private idleTimer: Timer | null = null;

	constructor(ctx: HubContext, factory: (prompter: Prompter) => HubSession) {
		this.ctx = ctx;
		this.prompter = createRemotePrompter({
			redact: (text) => ctx.redact(text),
			onRequest: (prompt) => this.onPrompt(prompt),
			onDone: (done) => this.onPromptDone(done),
		});
		this.session = factory(this.prompter.prompter);
	}

	get id(): string {
		return this.session.id;
	}

	live(): SessionLive {
		return { running: this.turn !== null, waiting: this.prompter.pending()?.kind ?? null };
	}

	/** A page is about to use the session: restarts the idle countdown. */
	touch(): void {
		this.scheduleIdle();
	}

	snapshot(): SessionSnapshot {
		const page = this.turnsPage(undefined);
		const live = fitOutputs([...this.tail, ...this.liveItems]);
		const turn = this.turn;
		return this.ctx.redact({
			id: this.session.id,
			title: this.session.title,
			cwd: homeLabel(this.session.cwd, this.ctx.home),
			costUsd: this.session.costUsd,
			turns: this.session.turns,
			running: turn !== null,
			turnStartedAt: turn ? new Date(turn.startedAt).toISOString() : null,
			turnCostUsd: turn?.costUsd ?? 0,
			prompt: this.prompter.pending(),
			queue: this.publicQueue(),
			returned: this.returned,
			lastEventId: this.eventId(this.seq),
			items: [...page.items, ...live],
			firstTurn: page.firstTurn ?? turn?.turnIndex ?? null,
			earlierTurns: page.earlierTurns,
			hasEarlier: page.hasEarlier,
		});
	}

	turnsPage(beforeTurn: number | undefined): TurnsPage {
		const runs = new Map<number, TurnRunInfo>();
		for (const run of this.ctx.turnRuns(this.session.id)) runs.set(run.turnIndex, run);
		return turnsPage(this.session.transcript(), { redact: this.ctx.redact, limit: SNAPSHOT_TURNS, runs, ...(beforeTurn === undefined ? {} : { beforeTurn }) });
	}

	/** Starts a turn when idle; otherwise steers the running turn, or queues the message behind it when it cannot be steered. */
	send(text: string): SendResponse {
		if (this.ctx.closing() || this.closed) throw conflict("nexo remote is stopping");
		const turn = this.turn;
		if (!turn) {
			this.startTurn(text);
			return { result: "started", queue: this.publicQueue() };
		}
		if (turn.stopRequested) throw conflict("The turn is stopping", "Send the message again in a moment");
		if (this.queue.length >= MAX_QUEUED) throw new NexoError({ code: "INVALID_REQUEST", message: `At most ${MAX_QUEUED} messages can wait behind a turn` });
		// A skill command waits for its own turn, as in the TUI: steering would drop the skill pin.
		const steered = !text.startsWith("/") && this.session.steer(text);
		this.queue.push({ id: randomBytes(6).toString("hex"), text, steered });
		this.emitQueue();
		return { result: steered ? "steered" : "queued", queue: this.publicQueue() };
	}

	/** Aborts the running turn and hands the waiting messages back, so nothing starts on its own (as the TUI does). */
	stop(): StopResponse {
		const turn = this.turn;
		if (!turn) return { stopped: false, returned: null };
		if (!turn.stopRequested) {
			turn.stopRequested = true;
			this.session.clearSteering();
			if (this.queue.length > 0) this.handBack();
			turn.controller.abort();
			this.ctx.log(`session ${shortId(this.id)}: turn stopped from the phone`);
		}
		return { stopped: true, returned: this.returned };
	}

	answer(body: unknown): void {
		const { stop } = this.prompter.answer(body);
		if (stop) this.stop();
	}

	removeQueued(itemId: string): QueuedItem[] {
		const index = this.queue.findIndex((q) => q.id === itemId);
		if (index < 0) throw new NexoError({ code: "NOT_FOUND", message: "That message is no longer waiting", hint: "nexo already took it, or it was removed" });
		const removed = this.queue.splice(index, 1)[0];
		if (removed?.steered && this.turn) {
			// The engine's steering queue has no remove: clear it and steer the others again, in order.
			this.session.clearSteering();
			for (const q of this.queue) if (q.steered) q.steered = this.session.steer(q.text);
		}
		this.emitQueue();
		return this.publicQueue();
	}

	subscribe(after: string | null, listener: HubListener): SubscribeResult {
		let from = this.seq;
		if (after !== null) {
			const cut = after.lastIndexOf("-");
			const seq = cut < 0 ? Number.NaN : Number(after.slice(cut + 1));
			if (cut < 0 || after.slice(0, cut) !== this.epoch || !Number.isInteger(seq) || seq < 0 || seq > this.seq || seq < this.droppedThrough) return { reset: true };
			from = seq;
		}
		const replay = this.buffer.filter((b) => b.seq > from).map((b) => ({ id: this.eventId(b.seq), event: b.event }));
		this.subscribers.add(listener);
		this.cancelIdle();
		return {
			reset: false,
			replay,
			lastEventId: this.eventId(this.seq),
			unsubscribe: () => {
				if (this.subscribers.delete(listener)) this.scheduleIdle();
			},
		};
	}

	/** True when nothing needs the session: no page, no turn, no waiting request. */
	isIdle(): boolean {
		return this.subscribers.size === 0 && this.turn === null && this.prompter.pending() === null;
	}

	/** Closes the session (releasing its lock); false when it could not be closed. */
	closeNow(): boolean {
		if (this.closed) return true;
		this.cancelIdle();
		try {
			this.session.close();
		} catch (error) {
			this.ctx.log(`error: session ${shortId(this.id)} could not be closed: ${this.ctx.redact(toErrorPayload(error).message)}`);
			return false;
		}
		this.closed = true;
		this.subscribers.clear();
		return true;
	}

	/** Aborts the running turn, waits for it to be recorded, then closes the session. */
	async shutdown(waitMs: number): Promise<void> {
		this.cancelIdle();
		const turn = this.turn;
		if (turn) {
			this.session.clearSteering();
			turn.controller.abort();
			let timer: Timer | null = null;
			await Promise.race([
				turn.done,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, waitMs);
				}),
			]);
			if (timer !== null) clearTimeout(timer);
		}
		this.closeNow();
	}

	private eventId(seq: number): string {
		return `${this.epoch}-${seq}`;
	}

	private publicQueue(): QueuedItem[] {
		return this.ctx.redact(this.queue.map((q) => ({ id: q.id, text: q.text, steered: q.steered })));
	}

	private emitQueue(): void {
		this.emit({ type: "queue", items: this.queue.map((q) => ({ id: q.id, text: q.text, steered: q.steered })) });
	}

	/** Moves the waiting messages into a draft for the phone's message box. */
	private handBack(): ReturnedDraft {
		this.lastReturnedId = Math.max(this.lastReturnedId + 1, this.ctx.now());
		this.returned = this.ctx.redact({ id: this.lastReturnedId, texts: this.queue.map((q) => q.text) });
		this.queue = [];
		this.emitQueue();
		return this.returned;
	}

	/** Redacts an event, gives it the next id, keeps it for replay and for the snapshot, and sends it to every page. */
	private emit(raw: RemoteEvent): void {
		const event = this.ctx.redact(raw);
		this.seq += 1;
		const entry: Buffered = { seq: this.seq, event };
		const key = coalesceKey(event);
		const at = key === null ? -1 : this.buffer.findLastIndex((b) => coalesceKey(b.event) === key);
		if (at >= 0) this.buffer[at] = entry;
		else {
			this.buffer.push(entry);
			while (this.buffer.length > this.ctx.bufferSize) {
				const dropped = this.buffer.shift();
				if (dropped) this.droppedThrough = Math.max(this.droppedThrough, dropped.seq);
			}
		}
		this.remember(event);
		const id = this.eventId(this.seq);
		for (const listener of [...this.subscribers]) {
			try {
				listener(id, event);
			} catch {
				this.subscribers.delete(listener);
			}
		}
	}

	/** Keeps the running turn's items current for the snapshot. */
	private remember(event: RemoteEvent): void {
		const upsert = (match: (item: RemoteEvent) => boolean): void => {
			const at = this.liveItems.findIndex(match);
			if (at >= 0) this.liveItems[at] = event;
			else this.liveItems.push(event);
		};
		switch (event.type) {
			case "block":
				return upsert((item) => item.type === "block" && item.blockId === event.blockId);
			case "tool":
				return upsert((item) => item.type === "tool" && item.toolCallId === event.toolCallId);
			case "subagent":
				return upsert((item) => item.type === "subagent" && item.runId === event.runId);
			case "turn_start":
			case "steer_injected":
			case "note":
			case "prompt_done":
			case "turn_end":
				this.liveItems.push(event);
				return;
			default:
				return;
		}
	}

	private onPrompt(prompt: PendingPrompt): void {
		this.cancelIdle();
		this.emit({ type: "prompt", prompt });
		const what = prompt.kind === "approval" ? `approval needed: ${prompt.question}` : `nexo asks ${prompt.questions.length} ${prompt.questions.length === 1 ? "question" : "questions"}`;
		this.ctx.log(`session ${shortId(this.id)}: ${what}`);
	}

	private onPromptDone(done: PromptDone): void {
		this.emit({ type: "prompt_done", requestId: done.requestId, outcome: done.outcome, summary: done.summary });
		this.ctx.log(`session ${shortId(this.id)}: ${done.kind === "approval" ? "approval" : "question"}: ${done.summary}`);
		this.scheduleIdle();
	}

	private startTurn(text: string): void {
		this.cancelIdle();
		this.returned = null;
		this.tail = [];
		this.liveItems = [];
		const turnsBefore = this.session.turns;
		const turn: ActiveTurn = {
			controller: new AbortController(),
			startedAt: this.ctx.now(),
			turnIndex: turnsBefore + 1,
			costUsd: 0,
			stopRequested: false,
			block: null,
			tools: new Map(),
			subagents: new Map(),
			done: Promise.resolve(),
		};
		this.turn = turn;
		this.emit({ type: "turn_start", turnIndex: turn.turnIndex, text, at: new Date(turn.startedAt).toISOString() });
		let run: Promise<HubTurnResult>;
		try {
			run = this.session.turn(text, {
				signal: turn.controller.signal,
				onEvent: (event) => {
					if (this.turn !== turn) return;
					try {
						this.onEngineEvent(turn, event);
					} catch (error) {
						this.ctx.log(`error: session ${shortId(this.id)}: ${this.ctx.redact(toErrorPayload(error).message)}`);
					}
				},
			});
		} catch (error) {
			run = Promise.reject(error);
		}
		turn.done = run
			.then(
				(result) => result,
				(error: unknown): HubTurnResult => ({ status: "failed", costUsd: 0, error: toErrorPayload(error), model: null }),
			)
			.then((result) => {
				try {
					this.finishTurn(turn, result, turnsBefore);
				} catch (error) {
					if (this.turn === turn) this.turn = null;
					this.ctx.log(`error: session ${shortId(this.id)}: ${this.ctx.redact(toErrorPayload(error).message)}`);
				}
			});
	}

	private finishTurn(turn: ActiveTurn, result: HubTurnResult, turnsBefore: number): void {
		this.endBlock(turn);
		for (const tool of turn.tools.values()) this.emit({ ...tool, state: "error", output: "Stopped before it finished." });
		turn.tools.clear();
		for (const sub of turn.subagents.values()) if (sub.state === "running") this.emit({ ...sub, state: "error" });
		const status: TurnStatus = result.status === "running" ? "failed" : result.status;
		const recorded = this.session.turns > turnsBefore;
		if (status !== "succeeded" && this.queue.length > 0) this.handBack();
		this.turn = null;
		const durationMs = Math.max(0, this.ctx.now() - turn.startedAt);
		this.emit({ type: "session", title: this.session.title, costUsd: this.session.costUsd, turns: this.session.turns });
		this.emit({
			type: "turn_end",
			turnIndex: turn.turnIndex,
			status,
			costUsd: result.costUsd,
			durationMs,
			model: result.model?.id ?? null,
			error: result.error ? [result.error.message, result.error.hint].filter(Boolean).join(" ") : null,
			stoppedFromPhone: turn.stopRequested,
			returned: status === "succeeded" ? null : this.returned,
		});
		// A recorded turn is in the transcript from now on; a refused one stays visible until the next turn.
		this.tail = recorded ? [] : this.liveItems;
		this.liveItems = [];
		this.ctx.log(`session ${shortId(this.id)}: turn ${turn.turnIndex} ${status} ($${result.costUsd.toFixed(2)})`);
		const next = status === "succeeded" && !this.ctx.closing() && !this.closed ? this.queue.shift() : undefined;
		if (next) {
			// Messages steered too late for the turn that just ended run as turns of their own, one at a time.
			for (const q of this.queue) q.steered = false;
			this.emitQueue();
			this.startTurn(next.text);
		} else this.scheduleIdle();
	}

	private onEngineEvent(turn: ActiveTurn, event: EngineEvent): void {
		if (event.type === "llm_end") {
			turn.costUsd += event.costUsd;
			this.emit({ type: "cost", turnCostUsd: turn.costUsd });
			return;
		}
		if (event.depth > 0) return this.onSubagentEvent(turn, event);
		switch (event.type) {
			case "thinking_delta":
				return this.onDelta(turn, "thinking", event.runId, event.delta);
			case "text_delta":
				return this.onDelta(turn, "text", event.runId, event.delta);
			case "tool_start": {
				this.endBlock(turn);
				const tool: ToolEvent = {
					type: "tool",
					toolCallId: event.toolCallId,
					runId: event.runId,
					depth: 0,
					name: event.toolName,
					summary: toolSummary(event.toolName, event.args),
					args: toolArgsText(event.toolName, event.args),
					state: "running",
					durationMs: null,
					preview: "",
					output: "",
				};
				turn.tools.set(event.toolCallId, tool);
				this.emit(tool);
				return;
			}
			case "tool_end": {
				const started = turn.tools.get(event.toolCallId);
				turn.tools.delete(event.toolCallId);
				this.emit({
					type: "tool",
					toolCallId: event.toolCallId,
					runId: event.runId,
					depth: 0,
					name: event.toolName,
					summary: started?.summary ?? "",
					args: started?.args ?? "",
					state: event.isError ? "error" : "ok",
					durationMs: event.durationMs,
					preview: event.preview,
					output: capOutput(event.output),
				});
				return;
			}
			case "steer_injected": {
				// The engine injects steered messages in order, so the first steered one in the queue is the one it took.
				const at = this.queue.findIndex((q) => q.steered);
				if (at >= 0) {
					this.queue.splice(at, 1);
					this.emitQueue();
				}
				this.endBlock(turn);
				this.emit({ type: "steer_injected", text: event.text });
				return;
			}
			case "compaction_start":
				return this.emit({ type: "note", text: "Summarizing earlier turns to save context…" });
			case "compaction_end":
				return this.emit({ type: "note", text: event.ok ? "Earlier turns were summarized" : "Earlier turns could not be summarized; carrying on with the full history" });
			case "escalation":
				if (event.applied) this.emit({ type: "note", text: `Continuing on ${event.model} (${event.trigger}: ${event.reason})` });
				return;
			case "escalation_failed":
				return this.emit({ type: "note", text: `The stronger model failed (${event.error.message}); the previous answer is kept` });
			case "loop_guard":
				return this.emit({ type: "note", text: event.kind === "repeat" ? `Blocked ${event.toolName}: the same call ${event.count} times in a row` : `Tool-call limit of ${event.limit} reached` });
			case "loop_extended":
				return this.emit({ type: "note", text: `Tool-call limit raised to ${event.limit}` });
			case "context_trim":
				return this.emit({ type: "note", text: `Cleared ${event.cleared} old tool ${event.cleared === 1 ? "output" : "outputs"} to fit the context window` });
			case "run_end":
				return this.endBlock(turn);
			default:
				return;
		}
	}

	/** A subagent shows as one row: its task, whether it is still running and the tool it used last. */
	private onSubagentEvent(turn: ActiveTurn, event: EngineEvent): void {
		if (event.type === "run_start") {
			const sub: SubagentEvent = { type: "subagent", runId: event.runId, taskId: event.taskId ?? event.runId.slice(-6), instruction: firstLine(event.instruction), state: "running", latest: "" };
			turn.subagents.set(event.runId, sub);
			this.emit(sub);
			return;
		}
		const sub = turn.subagents.get(event.runId);
		if (!sub) return;
		if (event.type === "tool_start") {
			sub.latest = firstLine(`${event.toolName} ${toolSummary(event.toolName, event.args)}`);
			this.emit({ ...sub });
		} else if (event.type === "run_end") {
			sub.state = event.status === "succeeded" ? "ok" : "error";
			this.emit({ ...sub });
		}
	}

	private onDelta(turn: ActiveTurn, kind: "thinking" | "text", runId: string, delta: string): void {
		if (turn.block && turn.block.kind !== kind) this.endBlock(turn);
		if (!turn.block) {
			this.blockCount += 1;
			turn.block = { blockId: `${this.epoch}-b${this.blockCount}`, runId, kind, raw: "", startedAt: this.ctx.now(), timer: null };
		}
		const block = turn.block;
		block.raw += delta;
		if (block.timer === null) {
			block.timer = setTimeout(() => {
				block.timer = null;
				this.emitBlock(block, false);
			}, this.ctx.blockThrottleMs);
		}
	}

	/**
	 * Sends the whole block text, redacted as one string, so a secret split across deltas is still caught. An unfinished
	 * block is cut after its last whitespace: a word still arriving (possibly half a key) is held back until it is whole.
	 */
	private emitBlock(block: LiveBlock, done: boolean): void {
		const text = done ? block.raw : block.raw.slice(0, lastBreak(block.raw));
		if (!text.trim()) return;
		this.emit({ type: "block", blockId: block.blockId, runId: block.runId, depth: 0, kind: block.kind, text, done, durationMs: done ? Math.max(0, this.ctx.now() - block.startedAt) : null });
	}

	private endBlock(turn: ActiveTurn): void {
		const block = turn.block;
		if (!block) return;
		turn.block = null;
		if (block.timer !== null) clearTimeout(block.timer);
		block.timer = null;
		this.emitBlock(block, true);
	}

	private cancelIdle(): void {
		if (this.idleTimer !== null) clearTimeout(this.idleTimer);
		this.idleTimer = null;
	}

	private scheduleIdle(): void {
		this.cancelIdle();
		if (this.closed || !this.isIdle()) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			this.ctx.onIdle(this);
		}, this.ctx.idleCloseMs);
		this.idleTimer.unref?.();
	}
}

/**
 * The sessions nexo remote has open. Each is resumed on first use (taking its lock, so the terminal cannot open it at
 * the same time) and closed again after two minutes with no page, no running turn and no waiting request.
 */
export class RemoteHub {
	private readonly options: HubOptions;
	private readonly ctx: HubContext;
	private readonly sessions = new Map<string, OpenSession>();
	private closing = false;

	constructor(options: HubOptions) {
		this.options = options;
		this.ctx = {
			redact: options.redact,
			now: options.now ?? Date.now,
			log: options.log ?? (() => {}),
			idleCloseMs: options.idleCloseMs ?? IDLE_CLOSE_MS,
			bufferSize: options.bufferSize ?? EVENT_BUFFER_SIZE,
			blockThrottleMs: options.blockThrottleMs ?? BLOCK_THROTTLE_MS,
			turnRuns: options.turnRuns ?? (() => []),
			home: options.home ?? homedir(),
			closing: () => this.closing,
			onIdle: (entry) => this.closeIdle(entry),
		};
	}

	/** True while nexo remote holds the session open. */
	isOpen(id: string): boolean {
		return this.sessions.has(id);
	}

	/** Ids of the sessions nexo remote has open, so the session list can show them even when they are not among the latest. */
	openIds(): string[] {
		return [...this.sessions.keys()];
	}

	/** What an open session is doing; null when nexo remote does not have it open. */
	live(id: string): SessionLive | null {
		return this.sessions.get(id)?.live() ?? null;
	}

	/** Starts a session in `cwd` and its first turn. The caller checks `cwd` against the known projects. */
	create(cwd: string, text: unknown): CreateSessionResponse {
		const first = messageText(text);
		if (this.closing) throw conflict("nexo remote is stopping");
		const entry = new OpenSession(this.ctx, (prompter) => this.options.createSession(cwd, prompter));
		this.sessions.set(entry.id, entry);
		this.ctx.log(`session ${shortId(entry.id)} started from the phone in ${this.ctx.redact(homeLabel(cwd, this.ctx.home))}`);
		entry.send(first);
		return { id: entry.id };
	}

	/** Opens the session if needed and returns what the chat page draws. Throws NOT_FOUND, or CONFLICT when the terminal holds it. */
	snapshot(id: string): SessionSnapshot {
		const entry = this.open(id);
		entry.touch();
		return entry.snapshot();
	}

	/** A page of turns older than `beforeTurn`. */
	turns(id: string, beforeTurn: number): TurnsPage {
		const entry = this.open(id);
		entry.touch();
		return entry.turnsPage(beforeTurn);
	}

	send(id: string, text: unknown): SendResponse {
		const message = messageText(text);
		return this.open(id).send(message);
	}

	stop(id: string): StopResponse {
		return this.sessions.get(id)?.stop() ?? { stopped: false, returned: null };
	}

	/** Answers the session's waiting approval or question with the body of `POST …/answer`. */
	answer(id: string, body: unknown): void {
		const entry = this.sessions.get(id);
		if (!entry) throw conflict("That request is no longer waiting for an answer", "It was answered already or its turn stopped");
		entry.answer(body);
	}

	removeQueued(id: string, itemId: string): QueuedItem[] {
		const entry = this.sessions.get(id);
		if (!entry) throw new NexoError({ code: "NOT_FOUND", message: "That message is no longer waiting" });
		return entry.removeQueued(itemId);
	}

	/** Follows a session's events from `after` (an event id from the snapshot or a `Last-Event-ID`); null follows from now. */
	subscribe(id: string, after: string | null, listener: HubListener): SubscribeResult {
		return this.open(id).subscribe(after, listener);
	}

	/** Aborts every running turn (each partial turn is recorded) and closes every session. New work is refused from now on. */
	async close(): Promise<void> {
		this.closing = true;
		const entries = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.all(entries.map((entry) => entry.shutdown(SHUTDOWN_WAIT_MS)));
	}

	private open(id: string): OpenSession {
		const existing = this.sessions.get(id);
		if (existing) return existing;
		if (this.closing) throw conflict("nexo remote is stopping");
		const entry = new OpenSession(this.ctx, (prompter) => this.options.openSession(id, prompter));
		this.sessions.set(id, entry);
		this.ctx.log(`session ${shortId(id)} opened from the phone`);
		return entry;
	}

	private closeIdle(entry: OpenSession): void {
		if (this.sessions.get(entry.id) !== entry || !entry.isIdle()) return;
		if (!entry.closeNow()) return;
		this.sessions.delete(entry.id);
		this.ctx.log(`session ${shortId(entry.id)} closed after ${Math.round(this.ctx.idleCloseMs / 1000)} s without the phone`);
	}
}
