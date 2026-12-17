// Types shared by the nexo remote server and its pages. No runtime code: the server imports them with `import type`.

/** The error envelope of every failed API call (the same shape as the nexo UI's). */
export interface ApiErrorBody {
	error: { code: string; message: string; retryable: boolean; hint: string | null; context: Record<string, unknown> };
}

/** `GET /api/status`: needs no sign-in. */
export interface StatusResponse {
	/** The Mac's name, shown above the password field. */
	host: string;
	signedIn: boolean;
	/** Seconds until sign-in unlocks after too many wrong passwords; 0 when it is open. */
	lockedSeconds: number;
}

/** `POST /api/login`: 200 signs the phone in (the cookie is set), 401 is a wrong password, 429 means sign-in is locked. */
export type LoginResponse = { ok: true } | { ok: false; reason: "wrong_password"; triesLeft: number } | { ok: false; reason: "locked"; retryAfterSeconds: number };

export type Waiting = "approval" | "question";

/** Where a turn or message came from: this phone, or the terminal chat that shares the session. */
export type TurnSource = "phone" | "terminal";

/** Where a session is open on the Mac: the same words as `nexo sessions` and the chat (`unknown` is an older nexo). */
export type OpenIn = "terminal" | "phone" | "app" | "unknown";

/** What a session open in nexo remote is doing right now. */
export interface SessionLive {
	running: boolean;
	waiting: Waiting | null;
}

export interface SessionItem {
	id: string;
	title: string;
	/** The session's directory, with the home directory written as `~`. */
	cwd: string;
	status: "active" | "closed";
	turns: number;
	costUsd: number;
	updatedAt: string;
	/** Null when the session is not open in nexo remote. */
	live: SessionLive | null;
	/** Where the session is open right now; null when nothing has it open. */
	openIn: OpenIn | null;
	/** A terminal chat has it open and shares it, so the phone can use it live. */
	shared: boolean;
	/** Open somewhere that does not share it (another app, an older nexo): the phone cannot open it. */
	locked: boolean;
}

export interface SessionListResponse {
	sessions: SessionItem[];
	/** Pass as `before` for the next page; null on the last page. */
	nextCursor: string | null;
}

export interface ProjectItem {
	/** The absolute directory, sent back unchanged to start a session there. */
	cwd: string;
	/** The directory with the home directory written as `~`. */
	label: string;
	sessions: number;
}

export interface ProjectsResponse {
	projects: ProjectItem[];
}

/** A folder nexo remote serves a session's files from. */
export interface FileRootItem {
	/** `outputs`: the session's outputs folder. `project`: the folder the session runs in. */
	kind: "outputs" | "project";
	/** The absolute folder, as nexo writes it in answers. */
	path: string;
	/** The folder with the home directory written as `~`. */
	label: string;
	/** False until the session writes its first output. */
	exists: boolean;
}

/** How the files page shows a file. `other` has no preview, only a download. */
export type FileView = "audio" | "video" | "image" | "markdown" | "text" | "other";

export interface FileEntry {
	name: string;
	/** Absolute path, sent back unchanged to open the entry. */
	path: string;
	kind: "dir" | "file";
	size: number;
	modifiedAt: string;
}

/** What a folder and a file response share. */
export interface FileBase {
	roots: FileRootItem[];
	/** The served folder the path is in. */
	root: FileRootItem;
	path: string;
	/** The path with the home directory written as `~`. */
	label: string;
	name: string;
	/** The folder above; null for a root. */
	parent: string | null;
	modifiedAt: string;
}

/** `GET /api/sessions/:id/files?path=`: the served folders without a path, else a folder listing or one file's details. */
export type FilesResponse =
	| { kind: "roots"; roots: FileRootItem[] }
	| ({ kind: "dir"; entries: FileEntry[]; truncated: boolean } & FileBase)
	| ({ kind: "file"; size: number; view: FileView } & FileBase);

export interface CreateSessionResponse {
	id: string;
}

export interface PromptOption {
	label: string;
	description: string | null;
}

export interface PromptQuestion {
	question: string;
	header: string | null;
	options: PromptOption[];
	multiSelect: boolean;
}

/** A tool approval or an `ask_user` call waiting for the phone. All text is redacted. */
export type PendingPrompt =
	| { requestId: string; kind: "approval"; question: string; note: string | null; alwaysLabel: string | null }
	| { requestId: string; kind: "question"; questions: PromptQuestion[] };

