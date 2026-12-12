import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { EngineEvent } from "@nexo/core";
import type { RunStatus } from "@nexo/store";
import { NexoError, type NexoErrorCode, toErrorPayload } from "@nexo/telemetry";
import type { PendingPrompt, QueuedItem, SendResponse, TurnSource } from "../public/lib/types.ts";
import type { HubTurnResult, RemoteHub, SharedLink, SharedState } from "./hub.ts";
import type { PromptDone } from "./prompter.ts";

/** Longest message on the link, in characters; chats cut tool output to BRIDGE_OUTPUT_BYTES first, so this is ample. */
export const MAX_LINE_CHARS = 4 * 1024 * 1024;
/** How long a request waits for its reply unless it says otherwise. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Most of a tool's output a chat sends; the phone shows at most 64 KiB of it. */
export const BRIDGE_OUTPUT_BYTES = 128 * 1024;
/** Unix socket paths are limited to about 104 bytes. */
const SOCKET_PATH_MAX = 100;
const SESSION_ID = /^[0-9A-Za-z]{1,64}$/;
const STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "aborted", "budget_exceeded"]);

/** One message on the link: `t` names it; requests carry `rid`, and their replies `t: "reply"` with the same `id`. */
export type BridgeMessage = { t: string } & Record<string, unknown>;

type Timer = ReturnType<typeof setTimeout>;

/**
 * Where nexo remote listens for terminal chats: `<NEXO_HOME>/remote/bridge.sock`, in a folder only the user can open.
 * A NEXO_HOME too long for a socket path gets a short folder of its own under the temp folder.
 */
export function bridgeSocketPath(home: string): string {
	const path = join(home, "remote", "bridge.sock");
	if (Buffer.byteLength(path) <= SOCKET_PATH_MAX) return path;
	return join(tmpdir(), `nexo-${createHash("sha256").update(home).digest("hex").slice(0, 16)}`, "bridge.sock");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function linkGone(): NexoError {
	return new NexoError({ code: "CONFLICT", message: "The terminal chat is no longer connected", hint: "Go back to the session list; the session shows where it is open now" });
}

/** Newline-delimited JSON over a socket. Each request gets exactly one reply; a request handler's error is sent back. */
export class BridgeLink {
	private readonly socket: Socket;
	private readonly onMessage: (message: BridgeMessage) => void;
	private readonly onRequest: (message: BridgeMessage) => unknown;
	private readonly onClose: () => void;
	private buffer = "";
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: Timer | null; cleanup: () => void }>();
	closed = false;

	constructor(socket: Socket, handlers: { onMessage: (message: BridgeMessage) => void; onRequest: (message: BridgeMessage) => unknown; onClose: () => void }) {
		this.socket = socket;
		this.onMessage = handlers.onMessage;
		this.onRequest = handlers.onRequest;
		this.onClose = handlers.onClose;
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => this.receive(chunk));
		socket.on("close", () => this.shut());
		socket.on("error", () => this.shut());
	}

	send(message: BridgeMessage): void {
		if (this.closed) return;
		try {
			this.socket.write(`${JSON.stringify(message)}\n`);
		} catch {
			this.shut();
		}
	}

	/** Sends a request and resolves with its reply's value; `timeoutMs: 0` waits as long as it takes (or until `signal`). */
	request(message: BridgeMessage, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
		if (this.closed) return Promise.reject(linkGone());
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.settle(id)?.reject(new NexoError({ code: "PROVIDER_TIMEOUT", message: "The terminal chat did not answer in time", hint: "Try again" }));
						}, timeoutMs)
					: null;
			const onAbort = (): void => {
				this.settle(id)?.reject(new NexoError({ code: "INTERNAL", message: "This operation was aborted" }));
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, { resolve, reject, timer, cleanup: () => options.signal?.removeEventListener("abort", onAbort) });
			if (options.signal?.aborted) return onAbort();
			this.send({ ...message, rid: id });
		});
	}

	close(): void {
		if (!this.closed) this.socket.end();
		this.shut();
	}

	private settle(id: number): { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined {
		const entry = this.pending.get(id);
		if (!entry) return undefined;
		this.pending.delete(id);
		if (entry.timer) clearTimeout(entry.timer);
		entry.cleanup();
		return entry;
	}

	private shut(): void {
		if (this.closed) return;
		this.closed = true;
		this.socket.destroy();
		for (const id of [...this.pending.keys()]) this.settle(id)?.reject(linkGone());
		this.onClose();
	}

	private receive(chunk: string): void {
		this.buffer += chunk;
		let end = this.buffer.indexOf("\n");
		while (end >= 0) {
			const line = this.buffer.slice(0, end);
			this.buffer = this.buffer.slice(end + 1);
			if (line.trim()) this.dispatch(line);
			end = this.buffer.indexOf("\n");
		}
		// A message this long is not one either side sends: the peer is broken, so the link ends.
		if (this.buffer.length > MAX_LINE_CHARS) this.shut();
	}

	private dispatch(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(message) || typeof message.t !== "string") return;
		const msg = message as BridgeMessage;
		if (msg.t === "reply") {
			const entry = typeof msg.id === "number" ? this.settle(msg.id) : undefined;
			if (!entry) return;
			if (msg.ok === true) entry.resolve(msg.value);
			else {
				const error = isRecord(msg.error) ? msg.error : {};
				entry.reject(
					new NexoError({
						code: (typeof error.code === "string" ? error.code : "INTERNAL") as NexoErrorCode,
						message: typeof error.message === "string" ? error.message : "The request failed",
						...(typeof error.hint === "string" ? { hint: error.hint } : {}),
					}),
				);
			}
			return;
		}
		if (typeof msg.rid === "number") {
			const rid = msg.rid;
			Promise.resolve()
				.then(() => this.onRequest(msg))
				.then(
					(value) => this.send({ t: "reply", id: rid, ok: true, value: value ?? null }),
					(error: unknown) => this.send({ t: "reply", id: rid, ok: false, error: toErrorPayload(error) }),
				);
			return;
		}
		try {
			this.onMessage(msg);
		} catch {
			// A malformed message from the peer is dropped; the link stays up.
		}
	}
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const source = (value: unknown): TurnSource => (value === "phone" ? "phone" : "terminal");

