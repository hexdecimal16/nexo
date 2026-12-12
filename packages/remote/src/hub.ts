import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { type EngineEvent, titleFrom } from "@nexo/core";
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
	TurnSource,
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
/** How long a page waits, after a session moved to a terminal, for the chat to share it before reloading it anyway. */
export const MOVE_SETTLE_MS = 3000;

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
	/** The transcript file of a session another program owns, read without opening the session; for shared sessions. */
	readTranscript?: (sessionId: string) => readonly TranscriptLine[];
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

/** Why a page's event stream ends early: the session moved to a terminal chat, or the chat that shared it closed it. */
export type ResetReason = "moved" | "closed";
export type HubResetListener = (reason: ResetReason) => void;

/** What the phone can do to a session a terminal chat owns: the hub passes each action to the chat. */
export interface SharedLink {
	send(text: string): Promise<SendResponse["result"]>;
	stop(): Promise<{ stopped: boolean; returned: string[] }>;
	answer(body: unknown): Promise<void>;
	removeQueued(itemId: string): Promise<void>;
}

/** A turn already running when a chat starts sharing its session, replayed so the phone sees it from its start. */
export interface SharedTurn {
	text: string;
	at: string;
	source: TurnSource;
	events: EngineEvent[];
}

/** How the bridge feeds a shared session's entry with what happens in the chat. */
export interface SharedFeed {
	sharedTurnStart(text: string, at: string, source: TurnSource): void;
	sharedEvent(event: EngineEvent): void;
	sharedTurnEnd(result: HubTurnResult, state: Pick<SharedState, "title" | "turns" | "costUsd">, returned: readonly string[]): void;
	sharedUpdate(state: Pick<SharedState, "title" | "turns" | "costUsd">): void;
	sharedPromptShown(prompt: PendingPrompt): void;
	sharedPromptDone(done: PromptDone): void;
	sharedQueue(items: readonly QueuedItem[]): void;
}

/** What a chat reports about the session it shares: counts, its message queue, a waiting request and the running turn. */
export interface SharedState {
	title: string;
	cwd: string;
	turns: number;
	costUsd: number;
	queue: QueuedItem[];
	prompt: PendingPrompt | null;
	turn: SharedTurn | null;
}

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
	source: TurnSource;
}

/**
 * The read side of a session a terminal chat owns: its counts come from the chat, its recorded turns from the
 * transcript file. Turns run in the chat, so this view never runs one.
 */
class SharedSessionView implements HubSession {
	readonly id: string;
	readonly cwd: string;
	title: string;
	turns: number;
	costUsd: number;
	private readonly read: () => readonly TranscriptLine[];

	constructor(id: string, state: SharedState, read: () => readonly TranscriptLine[]) {
		this.id = id;
		this.cwd = state.cwd;
		this.title = state.title;
		this.turns = state.turns;
		this.costUsd = state.costUsd;
		this.read = read;
	}

	turn(): Promise<HubTurnResult> {
		return Promise.reject(conflict("The terminal chat runs this session's turns"));
	}

	steer(): boolean {
		return false;
	}

	clearSteering(): void {}

	transcript(): readonly TranscriptLine[] {
		return this.read();
	}

	close(): void {}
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
	/** What nexo remote saw of each turn of a session, kept while it runs (see TurnMeta). */
	turnMeta: (sessionId: string) => Map<number, TurnMeta>;
}

/**
 * What nexo remote saw of a turn while it ran, which the transcript does not record: who sent it, who sent each message
 * steered into it, and whether the phone stopped it. Recorded turns get these labels back when they are drawn again.
 */
interface TurnMeta {
	source: TurnSource;
	steers: (TurnSource | undefined)[];
	stoppedFromPhone: boolean;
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

/** Resolves false when `done` settles, true when `signal` aborts first. */
function waitOrAbort(done: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
	if (!signal) return done.then(() => false);
	if (signal.aborted) return Promise.resolve(true);
	return new Promise((resolve) => {
		const onAbort = (): void => resolve(true);
		signal.addEventListener("abort", onAbort, { once: true });
		void done.then(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(false);
		});
	});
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
	/** Set when a terminal chat owns the session and shares it: the phone's actions go to the chat. */
	readonly shared: SharedLink | null;
	private sharedPrompt: PendingPrompt | null = null;
	/** Set while the session is handed to a terminal chat: no new turn starts, and it closes once its turn ends. */
	moving = false;
	/** Terminal chats waiting for the session to be handed over. */
	takers = 0;
	private readonly resets = new Map<HubListener, HubResetListener>();
	private noTurnWaiters: (() => void)[] = [];
	/** The first turn's message, which titles the session until it has a title of its own. */
	private firstText = "";