export type PromptOutcome = "allowed" | "denied" | "answered" | "skipped" | "cancelled";

export type ApprovalChoice = "once" | "always" | "deny" | "deny_stop";

/** One question's answer as the page sends it: labels of the picked options and an optional typed answer. */
export interface ClientAnswer {
	selected: string[];
	text?: string;
}

/** Body of `POST /api/sessions/:id/answer`. `answers: null` skips the questions. */
export type AnswerRequest = { requestId: string; approval: ApprovalChoice } | { requestId: string; answers: ClientAnswer[] | null };

/** A message sent while a turn runs. `steered` ones reach the running turn at its next step; the rest run as the next turn. */
export interface QueuedItem {
	id: string;
	text: string;
	steered: boolean;
	/** Where it was typed; absent means this phone. */
	source?: TurnSource;
}

/** Queued messages handed back to the page when a turn stops or fails, to be put back in the message box once. */
export interface ReturnedDraft {
	id: number;
	texts: string[];
}

export type ToolState = "running" | "ok" | "error";

export type TurnStatus = "succeeded" | "failed" | "aborted" | "budget_exceeded";

/**
 * The render model. Snapshot items and live stream events are both lists of these, so the page has one renderer.
 * Every string is redacted on the server. `block` and `tool` events repeat with the same id as they grow.
 */
export type RemoteEvent =
	/** `source` is known for live turns only; recorded turns leave it out. */
	| { type: "turn_start"; turnIndex: number; text: string; at: string | null; source?: TurnSource }
	| { type: "block"; blockId: string; runId: string; depth: number; kind: "thinking" | "text"; text: string; done: boolean; durationMs: number | null }
	| {
			type: "tool";
			toolCallId: string;
			runId: string;
			depth: number;
			name: string;
			/** One line: the command, path, URL or query. */
			summary: string;
			/** The arguments as shown in the expanded row. */
			args: string;
			state: ToolState;
			durationMs: number | null;
			preview: string;
			/** At most 64 KiB. */
			output: string;
	  }
	/** A subagent run: one row, updated with its latest tool. */
	| { type: "subagent"; runId: string; taskId: string; instruction: string; state: ToolState; latest: string }
	| { type: "steer_injected"; text: string; source?: TurnSource }
	/** Compaction, escalation and loop-guard notices. */
	| { type: "note"; text: string }
	| { type: "cost"; turnCostUsd: number }
	| { type: "prompt"; prompt: PendingPrompt }
	| { type: "prompt_done"; requestId: string; outcome: PromptOutcome; summary: string }
	| { type: "queue"; items: QueuedItem[] }
	| { type: "session"; title: string; costUsd: number; turns: number }
	| {
			type: "turn_end";
			turnIndex: number;
			status: TurnStatus;
			costUsd: number | null;
			durationMs: number | null;
			model: string | null;
			error: string | null;
			stoppedFromPhone: boolean;
			returned: ReturnedDraft | null;
	  };

/** What the event stream carries: render events with an id, plus two control events without one. */
/**
 * What the event stream carries: render events with an id, plus control events without one. `reset` tells the page to
 * reload the session: `moved` when it moved to a terminal chat, `closed` when the chat that shared it closed it.
 */
export type StreamEvent = RemoteEvent | { type: "hello"; replayed: number } | { type: "reset"; reason?: "moved" | "closed" };

/** A page of turns as render items. */
export interface TurnsPage {
	items: RemoteEvent[];
	/** The lowest turn index in `items`; null when there are none. */
	firstTurn: number | null;
	/** Turns older than `firstTurn`. */
	earlierTurns: number;
	hasEarlier: boolean;
}

/** `GET /api/sessions/:id`: everything the chat page needs to draw the session and then follow its stream. */
export interface SessionSnapshot extends TurnsPage {
	id: string;
	title: string;
	/** Which program owns the session: nexo remote for this phone, or a terminal chat that shares it. */
	where: "phone" | "terminal";
	cwd: string;
	costUsd: number;
	turns: number;
	running: boolean;
	turnStartedAt: string | null;
	turnCostUsd: number;
	prompt: PendingPrompt | null;
	queue: QueuedItem[];
	returned: ReturnedDraft | null;
	/** Pass as `after` (or `Last-Event-ID`) to the event stream. */
	lastEventId: string;
}

export interface SendResponse {
	result: "started" | "steered" | "queued";
	queue: QueuedItem[];
}

export interface StopResponse {
	stopped: boolean;
	returned: ReturnedDraft | null;
}
