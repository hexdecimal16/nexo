import type { EngineEvent, RunResult, Session } from "@nexo/core";

/** Where a turn or message came from: the terminal it runs in, or the phone through nexo remote. */
export type ShareSource = "phone" | "terminal";

/** A message waiting behind the running turn, as the phone shows it. */
export interface ShareQueuedItem {
	id: string;
	text: string;
	steered: boolean;
	source: ShareSource;
}

/** What the chat does when the phone acts on its session. */
export interface ShareHandlers {
	submit(text: string): "started" | "steered" | "queued";
	stop(): { stopped: boolean; returned: string[] };
	removeQueued(itemId: string): boolean;
	note(text: string): void;
	changed(): void;
}

/** A turn the chat runs, whose events and end are passed on to the phone. */
export interface ShareTurn {
	onEvent(event: EngineEvent): void;
	ended(result: RunResult | null, returned: readonly string[]): void;
}

/**
 * Shares the chat's open session with nexo remote, so the phone follows it live and can type, stop and answer
 * approvals (`createChatShare` in `@nexo/remote` makes one). Every call is harmless while nexo remote is not running.
 */
export interface ChatShare {
	attach(handlers: ShareHandlers): void;
	setSession(session: Session | null): void;
	turnStarted(text: string, source: ShareSource): ShareTurn;
	queueChanged(items: readonly ShareQueuedItem[]): void;
	/** True while nexo remote shares the open session. */
	readonly linked: boolean;
	/** Moves a session nexo remote has open for the phone into this chat; false when nexo remote does not have it. */
	take(sessionId: string, onWaiting: () => void, signal?: AbortSignal): Promise<boolean>;
	close(): void;
}