function counts(message: Record<string, unknown>): { title: string; turns: number; costUsd: number } {
	return { title: str(message.title), turns: num(message.turns), costUsd: num(message.costUsd) };
}

function queueItems(value: unknown): QueuedItem[] {
	if (!Array.isArray(value)) return [];
	return value.filter(isRecord).map((q) => ({ id: str(q.id), text: str(q.text), steered: q.steered === true, source: source(q.source) }));
}

function sharedState(value: unknown): SharedState {
	const state = isRecord(value) ? value : {};
	const turn = isRecord(state.turn) ? state.turn : null;
	return {
		...counts(state),
		cwd: str(state.cwd),
		queue: queueItems(state.queue),
		prompt: isRecord(state.prompt) ? (state.prompt as unknown as PendingPrompt) : null,
		turn: turn ? { text: str(turn.text), at: str(turn.at), source: source(turn.source), events: Array.isArray(turn.events) ? (turn.events as EngineEvent[]) : [] } : null,
	};
}

function turnResult(value: unknown): HubTurnResult {
	const result = isRecord(value) ? value : {};
	const error = isRecord(result.error) ? result.error : null;
	const model = isRecord(result.model) && typeof result.model.id === "string" ? { id: result.model.id } : null;
	return {
		status: (STATUSES.has(str(result.status)) ? result.status : "failed") as RunStatus,
		costUsd: num(result.costUsd),
		...(error ? { error: { code: str(error.code), message: str(error.message), ...(typeof error.hint === "string" ? { hint: error.hint } : {}) } } : {}),
		model,
	};
}

/** One terminal chat connected to nexo remote, and the sessions it shares. */
class ChatClient {
	private readonly hub: RemoteHub;
	private readonly link: BridgeLink;
	private readonly shared = new Map<string, SharedLink>();
	/** Aborted when the chat disconnects, which cancels a hand-over it was waiting for. */
	private readonly gone = new AbortController();

	constructor(socket: Socket, hub: RemoteHub, onGone: () => void) {
		this.hub = hub;
		this.link = new BridgeLink(socket, {
			onMessage: (message) => this.onMessage(message),
			onRequest: (message) => this.onRequest(message),
			onClose: () => {
				this.gone.abort();
				for (const [id, link] of this.shared) hub.detachShared(id, link);
				this.shared.clear();
				onGone();
			},
		});
		this.link.send({ t: "welcome", pid: process.pid });
	}

	close(): void {
		this.link.close();
	}

