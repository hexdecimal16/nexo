import { existsSync } from "node:fs";
import { connect } from "node:net";
import type { EngineEvent, RunResult, Session } from "@nexo/core";
import { NexoError } from "@nexo/telemetry";
import type { ApprovalAnswer, ApprovalRequest, Prompter, QuestionAnswer, QuestionRequest } from "@nexo/tools";
import type { PendingPrompt, PromptOutcome, QueuedItem, TurnSource } from "../public/lib/types.ts";
import { BRIDGE_OUTPUT_BYTES, BridgeLink, type BridgeMessage } from "./bridge.ts";
import type { HubTurnResult, SharedTurn } from "./hub.ts";
import { createRemotePrompter, type RemotePrompter } from "./prompter.ts";

/** How often a chat looks for nexo remote while it is not connected. */
export const SHARE_RETRY_MS = 3000;
/** Events of a running turn kept for a nexo remote that connects mid-turn; tool events are always kept. */
const REPLAY_EVENTS = 5000;
const ARG_STRING_CHARS = 2000;
const ARGS_JSON_CHARS = 64 * 1024;
const INSTRUCTION_CHARS = 2000;

const APPROVAL_LABEL: Record<ApprovalAnswer, string> = { once: "Allowed once", always: "Always allowed", deny: "Denied" };

/** A message waiting behind the chat's running turn. */
export interface ChatQueuedItem {
	id: string;
	text: string;
	steered: boolean;
	source: TurnSource;
}

/** What the chat does when the phone acts on its session. */
export interface ChatShareHandlers {
	/** A message from the phone, handled as if typed: it starts a turn, steers the running one, or waits behind it. */
	submit(text: string): "started" | "steered" | "queued";
	/** Stop on the phone: aborts the turn and hands back the waiting messages, which go to the phone. */
	stop(): { stopped: boolean; returned: string[] };
	removeQueued(itemId: string): boolean;
	/** A line for the chat, such as "approval answered on your phone". */
	note(text: string): void;
	/** Whether the session is shared changed: redraw the footer. */
	changed(): void;
}

/** A turn the chat runs: its events and its end are passed on to nexo remote. */
export interface ChatTurn {
	onEvent(event: EngineEvent): void;
	ended(result: RunResult | null, returned: readonly string[]): void;
}