	constructor(ctx: HubContext, factory: (prompter: Prompter) => HubSession, shared: SharedLink | null = null) {
		this.ctx = ctx;
		this.shared = shared;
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
		return { running: this.turn !== null, waiting: this.pendingPrompt()?.kind ?? null };
	}

	/** The session's title, or its first message while the first turn runs. */
	title(): string {
		return this.session.title || (this.firstText ? titleFrom(this.firstText) : "");
	}

	private pendingPrompt(): PendingPrompt | null {
		return this.shared ? this.sharedPrompt : this.prompter.pending();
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
			title: this.title(),
			where: this.shared ? "terminal" : "phone",
			cwd: homeLabel(this.session.cwd, this.ctx.home),
			costUsd: this.session.costUsd,
			turns: this.session.turns,
			running: turn !== null,
			turnStartedAt: turn ? new Date(turn.startedAt).toISOString() : null,
			turnCostUsd: turn?.costUsd ?? 0,
			prompt: this.pendingPrompt(),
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
		return this.labelled(turnsPage(this.session.transcript(), { redact: this.ctx.redact, limit: SNAPSHOT_TURNS, runs, ...(beforeTurn === undefined ? {} : { beforeTurn }) }));
	}

	/** Recorded turns with the labels nexo remote saw while they ran: where each message came from, and a Stop on the phone. */
	private labelled(page: TurnsPage): TurnsPage {
		const meta = this.ctx.turnMeta(this.session.id);
		if (meta.size === 0) return page;
		let current: TurnMeta | undefined;
		let steer = 0;
		const items = page.items.map((item): RemoteEvent => {
			if (item.type === "turn_start") {
				current = meta.get(item.turnIndex);
				steer = 0;
				return current ? { ...item, source: current.source } : item;
			}
			if (item.type === "steer_injected" && current) {
				const source = current.steers[steer];
				steer += 1;
				return source ? { ...item, source } : item;
			}
			if (item.type === "turn_end" && meta.get(item.turnIndex)?.stoppedFromPhone) return { ...item, stoppedFromPhone: true };
			return item;
		});
		return { ...page, items };
	}

	/** Starts a turn when idle; otherwise steers the running turn, or queues the message behind it when it cannot be steered. */
	send(text: string): SendResponse | Promise<SendResponse> {
		if (this.ctx.closing() || this.closed) throw conflict("nexo remote is stopping");
		if (this.moving) throw conflict("This session is moving to the Mac's terminal", "Send it again in a moment, here or in the terminal");
		if (this.shared) return this.sendShared(text);
		const turn = this.turn;
		if (!turn) {
			this.startTurn(text);
			return { result: "started", queue: this.publicQueue() };
		}
		if (turn.stopRequested) throw conflict("The turn is stopping", "Send the message again in a moment");
		if (this.queue.length >= MAX_QUEUED) throw new NexoError({ code: "INVALID_REQUEST", message: `At most ${MAX_QUEUED} messages can wait behind a turn` });
		// A skill command waits for its own turn, as in the TUI: steering would drop the skill pin.
		const steered = !text.startsWith("/") && this.session.steer(text);
		this.queue.push({ id: randomBytes(6).toString("hex"), text, steered, source: "phone" });
		this.emitQueue();
		return { result: steered ? "steered" : "queued", queue: this.publicQueue() };
	}