	/** The phone's actions on one shared session, each sent to the chat as a request. */
	private sharedLink(sessionId: string): SharedLink {
		return {
			send: async (text) => {
				const value = await this.link.request({ t: "send", sessionId, text });
				return (value === "steered" || value === "queued" ? value : "started") as SendResponse["result"];
			},
			stop: async () => {
				const value = await this.link.request({ t: "stop", sessionId });
				const reply = isRecord(value) ? value : {};
				return { stopped: reply.stopped === true, returned: Array.isArray(reply.returned) ? reply.returned.filter((t): t is string => typeof t === "string") : [] };
			},
			answer: async (body) => {
				await this.link.request({ t: "answer", sessionId, body });
			},
			removeQueued: async (itemId) => {
				await this.link.request({ t: "remove", sessionId, itemId });
			},
		};
	}

	private onMessage(message: BridgeMessage): void {
		const id = str(message.sessionId);
		if (!SESSION_ID.test(id)) return;
		if (message.t === "open") {
			const previous = this.shared.get(id);
			if (previous) this.hub.detachShared(id, previous);
			const link = this.sharedLink(id);
			this.shared.set(id, link);
			this.hub.attachShared(id, link, sharedState(message.state));
			return;
		}
		const link = this.shared.get(id);
		if (!link) return;
		if (message.t === "close") {
			this.shared.delete(id);
			this.hub.detachShared(id, link);
			return;
		}
		const feed = this.hub.sharedEntry(id, link);
		if (!feed) return;
		switch (message.t) {
			case "turn_start":
				return feed.sharedTurnStart(str(message.text), str(message.at), source(message.source));
			case "event":
				if (isRecord(message.event) && typeof message.event.type === "string") feed.sharedEvent(message.event as unknown as EngineEvent);
				return;
			case "turn_end":
				return feed.sharedTurnEnd(turnResult(message.result), counts(message), Array.isArray(message.returned) ? message.returned.filter((t): t is string => typeof t === "string") : []);
			case "update":
				return feed.sharedUpdate(counts(message));
			case "prompt":
				if (isRecord(message.prompt)) feed.sharedPromptShown(message.prompt as unknown as PendingPrompt);
				return;
			case "prompt_done":
				if (isRecord(message.done)) feed.sharedPromptDone(message.done as unknown as PromptDone);
				return;
			case "queue":
				return feed.sharedQueue(queueItems(message.items));
			default:
				return;
		}
	}

	/** `take`: the chat wants a session nexo remote has open for the phone. The reply comes once it is free. */
	private async onRequest(message: BridgeMessage): Promise<unknown> {
		if (message.t !== "take") throw new NexoError({ code: "INVALID_REQUEST", message: `Unknown request "${message.t.slice(0, 40)}"` });
		const id = str(message.sessionId);
		if (!SESSION_ID.test(id)) throw new NexoError({ code: "INVALID_REQUEST", message: "Not a session id" });
		const released = await this.hub.release(id, () => this.link.send({ t: "take_waiting", sessionId: id }), this.gone.signal);
		return { released };
	}
}

function canConnect(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(path);
		const done = (ok: boolean): void => {
			socket.destroy();
			resolve(ok);
		};
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
		setTimeout(() => done(false), 1000).unref();
	});
}

export interface BridgeServer {
	readonly path: string;
	/** Disconnects every chat (their sessions stop being shared) and removes the socket. */
	close(): Promise<void>;
}

/**
 * Listens for terminal chats on `path` (see bridgeSocketPath). Its folder is made owner-only (mode 700) and the socket
 * mode 600, so only the user's own processes can connect. CONFLICT when another nexo remote is already listening there.
 */
export async function startBridgeServer(options: { path: string; hub: RemoteHub }): Promise<BridgeServer> {
	const { path, hub } = options;
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	if (existsSync(path)) {
		if (await canConnect(path)) {
			throw new NexoError({ code: "CONFLICT", message: "Another nexo remote is already running on this Mac", hint: "Stop it first, or keep using that one", context: { path } });
		}
		// Left behind by a nexo remote that crashed.
		unlinkSync(path);
	}
	const clients = new Set<ChatClient>();
	const server = createServer((socket) => {
		const client: ChatClient = new ChatClient(socket, hub, () => clients.delete(client));
		clients.add(client);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", (cause) => reject(new NexoError({ code: "STORE_IO", message: `Cannot listen for terminal chats at ${path}: ${cause.message}`, cause })));
		server.listen(path, () => resolve());
	});
	chmodSync(path, 0o600);
	return {
		path,
		close: async () => {
			for (const client of [...clients]) client.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			try {
				unlinkSync(path);
			} catch {
				// already gone
			}
		},
	};
}