/** The chat's end of the link to nexo remote. Everything is a no-op while nexo remote is not running. */
export interface ChatShare {
	attach(handlers: ChatShareHandlers): void;
	/** Wraps the chat's prompter, so each approval and question is asked on both screens and the first answer counts. */
	prompter(inner: Prompter): Prompter;
	/** The session the chat has open now; null once it closed it. */
	setSession(session: Session | null): void;
	turnStarted(text: string, source: TurnSource): ChatTurn;
	queueChanged(items: readonly ChatQueuedItem[]): void;
	/** True while nexo remote shares the chat's open session. */
	readonly linked: boolean;
	/** Resolves true once connected to nexo remote, false if that takes longer than `timeoutMs`. */
	ready(timeoutMs: number): Promise<boolean>;
	/** nexo remote's pid while connected. */
	serverPid(): number | null;
	/**
	 * Asks nexo remote to let go of a session it has open for the phone, so this chat can open it. `onWaiting` hears
	 * when a turn started from the phone has to finish first. False when nexo remote is not running or does not have it.
	 */
	take(sessionId: string, onWaiting: () => void, signal?: AbortSignal): Promise<boolean>;
	close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonLength(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? 0;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

/** An event small enough for the link: long tool output and huge tool arguments (a written file) are cut. */
function trimEvent(event: EngineEvent): EngineEvent {
	if (event.type === "tool_end" && event.output.length > BRIDGE_OUTPUT_BYTES) return { ...event, output: `${event.output.slice(0, BRIDGE_OUTPUT_BYTES)}\n[output cut]` };
	if (event.type === "tool_start" && jsonLength(event.args) > ARGS_JSON_CHARS) {
		const args = isRecord(event.args) ? Object.fromEntries(Object.entries(event.args).filter(([, v]) => (typeof v === "string" && v.length <= ARG_STRING_CHARS) || typeof v === "number" || typeof v === "boolean")) : {};
		return { ...event, args };
	}
	if (event.type === "run_start" && event.instruction.length > INSTRUCTION_CHARS) return { ...event, instruction: event.instruction.slice(0, INSTRUCTION_CHARS) };
	return event;
}

function hubResult(result: RunResult | null): HubTurnResult {
	if (!result) return { status: "failed", costUsd: 0, error: { code: "INTERNAL", message: "The turn failed in the terminal" }, model: null };
	return {
		status: result.status,
		costUsd: result.costUsd,
		...(result.error ? { error: { code: result.error.code, message: result.error.message, ...(result.error.hint ? { hint: result.error.hint } : {}) } } : {}),
		model: result.model ? { id: result.model.id } : null,
	};
}

/**
 * Connects the chat to nexo remote over `path` (see bridgeSocketPath), retrying every few seconds while it is not
 * running, and shares whichever session the chat has open.
 */
export function createChatShare(options: { path: string; redact: (text: string) => string; retryMs?: number }): ChatShare {
	const retryMs = options.retryMs ?? SHARE_RETRY_MS;
	let link: BridgeLink | null = null;
	let serverPid: number | null = null;
	let connecting = false;
	let closed = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let handlers: ChatShareHandlers | null = null;
	let session: Session | null = null;
	let turn: SharedTurn | null = null;
	let queue: QueuedItem[] = [];
	let prompt: PendingPrompt | null = null;
	let remote: RemotePrompter | null = null;
	/** Set just before the chat's answer cancels the phone's copy of a request, so the phone hears how it was answered. */
	let answeredHere: { requestId: string; outcome: PromptOutcome; summary: string } | null = null;
	let noted = false;
	let readyWaiters: (() => void)[] = [];
	const waitingTakes = new Map<string, () => void>();

	const linked = (): boolean => link !== null && serverPid !== null && session !== null;
	const post = (message: BridgeMessage): void => {
		if (link && serverPid !== null && session) link.send({ ...message, sessionId: session.id });
	};
	const counts = (s: Session): { title: string; turns: number; costUsd: number } => ({ title: s.title, turns: s.turns, costUsd: s.costUsd });
	const sendOpen = (): void => {
		if (!link || serverPid === null || !session) return;
		link.send({ t: "open", sessionId: session.id, state: { ...counts(session), cwd: session.cwd, queue, prompt, turn } });
		if (!noted) {
			noted = true;
			handlers?.note("nexo remote is running: this session is shared with your phone");
		}
	};

	const schedule = (): void => {
		if (closed || timer) return;
		timer = setTimeout(() => {
			timer = null;
			tryConnect();
		}, retryMs);
		timer.unref?.();
	};

	const onRequest = (message: BridgeMessage): unknown => {
		const open = session;
		if (!open || message.sessionId !== open.id) {
			throw new NexoError({ code: "CONFLICT", message: "That session is no longer open in the terminal", hint: "Go back to the session list" });
		}
		if (!handlers) throw new NexoError({ code: "CONFLICT", message: "The terminal chat is not ready yet", hint: "Try again in a moment" });
		switch (message.t) {
			case "send":
				return handlers.submit(typeof message.text === "string" ? message.text : "");
			case "stop":
				return handlers.stop();
			case "answer": {
				if (!remote) throw new NexoError({ code: "CONFLICT", message: "That request is no longer waiting for an answer" });
				const { stop } = remote.answer(message.body);
				if (stop) handlers.stop();
				return {};
			}
			case "remove":
				if (!handlers.removeQueued(String(message.itemId))) throw new NexoError({ code: "NOT_FOUND", message: "That message is no longer waiting", hint: "nexo already took it, or it was removed" });
				return {};
			default:
				throw new NexoError({ code: "INVALID_REQUEST", message: `Unknown request "${message.t.slice(0, 40)}"` });
		}
	};

	const tryConnect = (): void => {
		if (closed || link || connecting) return;
		if (!existsSync(options.path)) return schedule();
		connecting = true;
		const socket = connect(options.path);
		socket.unref();
		socket.once("error", () => {
			if (!connecting) return;
			connecting = false;
			socket.destroy();
			schedule();
		});
		socket.once("connect", () => {
			connecting = false;
			const opened = new BridgeLink(socket, {
				onMessage: (message) => {
					if (message.t === "welcome") {
						serverPid = typeof message.pid === "number" ? message.pid : 0;
						sendOpen();
						handlers?.changed();
						for (const resolve of readyWaiters.splice(0)) resolve();
					} else if (message.t === "take_waiting" && typeof message.sessionId === "string") {
						waitingTakes.get(message.sessionId)?.();
					}
				},
				onRequest,
				onClose: () => {
					if (link === opened) {
						link = null;
						serverPid = null;
						noted = false;
						handlers?.changed();
					}
					schedule();
				},
			});
			link = opened;
			opened.send({ t: "hello", pid: process.pid });
		});
	};

	/** Asks on both screens; whichever answers first wins, and the other's copy is cancelled. */
	function race<T>(inner: (signal: AbortSignal) => Promise<T>, phone: (signal: AbortSignal) => Promise<T>, signal: AbortSignal | undefined, here: (answer: T) => { outcome: PromptOutcome; summary: string }, there: (answer: T) => string): Promise<T> {
		const local = new AbortController();
		const away = new AbortController();
		const onAbort = (): void => {
			local.abort();
			away.abort();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		return new Promise<T>((resolve) => {
			let settled = false;
			const win = (answer: T): void => {
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				resolve(answer);
			};
			inner(local.signal).then(
				(answer) => {
					if (settled) return;
					const waiting = remote?.pending();
					if (waiting && !signal?.aborted) answeredHere = { requestId: waiting.requestId, ...here(answer) };
					away.abort();
					win(answer);
				},
				() => {
					// The chat's prompt failed: the phone's answer still counts.
				},
			);
			phone(away.signal).then((answer) => {
				if (settled) return;
				local.abort();
				if (!signal?.aborted) handlers?.note(there(answer));
				win(answer);
			});
		});
	}

	return {
		attach(next) {
			handlers = next;
		},
		prompter(inner) {
			const rp = createRemotePrompter({
				redact: options.redact,
				onRequest: (shown) => {
					prompt = shown;
					post({ t: "prompt", prompt: shown });
				},
				onDone: (done) => {
					prompt = null;
					const mine = answeredHere?.requestId === done.requestId ? answeredHere : null;
					answeredHere = null;
					post({ t: "prompt_done", done: mine ? { ...done, outcome: mine.outcome, summary: mine.summary } : done });
				},
			});
			remote = rp;
			let chain: Promise<unknown> = Promise.resolve();
			const serial = <T>(work: () => Promise<T>): Promise<T> => {
				const next = chain.then(work);
				chain = next.catch(() => undefined);
				return next;
			};
			const approve = (request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer> =>
				serial(async () => {
					if (signal?.aborted) return "deny";
					if (request.settled?.()) return "once";
					return race<ApprovalAnswer>(
						(s) => inner.approve(request, s),
						(s) => rp.prompter.approve(request, s),
						signal,
						(answer) => ({ outcome: answer === "deny" ? "denied" : "allowed", summary: `${APPROVAL_LABEL[answer]} · in the terminal` }),
						(answer) => `approval answered on your phone: ${APPROVAL_LABEL[answer]}`,
					);
				});
			const innerAsk = inner.ask?.bind(inner);
			const ask = innerAsk
				? (request: QuestionRequest, signal?: AbortSignal): Promise<QuestionAnswer | null> =>
						serial(async () => {
							if (signal?.aborted) return null;
							return race<QuestionAnswer | null>(
								(s) => innerAsk(request, s),
								(s) => rp.prompter.ask?.(request, s) ?? Promise.resolve(null),
								signal,
								(answer) => (answer ? { outcome: "answered", summary: "Answered in the terminal" } : { outcome: "skipped", summary: "Skipped in the terminal" }),
								(answer) => (answer ? "question answered on your phone" : "question skipped on your phone"),
							);
						})
				: undefined;
			return { interactive: inner.interactive, approve, ...(ask ? { ask } : {}) };
		},
		setSession(next) {
			if (session && link && serverPid !== null) link.send({ t: "close", sessionId: session.id });
			session = next;
			turn = null;
			queue = [];
			prompt = null;
			if (next) sendOpen();
			handlers?.changed();
			if (next && !link) tryConnect();
		},
		turnStarted(text, from) {
			const current: SharedTurn = { text, at: new Date().toISOString(), source: from, events: [] };
			turn = current;
			post({ t: "turn_start", text, at: current.at, source: from });
			if (session) post({ t: "update", ...counts(session) });
			return {
				onEvent(event) {
					const small = trimEvent(event);
					const delta = small.type === "text_delta" || small.type === "thinking_delta";
					if (!delta || current.events.length < REPLAY_EVENTS) current.events.push(small);
					if (turn === current) post({ t: "event", event: small });
				},
				ended(result, returned) {
					if (turn === current) turn = null;
					if (session) post({ t: "turn_end", result: hubResult(result), ...counts(session), returned: [...returned] });
					handlers?.changed();
				},
			};
		},
		queueChanged(items) {
			queue = items.map((q) => ({ id: q.id, text: q.text, steered: q.steered, source: q.source }));
			post({ t: "queue", items: queue });
		},
		get linked() {
			return linked();
		},
		ready(timeoutMs) {
			if (link && serverPid !== null) return Promise.resolve(true);
			tryConnect();
			return new Promise((resolve) => {
				const done = (): void => {
					clearTimeout(wait);
					resolve(true);
				};
				const wait = setTimeout(() => {
					readyWaiters = readyWaiters.filter((w) => w !== done);
					resolve(false);
				}, timeoutMs);
				readyWaiters.push(done);
			});
		},
		serverPid: () => serverPid,
		async take(sessionId, onWaiting, signal) {
			// The link's socket does not keep the process alive, so a chat can quit while nexo remote runs. A command that
			// has nothing else to wait on (`nexo --resume` before its chat opens) needs a timer that does, or Node exits mid-wait.
			const alive = setInterval(() => {}, 60_000);
			try {
				if (!(await this.ready(1500)) || !link) return false;
				waitingTakes.set(sessionId, onWaiting);
				const value = await link.request({ t: "take", sessionId }, { timeoutMs: 0, ...(signal ? { signal } : {}) });
				return isRecord(value) && value.released === true;
			} finally {
				waitingTakes.delete(sessionId);
				clearInterval(alive);
			}
		},
		close() {
			if (closed) return;
			closed = true;
			if (timer) clearTimeout(timer);
			if (session && link && serverPid !== null) link.send({ t: "close", sessionId: session.id });
			link?.close();
			link = null;
		},
	};
}
