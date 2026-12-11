import type { EngineEvent } from "@nexo/core";
import type { TranscriptLine } from "@nexo/store";
import { NexoError, type Redactor } from "@nexo/telemetry";
import type { Prompter } from "@nexo/tools";
import { type HubOptions, type HubSession, type HubTurnResult, RemoteHub } from "../src/hub.ts";

/** Masks the word `hunter2` anywhere in a value, as a configured redaction pattern would. */
export const redact: Redactor = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value).replaceAll("hunter2", "[redacted]")) as T));

export const tick = (ms = 10): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const ev = (event: Record<string, unknown>): EngineEvent => event as unknown as EngineEvent;

/** One call to `turn`: the test emits engine events and ends it. Aborting the signal ends it as `aborted`. */
export interface TurnCall {
	text: string;
	signal: AbortSignal | undefined;
	emit(event: EngineEvent): void;
	finish(result?: Partial<HubTurnResult>): void;
}

/** A Session stand-in: turns wait for the test, steering can be switched off, close is recorded. */
export class FakeSession implements HubSession {
	readonly id: string;
	readonly cwd: string;
	readonly prompter: Prompter;
	title = "fake session";
	turns = 0;
	costUsd = 0;
	closed = false;
	steerable = true;
	/** Records a stopped turn, as a real session does, so its transcript lines count. */
	recordOnAbort = false;
	steered: string[] = [];
	lines: TranscriptLine[] = [];
	readonly calls: TurnCall[] = [];

	constructor(id: string, cwd: string, prompter: Prompter) {
		this.id = id;
		this.cwd = cwd;
		this.prompter = prompter;
	}

	turn(instruction: string, options: { signal?: AbortSignal; onEvent?: (event: EngineEvent) => void }): Promise<HubTurnResult> {
		return new Promise((resolve) => {
			const call: TurnCall = {
				text: instruction,
				signal: options.signal,
				emit: (event) => options.onEvent?.(event),
				finish: (result = {}) => {
					this.turns += 1;
					this.costUsd += result.costUsd ?? 0.01;
					resolve({ status: "succeeded", costUsd: 0.01, model: { id: "fake-model" }, ...result });
				},
			};
			options.signal?.addEventListener(
				"abort",
				() => {
					if (this.recordOnAbort) this.turns += 1;
					resolve({ status: "aborted", costUsd: 0, model: { id: "fake-model" } });
				},
				{ once: true },
			);
			this.calls.push(call);
		});
	}

	steer(text: string): boolean {
		if (!this.steerable) return false;
		this.steered.push(text);
		return true;
	}

	clearSteering(): void {
		this.steered = [];
	}

	transcript(): readonly TranscriptLine[] {
		return this.lines;
	}

	close(): void {
		this.closed = true;
	}
}

/** A hub over fake sessions. Opening `LOCKED` fails as a session the terminal holds; `MISSING` as one that does not exist. */
export function makeHub(overrides: Partial<HubOptions> = {}): { hub: RemoteHub; sessions: Map<string, FakeSession>; log: string[] } {
	const sessions = new Map<string, FakeSession>();
	const log: string[] = [];
	let created = 0;
	const hub = new RemoteHub({
		redact,
		createSession: (cwd, prompter) => {
			created += 1;
			const session = new FakeSession(`NEW${created}`, cwd, prompter);
			sessions.set(session.id, session);
			return session;
		},
		openSession: (id, prompter) => {
			if (id === "LOCKED") throw new NexoError({ code: "CONFLICT", message: `Session ${id} is open in another nexo process (pid 4242)` });
			if (id === "MISSING") throw new NexoError({ code: "NOT_FOUND", message: `Session ${id} does not exist` });
			const session = new FakeSession(id, "/home/me/project", prompter);
			sessions.set(id, session);
			return session;
		},
		blockThrottleMs: 0,
		idleCloseMs: 5000,
		home: "/home/me",
		log: (line) => log.push(line),
		...overrides,
	});
	return { hub, sessions, log };
}