	/** Aborts the running turn and hands the waiting messages back, so nothing starts on its own (as the TUI does). */
	stop(): StopResponse | Promise<StopResponse> {
		if (this.shared) return this.stopShared();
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

	answer(body: unknown): void | Promise<void> {
		if (this.shared) return this.shared.answer(body);
		const { stop } = this.prompter.answer(body);
		if (stop) void this.stop();
	}

	removeQueued(itemId: string): QueuedItem[] | Promise<QueuedItem[]> {
		if (this.shared) return this.removeShared(itemId);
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

	private async sendShared(text: string): Promise<SendResponse> {
		const result = await (this.shared as SharedLink).send(text);
		return { result, queue: this.publicQueue() };
	}

	private async stopShared(): Promise<StopResponse> {
		if (this.turn) this.turn.stopRequested = true;
		const { stopped, returned } = await (this.shared as SharedLink).stop();
		if (returned.length > 0) this.setReturned(returned);
		return { stopped, returned: this.returned };
	}

	private async removeShared(itemId: string): Promise<QueuedItem[]> {
		await (this.shared as SharedLink).removeQueued(itemId);
		return this.publicQueue();
	}

	private setReturned(texts: readonly string[]): void {
		this.lastReturnedId = Math.max(this.lastReturnedId + 1, this.ctx.now());
		this.returned = this.ctx.redact({ id: this.lastReturnedId, texts: [...texts] });
	}

	/** A turn the sharing chat started, typed there or sent from the phone. A turn whose end never arrived ends first. */
	sharedTurnStart(text: string, at: string, source: TurnSource): void {
		const open = this.turn;
		if (open) this.finishTurn(open, { status: "aborted", costUsd: open.costUsd, model: null }, open.turnIndex - 1);
		this.beginTurn(text, Date.parse(at) || this.ctx.now(), source);
	}

	/** An engine event of the shared session's running turn. */
	sharedEvent(event: EngineEvent): void {
		const turn = this.turn;
		if (!turn) return;
		try {
			this.onEngineEvent(turn, event);
		} catch (error) {
			this.ctx.log(`error: session ${shortId(this.id)}: ${this.ctx.redact(toErrorPayload(error).message)}`);
		}
	}

	/** The shared session's turn ended in the chat; `returned` are queued messages Stop on the phone took back. */
	sharedTurnEnd(result: HubTurnResult, state: Pick<SharedState, "title" | "turns" | "costUsd">, returned: readonly string[]): void {
		this.sharedUpdate(state);
		const turn = this.turn;
		if (!turn) return;
		if (returned.length > 0 && !this.returned) this.setReturned(returned);
		this.finishTurn(turn, result, turn.turnIndex - 1);
	}

	/** New counts from the chat: title, turns and cost. */
	sharedUpdate(state: Pick<SharedState, "title" | "turns" | "costUsd">): void {
		if (!(this.session instanceof SharedSessionView)) return;
		const changed = this.session.title !== state.title || this.session.costUsd !== state.costUsd || this.session.turns !== state.turns;
		this.session.title = state.title;
		this.session.turns = state.turns;
		this.session.costUsd = state.costUsd;
		if (changed && !this.turn) this.emit({ type: "session", title: this.title(), costUsd: state.costUsd, turns: state.turns });
	}

	/** The chat's approval or question now waiting, answered from either screen. */
	sharedPromptShown(prompt: PendingPrompt): void {
		this.sharedPrompt = prompt;
		this.onPrompt(prompt);
	}

	sharedPromptDone(done: PromptDone): void {
		if (this.sharedPrompt?.requestId === done.requestId) this.sharedPrompt = null;
		this.onPromptDone(done);
	}

	/** The chat's message queue, which the phone shows and can remove items from. */
	sharedQueue(items: readonly QueuedItem[]): void {
		this.queue = items.map((q) => ({ id: q.id, text: q.text, steered: q.steered, source: q.source ?? "terminal" }));
		this.emitQueue();
	}

	/** Ends every page's stream; each page reloads and finds the session wherever it is now. */
	resetPages(reason: ResetReason): void {
		const resets = [...this.resets.values()];
		this.resets.clear();
		this.subscribers.clear();
		for (const reset of resets) {
			try {
				reset(reason);
			} catch {
				// a page that went away
			}
		}
	}

	/** Resolves once no turn runs; a waiting request belongs to its turn, so it is gone too. */
	untilNoTurn(): Promise<void> {
		if (!this.turn) return Promise.resolve();
		return new Promise((resolve) => this.noTurnWaiters.push(resolve));
	}

	subscribe(after: string | null, listener: HubListener, onReset?: HubResetListener): SubscribeResult {
		let from = this.seq;
		if (after !== null) {
			const cut = after.lastIndexOf("-");
			const seq = cut < 0 ? Number.NaN : Number(after.slice(cut + 1));
			if (cut < 0 || after.slice(0, cut) !== this.epoch || !Number.isInteger(seq) || seq < 0 || seq > this.seq || seq < this.droppedThrough) return { reset: true };
			from = seq;
		}
		const replay = this.buffer.filter((b) => b.seq > from).map((b) => ({ id: this.eventId(b.seq), event: b.event }));
		this.subscribers.add(listener);
		if (onReset) this.resets.set(listener, onReset);
		this.cancelIdle();
		return {
			reset: false,
			replay,
			lastEventId: this.eventId(this.seq),
			unsubscribe: () => {
				this.resets.delete(listener);
				if (this.subscribers.delete(listener)) this.scheduleIdle();
			},
		};
	}

	/** True when nothing needs the session: no page, no turn, no waiting request. */
	isIdle(): boolean {
		// A shared session closes when its chat says so, never on a timer here.
		return this.shared === null && this.subscribers.size === 0 && this.turn === null && this.prompter.pending() === null;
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
		// The chat owns a shared session's turn; nexo remote only stops showing it.
		if (this.shared) {
			this.closed = true;
			this.subscribers.clear();
			return;
		}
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
		return this.ctx.redact(this.queue.map((q) => ({ id: q.id, text: q.text, steered: q.steered, source: q.source })));
	}

	private emitQueue(): void {
		this.emit({ type: "queue", items: this.queue.map((q) => ({ id: q.id, text: q.text, steered: q.steered, source: q.source })) });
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

	/** Marks a turn as running and announces it. A local turn then runs here; a shared one is fed by the chat that runs it. */
	private beginTurn(text: string, startedAt: number, source: TurnSource): ActiveTurn {
		this.cancelIdle();
		this.returned = null;
		this.tail = [];
		this.liveItems = [];
		if (!this.firstText && this.session.turns === 0) this.firstText = text;
		const turn: ActiveTurn = {
			controller: new AbortController(),
			startedAt,
			turnIndex: this.session.turns + 1,
			costUsd: 0,
			stopRequested: false,
			block: null,
			tools: new Map(),
			subagents: new Map(),
			done: Promise.resolve(),
		};
		this.turn = turn;
		this.ctx.turnMeta(this.session.id).set(turn.turnIndex, { source, steers: [], stoppedFromPhone: false });
		this.emit({ type: "turn_start", turnIndex: turn.turnIndex, text, at: new Date(startedAt).toISOString(), source });
		return turn;
	}

	private startTurn(text: string): void {
		const turnsBefore = this.session.turns;
		const turn = this.beginTurn(text, this.ctx.now(), "phone");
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
		const meta = this.ctx.turnMeta(this.session.id).get(turn.turnIndex);
		if (meta) meta.stoppedFromPhone = turn.stopRequested;
		for (const tool of turn.tools.values()) this.emit({ ...tool, state: "error", output: "Stopped before it finished." });
		turn.tools.clear();
		for (const sub of turn.subagents.values()) if (sub.state === "running") this.emit({ ...sub, state: "error" });
		const status: TurnStatus = result.status === "running" ? "failed" : result.status;
		const recorded = this.session.turns > turnsBefore;
		// The chat that shares a session drains and hands back its own queue; a session moving to a terminal keeps none.
		if (!this.shared && (status !== "succeeded" || this.moving) && this.queue.length > 0) this.handBack();
		this.turn = null;
		const durationMs = Math.max(0, this.ctx.now() - turn.startedAt);
		this.emit({ type: "session", title: this.title(), costUsd: this.session.costUsd, turns: this.session.turns });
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
		const next = !this.shared && !this.moving && status === "succeeded" && !this.ctx.closing() && !this.closed ? this.queue.shift() : undefined;
		if (next) {
			// Messages steered too late for the turn that just ended run as turns of their own, one at a time.
			for (const q of this.queue) q.steered = false;
			this.emitQueue();
			this.startTurn(next.text);
		} else {
			for (const resolve of this.noTurnWaiters.splice(0)) resolve();
			this.scheduleIdle();
		}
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
				const taken = at >= 0 ? this.queue.splice(at, 1)[0] : undefined;
				if (taken) this.emitQueue();
				this.ctx.turnMeta(this.session.id).get(turn.turnIndex)?.steers.push(taken?.source);
				this.endBlock(turn);
				this.emit({ type: "steer_injected", text: event.text, ...(taken ? { source: taken.source } : {}) });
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
	/** Sessions that just moved to a terminal, with when, until the chat shares them. */
	private readonly moved = new Map<string, number>();
	private readonly meta = new Map<string, Map<number, TurnMeta>>();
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
			// Kept per session for as long as nexo remote runs, so the labels survive a move between phone and terminal.
			turnMeta: (sessionId) => {
				let meta = this.meta.get(sessionId);
				if (!meta) {
					meta = new Map();
					this.meta.set(sessionId, meta);
				}
				return meta;
			},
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

	send(id: string, text: unknown): SendResponse | Promise<SendResponse> {
		const message = messageText(text);
		return this.open(id).send(message);
	}

	stop(id: string): StopResponse | Promise<StopResponse> {
		return this.sessions.get(id)?.stop() ?? { stopped: false, returned: null };
	}

	/** Answers the session's waiting approval or question with the body of `POST …/answer`. */
	answer(id: string, body: unknown): void | Promise<void> {
		const entry = this.sessions.get(id);
		if (!entry) throw conflict("That request is no longer waiting for an answer", "It was answered already or its turn stopped");
		return entry.answer(body);
	}

	removeQueued(id: string, itemId: string): QueuedItem[] | Promise<QueuedItem[]> {
		const entry = this.sessions.get(id);
		if (!entry) throw new NexoError({ code: "NOT_FOUND", message: "That message is no longer waiting" });
		return entry.removeQueued(itemId);
	}

	/** Follows a session's events from `after` (an event id from the snapshot or a `Last-Event-ID`); null follows from now. */
	subscribe(id: string, after: string | null, listener: HubListener, onReset?: HubResetListener): SubscribeResult {
		return this.open(id).subscribe(after, listener, onReset);
	}

	/** True while a terminal chat shares the session with nexo remote. */
	isShared(id: string): boolean {
		return (this.sessions.get(id)?.shared ?? null) !== null;
	}

	/** The title shown for an open session (its first message while the first turn runs); null when it is not open here. */
	title(id: string): string | null {
		return this.sessions.get(id)?.title() ?? null;
	}

	/**
	 * A terminal chat shares this session: phone pages see it live, and their messages, Stop and answers go to the chat.
	 * A copy nexo remote still had open is closed first, and its pages reload onto the shared one.
	 */
	attachShared(id: string, link: SharedLink, state: SharedState): void {
		const previous = this.sessions.get(id);
		if (previous) {
			this.sessions.delete(id);
			if (!previous.shared) previous.closeNow();
			previous.resetPages("moved");
		}
		const view = new SharedSessionView(id, state, () => this.options.readTranscript?.(id) ?? []);
		const entry = new OpenSession(this.ctx, () => view, link);
		this.sessions.set(id, entry);
		this.moved.delete(id);
		entry.sharedQueue(state.queue);
		if (state.turn) {
			entry.sharedTurnStart(state.turn.text, state.turn.at, state.turn.source);
			for (const event of state.turn.events) entry.sharedEvent(event);
		}
		if (state.prompt) entry.sharedPromptShown(state.prompt);
		this.ctx.log(`session ${shortId(id)} is shared from a terminal`);
	}

	/** The chat stopped sharing the session (it closed it or quit): its pages reload, and the phone can open it itself. */
	detachShared(id: string, link: SharedLink): void {
		const entry = this.sessions.get(id);
		if (!entry || entry.shared !== link) return;
		this.sessions.delete(id);
		entry.closeNow();
		entry.resetPages("closed");
		this.ctx.log(`session ${shortId(id)} was closed in the terminal`);
	}

	/** The entry a chat feeds over the bridge, only while that chat's link shares it. */
	sharedEntry(id: string, link: SharedLink): SharedFeed | undefined {
		const entry = this.sessions.get(id);
		return entry && entry.shared === link ? entry : undefined;
	}

	/**
	 * Hands a session nexo remote has open to a terminal chat that wants it. No new turn starts; a running one finishes
	 * (`onWaiting` hears about it first); then the session closes here and its pages reload. False when it is not open
	 * here, or when `signal` aborts first (the chat quit or gave up): the session then stays on the phone, usable again.
	 */
	async release(id: string, onWaiting?: () => void, signal?: AbortSignal): Promise<boolean> {
		const entry = this.sessions.get(id);
		if (!entry || entry.shared || signal?.aborted) return false;
		entry.moving = true;
		entry.takers += 1;
		let cancelled = false;
		if (entry.live().running) {
			onWaiting?.();
			cancelled = await waitOrAbort(entry.untilNoTurn(), signal);
		}
		entry.takers -= 1;
		if (cancelled) {
			// No other terminal is waiting for it, so the phone can start turns in it again.
			if (entry.takers === 0 && this.sessions.get(id) === entry) {
				entry.moving = false;
				this.ctx.log(`session ${shortId(id)} stays on the phone: the terminal stopped waiting for it`);
			}
			return false;
		}
		if (this.sessions.get(id) !== entry) return true;
		if (!entry.closeNow()) {
			entry.moving = false;
			throw conflict("The session could not be closed for the phone", "Try again in a moment");
		}
		this.sessions.delete(id);
		this.moved.set(id, this.ctx.now());
		entry.resetPages("moved");
		this.ctx.log(`session ${shortId(id)} moved to a terminal`);
		return true;
	}

	/** After a session moved to a terminal, waits until the chat shares it (at most `waitMs`), so a page never reopens it here first. */
	async settled(id: string, waitMs: number = MOVE_SETTLE_MS): Promise<void> {
		const at = this.moved.get(id);
		if (at === undefined) return;
		while (this.moved.has(id) && !this.isShared(id) && Date.now() - at < waitMs) await new Promise((resolve) => setTimeout(resolve, 100));
		this.moved.delete(id);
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
