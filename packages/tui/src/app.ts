import { homedir } from "node:os";
import { sep } from "node:path";
import {
	type Component,
	Container,
	Editor,
	isKeyRelease,
	isKeyRepeat,
	Loader,
	matchesKey,
	ProcessTerminal,
	setCapabilityOverrides,
	type Terminal,
	TuiAltScreen,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type EngineEvent, listSessions, projectRoots, type RunResult, type Session, type Settings } from "@nexo/core";
import type { Effort } from "@nexo/router";
import { type Db, getSessionRow, reviewQueue, type ScoreStatus, sessionNotFound, type TranscriptLine } from "@nexo/store";
import { type ErrorPayload, NexoError, toErrorPayload } from "@nexo/telemetry";
import { describeSessionRule, type Prompter } from "@nexo/tools";
import { createApprovalPrompter } from "./approvals.ts";
import { BelowChat, type FittedBox } from "./box-fit.ts";
import type { ChatShare, ShareSource } from "./share.ts";
import { helpText, isSkillCommand, parseSlashCommand, SLASH_COMMANDS, skillSlashCommands } from "./commands.ts";
import { ChatScreen } from "./chat-screen.ts";
import { Block, ChatLog, DynamicLine, LivePanel, QueuedList, SafeContainer, SafeMarkdown, StreamingMarkdown, SubagentLine, ThinkingBlock, Ticker, ToolLine, ViewMode } from "./components.ts";
import { createAutocompleteProvider } from "./file-autocomplete.ts";
import { ImageAttachments, readClipboardImage, withImageLabels } from "./image-attachments.ts";
import { createSessionPickerScreen, type SessionChoice } from "./session-picker.ts";
import { SettingsScreen, type SettingsScreenMode } from "./settings-screen.ts";
import { credits, escapeControl, escapeControlKeepLines, formatError, oneLine, toolSummary, usd } from "./text.ts";
import { editorTheme, markdownTheme, shellBorder, style } from "./theme.ts";

/** Shortens a path under the user's home directory to `~/…`. */
function tildePath(path: string): string {
	const home = homedir();
	return home && (path === home || path.startsWith(home + sep)) ? `~${path.slice(home.length)}` : path;
}

/** Where the session's files go: the `--workspace` folder, else each turn's run folder. Control-escaped. */
function filesLine(session: Pick<Session, "workspace" | "runsDir" | "outputsDir">): string {
	if (session.workspace !== null) return `files: ${escapeControl(tildePath(session.workspace))}`;
	const outputs = session.outputsDir ? `final files: ${escapeControl(tildePath(session.outputsDir))} · ` : "";
	return `${outputs}scratch: ${escapeControl(tildePath(session.runsDir))}/<turn id>/workspace (carried over each turn)`;
}

/** Failed learn jobs in a row from which the header warns that learning is broken. */
const LEARN_STREAK_WARN = 3;

/** One line saying learning is failing and what fixes it. Control-escaped. */
export function learnFailureLine(error: { code: string; message: string; hint?: string }, streak?: { count: number; since: string }): string {
	const head = streak ? `learning is not working: its last ${streak.count} jobs failed (since ${streak.since.slice(0, 10)})` : "learning from this turn failed";
	const hint = error.hint ? ` — ${escapeControl(oneLine(error.hint, 200))}` : "";
	return `⚠ ${head}: ${escapeControl(oneLine(error.message, 240))}${hint}`;
}

export interface InteractiveOptions {
	/**
	 * Creates or resumes the session. Called once, after first-run setup, with the TUI's approval prompter, which must
	 * be passed as `SessionDeps.prompter`.
	 */
	openSession: (prompter: Prompter) => Session;
	/** Reopens another session for `/resume`, with the same prompter as `openSession`. Without it `/resume` reports that it is unavailable. */
	resumeSession?: (id: string, prompter: Prompter) => Session;
	settings: Settings;
	/** For `/sessions`. */
	db: Db;
	/** Defaults to a ProcessTerminal on stdin/stdout. */
	terminal?: Terminal;
	/** Aborting it (e.g. on SIGTERM) aborts the running turn, waits for it to be saved, and exits. */
	signal?: AbortSignal;
	/** Run first-run setup when `settings.setupStatus().needed` (default true). */
	setup?: boolean;
	/** Clock for the double Ctrl-C window and the approval guard. */
	now?: () => number;
	/** How long exit waits for an aborted turn to finish before giving up on it (default 5000 ms). */
	exitTimeoutMs?: number;
	/**
	 * Up-arrow history kept across runs: `recent` (oldest first) seeds the editor when the first session opens, `record`
	 * saves each submitted prompt and each draft cleared with Esc twice. Without it the history lasts for this process only.
	 */
	promptHistory?: {
		recent: (cwd: string) => readonly string[];
		record: (entry: { text: string; cwd: string; sessionId: string }) => void;
	};
	/**
	 * Shares the open session with nexo remote, so the phone follows it and can type, stop and answer approvals. The
	 * caller also wraps the prompter it passes as `SessionDeps.prompter` with the share's, so approvals reach the phone.
	 */
	share?: ChatShare;
	/**
	 * Where pi-tui writes `pi-tui-debug.log` (the reason for each full redraw, only with PI_TUI_DEBUG_REDRAW=1) and
	 * `pi-tui-crash.log`. Without it the debug log is off and the crash log goes to the OS temp directory.
	 */
	logDirectory?: string;
}

const DOUBLE_CTRL_C_MS = 1000;
/** Two Esc presses within this window on an idle prompt clear the draft (and keep it in history). */
const DOUBLE_ESC_MS = 800;
/** Last lines of a `!` command's output shown in the chat (the model gets more). */
const SHELL_SCREEN_LINES = 200;
/** Time given to paint the "opening…" footer before the synchronous session open blocks the loop (one render interval and a margin). */
const OPENING_PAINT_MS = 30;
const EXIT_TIMEOUT_MS = 5000;

/** Started TUIs, so `restoreTerminal` can stop them from a crash handler. */
const activeTuis = new Set<TuiMainScreen | TuiAltScreen>();

/** Starts a TUI that `restoreTerminal` puts back on exit or crash. */
export function startTui(tui: TuiMainScreen | TuiAltScreen): void {
	// Links render as "text (url)": an OSC 8 hyperlink would hide the real target behind the text.
	setCapabilityOverrides({ hyperlinks: false });
	activeTuis.add(tui);
	tui.start();
}

export function stopTui(tui: TuiMainScreen | TuiAltScreen, options?: { preserveScreen?: boolean }): void {
	if (!activeTuis.delete(tui)) return;
	tui.stop(options);
}

/**
 * Restores the terminal (raw mode off, cursor shown, keyboard protocol popped) for every TUI this package started.
 * Synchronous and safe to call more than once; meant for the CLI's `exit`, `uncaughtException` and
 * `unhandledRejection` handlers. The package installs no process handlers itself. The newest goes first, so the
 * ctrl+o transcript leaves the alternate screen before the chat below it moves the cursor past its output.
 */
export function restoreTerminal(): void {
	for (const tui of [...activeTuis].reverse()) {
		activeTuis.delete(tui);
		try {
			tui.stop(tui instanceof TuiAltScreen ? { preserveScreen: true } : undefined);
		} catch {
			// Best effort: the terminal may already be gone.
		}
	}
}
const TICK_MS = 80;
/** Output of a replayed tool call whose result was never recorded. */
const NO_RESULT = "no result was recorded: the turn stopped first";

type Screen = "chat" | "approval" | "settings" | "picker";

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("");
}

/**
 * `score 0.82 ✓` for the latest scoring round of a turn (mean of the scorers that answered), followed by `· N failed`
 * when some scorers failed; null when nothing scored it.
 */
export function scoreSummary(result: Pick<RunResult, "scores">): string | null {
	const scores = result.scores ?? [];
	if (scores.length === 0) return null;
	const answered = scores.filter((s) => s.status === "ok" && s.value !== null);
	if (answered.length === 0) return "score failed";
	const mean = answered.reduce((sum, s) => sum + (s.value ?? 0), 0) / answered.length;
	const failed = scores.filter((s) => s.status === "failed").length;
	// A scorer without a pass/fail verdict (passed null) neither passes nor fails the turn.
	const mark = answered.some((s) => s.passed === false) ? "✗" : answered.some((s) => s.passed === true) ? "✓" : "–";
	return `score ${mean.toFixed(2)} ${mark}${failed > 0 ? ` · ${failed} failed` : ""}`;
}

/** The verdict shown on a chat score line: `0.82 ✓`, `0.40 ✗`, `0.50 –` (no pass/fail verdict) or `failed`. */
export function scoreVerdict(score: { status: ScoreStatus; value: number | null; passed: boolean | null }): string {
	if (score.status === "failed") return style.red("failed");
	const value = score.value === null ? "–" : score.value.toFixed(2);
	return `${value} ${score.passed === null ? style.gray("–") : score.passed ? style.green("✓") : style.red("✗")}`;
}

/** Runs the chat UI: the conversation, the editor, the footer, approvals, slash commands and the settings screen. */
class InteractiveApp {
	private readonly options: InteractiveOptions;
	private readonly settings: Settings;
	private readonly terminal: Terminal;
	private readonly tui: ChatScreen;
	/** Whether tool lines and thinking show everything: true while the ctrl+o transcript is open. Declared before the chat, which reads it. */
	private readonly view = new ViewMode();
	private readonly chat = new ChatLog(this.view);
	private readonly status = new Container();
	/** The running step's tool calls and subagents, pinned between the chat and the loader so they never change above the screen. */
	private readonly livePanel = new LivePanel(() => Math.floor(this.terminal.rows / 2));
	/** The ctrl+o transcript on the alternate screen, while it is open; the chat's TUI is stopped meanwhile. */
	private transcript: TuiAltScreen | null = null;
	private readonly slot = new Container();
	/** The approval or question box in the slot, while one waits for an answer. */
	private box: FittedBox | null = null;
	private readonly editor: Editor;
	private readonly ticker = new Ticker();
	private readonly now: () => number;
	private readonly prompter: Prompter;
	private session: Session | null = null;
	private screen: Screen = "chat";

	private running = false;
	private turnAbort: AbortController | null = null;
	private turnPromise: Promise<void> | null = null;
	/** The running work is a `!` command, not a turn. */
	private runningShell = false;
	/** Messages typed while a turn or command runs; sent one at a time once it ends, moved back to the editor on abort or failure. */
	private queued: { id: string; text: string; steered: boolean; source: ShareSource }[] = [];
	private queueSeq = 0;
	/** Queued messages Stop on the phone took back; they go to the phone with the turn's end. */
	private phoneReturned: string[] = [];
	/** Images attached to drafts (dropped paths, ctrl+v); messages carry the ones whose `[Image #n]` markers they contain. */
	private readonly images = new ImageAttachments();
	private replacingPaths = false;
	private readonly queueView = new QueuedList(() => this.queued.map((q) => q.text));
	private turnCost = 0;
	/** Error codes of learn-job failures already shown in this TUI. */
	private readonly learnFailuresShown = new Set<string>();
	/** Plan credits (Kiro) of the running turn and of the last finished one. */
	private turnCredits = 0;
	private lastTurnCredits = 0;
	private lastTurnCost = 0;
	/** The last turn's approver spend: shown by /cost, never counted against a budget. */
	private lastTurnApprovalCost = 0;
	/** Footer text for the latest turn's scores, e.g. `score 0.82 ✓`; null when nothing scored it. */
	private lastScore: string | null = null;
	private currentText: { component: StreamingMarkdown; text: string } | null = null;
	/** The root run's thinking block while the model thinks; any other root-run event ends it. */
	private currentThinking: { component: ThinkingBlock; text: string } | null = null;
	/** Each running subagent's last thinking lines, for the latest line on its row. */
	private readonly subagentThinking = new Map<string, string>();
	private tools = new Map<string, ToolLine>();
	private subagents = new Map<string, SubagentLine>();
	private tickTimer: NodeJS.Timeout | null = null;
	private loader: Loader | null = null;
	private lastCtrlC = Number.NEGATIVE_INFINITY;
	private lastEscape = Number.NEGATIVE_INFINITY;
	/** Set after the first failed history write, so a read-only home reports once instead of on every prompt. */
	private historySaveFailed = false;
	private defaultModel = "";
	/** Model and effort of the running turn's root run, from its run_start and escalation events; null between turns. */
	private liveModel: { model: string; effort: string } | null = null;
	private defaultEffort = "";

	private exiting = false;
	private resolveForce: () => void = () => {};
	private readonly forced = new Promise<void>((resolve) => {
		this.resolveForce = resolve;
	});
	private resolveExit: () => void = () => {};
	private readonly exitRequested = new Promise<void>((resolve) => {
		this.resolveExit = resolve;
	});

	constructor(options: InteractiveOptions) {
		this.options = options;
		this.settings = options.settings;
		this.terminal = options.terminal ?? new ProcessTerminal();
		this.now = options.now ?? Date.now;
		this.tui = new ChatScreen(this.terminal, undefined, options.logDirectory);
		this.tui.liveStart = () => this.chat.liveStart;
		this.editor = new Editor(this.tui, editorTheme);
		this.editor.borderColor = (border) => (this.shellMode() ? shellBorder(border) : editorTheme.borderColor(border));
		this.editor.onSubmit = (text) => this.onSubmit(text);
		this.editor.onChange = (text) => this.onEditorChange(text);
		this.prompter = createApprovalPrompter(
			{ show: (box) => this.showApproval(box) },
			{ now: this.now, redact: (text) => this.settings.redact(text), extraHint: () => (this.options.share?.linked ? "or answer on your phone" : null) },
		);
		const root = new SafeContainer();
		root.addChild(this.chat);
		root.addChild(
			new BelowChat({
				rows: () => this.terminal.rows,
				panel: this.livePanel,
				status: this.status,
				queue: this.queueView,
				slot: this.slot,
				footer: new DynamicLine(() => this.footerText()),
				box: () => this.box,
			}),
		);
		this.tui.addChild(root);
		this.tui.addInputListener((data) => this.onKey(data));
		options.share?.attach({
			submit: (text) => this.submitFromPhone(text),
			stop: () => this.stopFromPhone(),
			removeQueued: (itemId) => this.removeQueuedFromPhone(itemId),
			note: (text) => {
				this.say(text);
				this.tui.requestRender();
			},
			changed: () => this.tui.requestRender(),
		});
	}

	async run(): Promise<number> {
		const onSignal = () => this.requestExit();
		this.options.signal?.addEventListener("abort", onSignal, { once: true });
		startTui(this.tui);
		try {
			if (this.options.signal?.aborted) return await this.shutdown(0);
			if (this.options.setup !== false && this.settings.setupStatus().needed) {
				const completed = await this.openSettings("setup");
				if (!completed || this.exiting) {
					this.say("setup cancelled; run nexo again to finish it");
					return await this.shutdown(1);
				}
			}
			// Paint the "opening…" footer before the (synchronous) session open.
			this.tui.requestRender();
			await new Promise<void>((resolve) => setTimeout(resolve, OPENING_PAINT_MS));
			try {
				this.session = this.options.openSession(this.prompter);
			} catch (error) {
				await this.shutdown(1);
				throw error;
			}
			this.options.share?.setSession(this.session);
			this.refreshDefaults();
			// Only the first session seeds the editor; /resume keeps the history already loaded (see switchTo).
			this.loadPromptHistory(this.session.cwd);
			this.editor.setAutocompleteProvider(createAutocompleteProvider([...SLASH_COMMANDS, ...skillSlashCommands(this.session.skills())], this.session.cwd));
			this.renderHeader(this.session);
			this.showEditor();
			await this.exitRequested;
			return await this.shutdown(0);
		} finally {
			this.options.signal?.removeEventListener("abort", onSignal);
		}
	}

	// Lifecycle

	private requestExit(): void {
		if (this.exiting) return;
		this.exiting = true;
		this.turnAbort?.abort();
		this.resolveExit();
	}

	/**
	 * Aborts the turn and waits for it to be saved, but at most `exitTimeoutMs`; a Ctrl-C while waiting stops waiting.
	 * The terminal is always restored. The session is closed unless its turn is still running (its lock is then
	 * released at process exit).
	 */
	private async shutdown(code: number): Promise<number> {
		this.exiting = true;
		this.closeTranscript();
		this.turnAbort?.abort();
		let timer: NodeJS.Timeout | undefined;
		try {
			if (this.turnPromise) {
				this.say("stopping the turn… (ctrl-c to quit without waiting)");
				this.tui.requestRender();
				const deadline = new Promise<void>((resolve) => {
					timer = setTimeout(resolve, this.options.exitTimeoutMs ?? EXIT_TIMEOUT_MS);
				});
				await Promise.race([this.turnPromise, deadline, this.forced]);
			}
			this.stopTicker();
			this.tui.renderNow();
			await this.terminal.drainInput(1000, 50);
		} finally {
			if (timer) clearTimeout(timer);
			this.stopTicker();
			stopTui(this.tui);
		}
		this.options.share?.setSession(null);
		this.options.share?.close();
		if (this.session && !this.session.running) this.session.close();
		return code;
	}

	// Layout helpers

	private showEditor(): void {
		this.screen = "chat";
		this.box = null;
		this.slot.clear();
		this.slot.addChild(this.editor);
		this.tui.setFocus(this.editor);
		this.tui.requestRender();
	}

	/**
	 * Swaps the editor for an approval or question box; the editor keeps its draft and comes back when the returned
	 * function runs. Nothing is animated meanwhile: the box can wait for days, and every frame renders the session.
	 */
	private showApproval(box: FittedBox): () => void {
		// The question is asked in the chat, so the transcript closes for it.
		this.closeTranscript();
		this.screen = "approval";
		this.box = box;
		this.stopTicker();
		this.status.addChild(new Block("waiting for your answer", style.gray, " "));
		this.slot.clear();
		this.slot.addChild(box);
		this.tui.setFocus(box);
		this.tui.requestRender();
		return () => {
			if (!this.slot.children.includes(box)) return;
			this.stopTicker();
			if (this.running) this.startTicker();
			this.showEditor();
		};
	}

	private add(component: Component): void {
		this.chat.addChild(component);
		this.tui.requestRender();
	}

	private say(text: string): void {
		this.add(new Block(escapeControlKeepLines(text), style.gray, "  "));
	}

	private sayError(error: Pick<ErrorPayload, "code" | "message" | "hint">): void {
		this.add(new Block(formatError(error), style.red, "  "));
	}

	private renderHeader(session: Session, options: { transcript: boolean } = { transcript: true }): void {
		const resumed = options.transcript && session.turns > 0;
		this.add(
			new Block(
				`${style.bold("nexo")} ${style.gray(`session ${session.id}${session.title ? ` · ${escapeControl(oneLine(session.title, 60))}` : ""}`)}`,
			),
		);
		this.say(filesLine(session));
		this.watchLearning(session);
		if (resumed) this.renderTranscript(session.transcript());
		this.say(`${resumed ? `resumed after ${session.turns} turn${session.turns === 1 ? "" : "s"} · ` : ""}/help for commands · esc or ctrl-c stops a turn · ctrl-d quits`);
	}

	/**
	 * Learning runs in the background after each turn, so its failures are shown here: a warning in the header when the
	 * latest jobs all failed the same way, and one line the first time a job of this session fails with each error code
	 * (a broken setting fails every job; repeating it after every turn would be noise).
	 */
	private watchLearning(session: Session): void {
		const streak = session.learnFailureStreak();
		if (streak && streak.count >= LEARN_STREAK_WARN) {
			this.learnFailuresShown.add(streak.error.code);
			this.chat.addChild(new Block(learnFailureLine(streak.error, streak), style.yellow, "  "));
		}
		session.onLearnEvent = (event) => {
			if (event.type !== "job_end" || event.ok || this.learnFailuresShown.has(event.error.code)) return;
			this.learnFailuresShown.add(event.error.code);
			this.chat.addChild(new Block(learnFailureLine(event.error), style.yellow, "  "));
			this.tui.requestRender();
		};
	}

	/**
	 * Replays a resumed conversation the way it looked live: user messages, collapsed thinking, assistant text, and tool
	 * calls with ✓/✗ and their output preview. The transcript keeps no timing, so nothing shows a duration. Everything
	 * is redacted, as the live events are.
	 */
	private renderTranscript(lines: readonly TranscriptLine[]): void {
		const redact = (text: string): string => this.settings.redact(text);
		/** Calls whose result line has not been seen yet, by tool call id. */
		const open = new Map<string, ToolLine>();
		for (const line of lines) {
			if (line.type === "compaction") {
				this.say(line.summary ? "── earlier turns summarized ──" : "── conversation cleared ──");
				continue;
			}
			const message = line.message as { role?: string; content?: unknown; toolCallId?: unknown; isError?: unknown };
			if (message.role === "user") {
				this.add(new Block(escapeControlKeepLines(textOf(message.content)), style.dim, "› "));
			} else if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const block of message.content as { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }[]) {
					if (block.type === "thinking" && block.thinking?.trim()) {
						this.add(ThinkingBlock.replayed(escapeControlKeepLines(redact(block.thinking)), this.ticker, this.view));
					} else if (block.type === "text" && block.text) {
						this.add(new SafeMarkdown(escapeControlKeepLines(redact(block.text)), 0, 1, markdownTheme));
					} else if (block.type === "toolCall") {
						const name = block.name ?? "tool";
						const tool = new ToolLine(redact(toolSummary(name, block.arguments)), redact(toolSummary(name, block.arguments, Number.POSITIVE_INFINITY)), this.ticker, this.view);
						if (block.id) open.set(block.id, tool);
						else tool.finish(true, null, NO_RESULT);
						this.add(tool);
					}
				}
			} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
				open.get(message.toolCallId)?.finish(message.isError === true, null, redact(textOf(message.content)));
				open.delete(message.toolCallId);
			}
		}
		for (const tool of open.values()) tool.finish(true, null, NO_RESULT);
	}

	private refreshDefaults(): void {
		try {
			const { config } = this.settings.loadConfig();
			this.defaultModel = `${config.models.s1.provider}/${config.models.s1.id}`;
			this.defaultEffort = (config.models.s1 as { effort?: Effort }).effort ?? "";
		} catch {
			this.defaultModel = "";
			this.defaultEffort = "";
		}
	}

	/** The input is a `!` command: the editor border and the footer say so. */
	private shellMode(): boolean {
		return this.screen === "chat" && this.session !== null && this.editor.getText().trimStart().startsWith("!");
	}

	private footerText(): string {
		const session = this.session;
		if (!session) return style.gray(this.screen === "settings" ? "nexo · setup" : "nexo · opening…");
		if (this.shellMode()) return shellBorder(`! shell mode · output goes to the model with your next message · ${escapeControl(session.shellDir)}`);
		// During a turn: the model the root run is on now (its start model, then S2 once an escalation applies).
		const live = this.running ? this.liveModel : null;
		const last = session.lastModel;
		const model = live?.model ?? session.modelOverride ?? (last ? `${last.provider}/${last.id}` : this.defaultModel || "model ?");
		const effort = live?.effort ?? session.effort ?? last?.effort ?? (this.defaultEffort || "default effort");
		const turn = this.running ? this.turnCost : this.lastTurnCost;
		const spent = session.costUsd + (this.running ? this.turnCost : 0);
		const fraction = session.contextFraction;
		const ctx = fraction === null ? "ctx –" : `ctx ${Math.round(fraction * 100)}%`;
		const score = !this.running && this.lastScore ? [this.lastScore] : [];
		// Credit-billed providers (Kiro) have no dollar price: their usage shows next to the dollars the other calls cost.
		const sessionCredits = session.credits + (this.running ? this.turnCredits : 0);
		const credit = sessionCredits > 0 ? [`${credits(sessionCredits)} credits`] : [];
		const parts = [
			escapeControl(model),
			escapeControl(effort),
			...(session.allowAll ? ["allow-all"] : session.autoApprove ? ["auto"] : []),
			`turn ${usd(turn)}`,
			...score,
			`session ${usd(spent)}/${usd(session.budgetUsd)}`,
			...credit,
			ctx,
			// Shown while nexo remote shares this session with the phone.
			...(this.options.share?.linked ? ["phone"] : []),
		];
		return style.gray(parts.join(" · ")) + (this.running ? style.cyan(" · running…") : "");
	}

	// Input

	private onKey(data: string): { consume: boolean } | undefined {
		// The kitty keyboard protocol also reports key releases; only presses count (the editor drops releases itself).
		if (isKeyRelease(data)) return undefined;
		if (this.exiting) {
			if (matchesKey(data, "ctrl+c")) this.resolveForce();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+c")) {
			if (this.running) {
				this.restoreQueueToEditor();
				this.turnAbort?.abort();
				return { consume: true };
			}
			if (this.screen !== "chat" || !this.session) return undefined;
			const now = this.now();
			if (now - this.lastCtrlC <= DOUBLE_CTRL_C_MS && this.editor.getText() === "") {
				this.requestExit();
			} else {
				this.editor.setText("");
				this.lastCtrlC = now;
				this.tui.requestRender();
			}
			return { consume: true };
		}
		if (matchesKey(data, "escape") && this.running && this.screen === "chat" && !this.editor.isShowingAutocomplete()) {
			this.restoreQueueToEditor();
			this.turnAbort?.abort();
			return { consume: true };
		}
		if (matchesKey(data, "escape") && !this.running && this.screen === "chat" && this.session && !this.editor.isShowingAutocomplete()) {
			// Idle prompt, like Claude Code: a second Esc clears the draft but saves it to history, so Up brings it back.
			const text = this.editor.getText();
			const now = this.now();
			if (text.trim() !== "" && now - this.lastEscape <= DOUBLE_ESC_MS) {
				// Saved to disk too, so a draft cleared by mistake is still recoverable after a restart.
				this.remember(text.trim());
				this.editor.setText("");
				this.lastEscape = Number.NEGATIVE_INFINITY;
				this.tui.requestRender();
				return { consume: true };
			}
			this.lastEscape = text.trim() !== "" ? now : Number.NEGATIVE_INFINITY;
			return undefined;
		}
		if (matchesKey(data, "ctrl+o") && this.screen === "chat") {
			if (isKeyRepeat(data)) return { consume: true };
			this.openTranscript();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+v") && this.screen === "chat" && this.session) {
			if (isKeyRepeat(data)) return { consume: true };
			this.pasteClipboardImage();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+d") && this.screen === "chat" && this.session && !this.running && this.editor.getText() === "") {
			this.requestExit();
			return { consume: true };
		}
		if (matchesKey(data, "enter") && this.screen === "chat" && this.editor.isShowingAutocomplete() && /^\/\S+\s/.test(this.editor.getText())) {
			// The editor only accepts an argument completion on Enter; press Enter again once it has, so `/effort high⏎` submits.
			queueMicrotask(() => {
				if (!this.editor.isShowingAutocomplete()) this.editor.handleInput(data);
			});
		}
		return undefined;
	}

	/** A file dragged into the terminal arrives as its path: an image path becomes an `[Image #n]` attachment. */
	private onEditorChange(text: string): void {
		if (this.replacingPaths || !/\.(png|jpe?g|gif|webp)\b/i.test(text)) return;
		// Replace in the expanded text: setText drops the editor's collapsed-paste markers, so their content is kept inline.
		const replaced = this.images.replaceDroppedPaths(this.editor.getExpandedText());
		if (!replaced) return;
		if (replaced.attached.length > 0) {
			this.replacingPaths = true;
			try {
				this.editor.setText(replaced.text);
			} finally {
				this.replacingPaths = false;
			}
		}
		for (const path of replaced.failed) this.say(`could not attach ${path}`);
		this.tui.requestRender();
	}

	/** ctrl+v: attaches the image on the clipboard (a screenshot) at the cursor. */
	private pasteClipboardImage(): void {
		const bytes = readClipboardImage();
		if (!bytes) {
			this.say(process.platform === "darwin" || process.platform === "linux" ? "no image on the clipboard" : "pasting images from the clipboard is not supported here; drag the file in instead");
			return;
		}
		try {
			this.editor.insertTextAtCursor(this.images.attachBytes(bytes, "clipboard image"));
		} catch (error) {
			this.say(`could not attach the clipboard image: ${error instanceof Error ? error.message : String(error)}`);
		}
		this.tui.requestRender();
	}

	private onSubmit(raw: string): void {
		const text = raw.trim();
		if (!text || !this.session) return;
		// Before slash/shell/turn dispatch, so commands and `!` lines are recalled with Up as well as plain messages.
		this.remember(text);
		const command = parseSlashCommand(text);
		// `/<skill> …` is a turn (the session pins the skill), so it queues and runs like any message.
		if (command && !isSkillCommand(command.name, this.session.skills())) {
			this.runCommand(command.name, command.args);
			return;
		}
		if (text.startsWith("!") && !text.slice(1).trim()) {
			this.say("Type a command after !, e.g. !git status");
			return;
		}
		if (this.running) {
			// Plain text goes into the running turn at its next step; `!` commands and anything typed during a command wait.
			// A skill command waits for its own turn: steering would drop the skill pin.
			const { images, labels } = this.images.resolve(text);
			const steered = !this.runningShell && !text.startsWith("!") && !text.startsWith("/") && this.session.steer(withImageLabels(text, labels), images);
			this.queued.push({ id: this.nextQueueId(), text, steered, source: "terminal" });
			this.queueChanged();
			this.say(`queued (${this.queued.length}) · ${steered ? "sent to the agent at its next step" : `sent when the ${this.runningShell ? "command" : "turn"} ends`}`);
			return;
		}
		this.dispatch(text);
	}

	/** Seeds the editor's up-arrow history from earlier runs. A history file that cannot be read is reported, not fatal. */
	private loadPromptHistory(cwd: string): void {
		const history = this.options.promptHistory;
		if (!history) return;
		try {
			for (const text of history.recent(cwd)) this.editor.addToHistory(text);
		} catch (error) {
			this.sayError(toErrorPayload(error));
		}
	}

	/** Adds a prompt to the editor's history and the saved history; a failed save is reported once per process. */
	private remember(text: string): void {
		this.editor.addToHistory(text);
		const session = this.session;
		if (!this.options.promptHistory || !session) return;
		try {
			this.options.promptHistory.record({ text, cwd: session.cwd, sessionId: session.id });
		} catch (error) {
			if (this.historySaveFailed) return;
			this.historySaveFailed = true;
			this.sayError(toErrorPayload(error));
		}
	}

	/** Tells nexo remote what waits behind the running turn, so the phone shows the same queue. */
	private queueChanged(): void {
		this.options.share?.queueChanged(this.queued.map((q) => ({ id: q.id, text: q.text, steered: q.steered, source: q.source })));
	}

	private nextQueueId(): string {
		this.queueSeq += 1;
		return `q${this.queueSeq}`;
	}

	/** Starts a `!` command or a turn for one message, whether typed just now, sent from the phone or taken from the queue. */
	private dispatch(text: string, source: ShareSource = "terminal"): void {
		const session = this.session;
		if (!session) return;
		let work: Promise<void>;
		if (text.startsWith("!")) {
			const shell = text.slice(1).trim();
			this.add(new Block(escapeControlKeepLines(shell), style.dim, "! "));
			work = this.runShell(session, shell);
		} else {
			this.add(new Block(escapeControlKeepLines(text), style.dim, "› "));
			work = this.runTurn(session, text, source);
		}
		// A queued follow-up starts from inside the previous work, so only clear the promise if it is still ours.
		const tracked = work.finally(() => {
			if (this.turnPromise === tracked) this.turnPromise = null;
		});
		this.turnPromise = tracked;
	}

	/** Puts the queued messages back in the editor, ahead of any draft, so an interrupt never starts another turn on its own. */
	private restoreQueueToEditor(): void {
		if (this.queued.length === 0) return;
		const draft = this.editor.getText();
		this.session?.clearSteering();
		this.editor.setText([...this.queued.map((q) => q.text), draft].filter(Boolean).join("\n\n"));
		this.queued = [];
		this.queueChanged();
		this.tui.requestRender();
	}

	/** After a turn or command ends: sends the next queued message if it went fine, otherwise hands the queue back to the editor. */
	private drainQueue(ok: boolean): void {
		if (this.exiting || this.running || this.queued.length === 0) return;
		// Steered messages the turn never took (it stopped first) run as later turns instead.
		for (const q of this.queued) q.steered = false;
		if (ok) {
			const next = this.queued.shift() as { text: string; source: ShareSource };
			this.queueChanged();
			this.dispatch(next.text, next.source);
		} else {
			const count = this.queued.length;
			this.restoreQueueToEditor();
			this.say(`${count} queued ${count === 1 ? "message" : "messages"} moved back to the editor`);
		}
		this.tui.requestRender();
	}

	// Turns

	private async runTurn(session: Session, text: string, source: ShareSource = "terminal"): Promise<void> {
		if (session.continuesOnS2) this.say("continuing on s2 — the previous turn stopped on it before finishing");
		const abort = new AbortController();
		this.turnAbort = abort;
		this.running = true;
		this.turnCost = 0;
		this.turnCredits = 0;
		this.lastScore = null;
		this.currentText = null;
		this.tools.clear();
		this.subagents.clear();
		this.subagentThinking.clear();
		this.startTicker();
		this.phoneReturned = [];
		const shared = this.options.share?.turnStarted(text, source);
		let result: RunResult | null = null;
		try {
			const { images, labels } = this.images.resolve(text);
			// The phone hears each event before the chat reacts to it: when a steered message is taken, nexo remote must see
			// the event while the message is still in its copy of the queue, or it cannot tell who sent it.
			const onEvent = (event: EngineEvent): void => {
				shared?.onEvent(event);
				this.onEvent(event);
			};
			result = await session.turn(withImageLabels(text, labels), { signal: abort.signal, onEvent, ...(images.length > 0 ? { images } : {}) });
		} catch (error) {
			this.sayError(toErrorPayload(error));
		} finally {
			this.running = false;
			this.liveModel = null;
			this.turnAbort = null;
			this.stopTicker();
			for (const line of this.tools.values()) line.interrupt();
			for (const line of this.subagents.values()) line.interrupt();
			this.flushLive();
			this.endThinking();
			this.endText();
		}
		shared?.ended(result, this.phoneReturned);
		this.phoneReturned = [];
		if (result) {
			this.lastTurnCost = result.costUsd;
			this.lastTurnCredits = result.credits ?? 0;
			this.lastTurnApprovalCost = result.approvalCostUsd ?? 0;
			this.lastScore = scoreSummary(result);
			if (result.status === "aborted") this.say("interrupted");
			else if (result.error) this.sayError(result.error);
			else if (result.status !== "succeeded") this.say(`turn ended: ${result.status}`);
		}
		this.tui.requestRender();
		this.drainQueue(result !== null && result.status === "succeeded" && !result.error);
	}

	/** Runs a `!` command like a turn (esc and ctrl-c stop it), then shows its output and how it ended. */
	private async runShell(session: Session, command: string): Promise<void> {
		const abort = new AbortController();
		this.turnAbort = abort;
		this.running = true;
		this.runningShell = true;
		this.startTicker();
		let ok = false;
		try {
			const result = await session.shell(command, { signal: abort.signal });
			const lines = result.output.replace(/\n$/, "").split("\n");
			const hidden = lines.length - SHELL_SCREEN_LINES;
			const shown = hidden > 0 ? [`… ${hidden} earlier lines not shown`, ...lines.slice(-SHELL_SCREEN_LINES)] : lines;
			if (result.output) this.add(new Block(escapeControlKeepLines(shown.join("\n")), (t) => t, "  "));
			const ending = { exited: `exit code ${result.exitCode}`, timeout: "timed out", aborted: "stopped", failed: "failed to start" }[result.ended];
			this.say(`${ending}${result.truncated ? " · output truncated" : ""}`);
			ok = result.ended === "exited";
		} catch (error) {
			this.sayError(toErrorPayload(error));
		} finally {
			this.running = false;
			this.runningShell = false;
			this.turnAbort = null;
			this.stopTicker();
		}
		this.tui.requestRender();
		this.drainQueue(ok);
	}

	private onEvent(event: EngineEvent): void {
		// Any other event of the root run ends its thinking block: the model answered, called a tool, or its call ended.
		if (event.depth === 0 && event.type !== "thinking_delta") this.endThinking();
		switch (event.type) {
			case "thinking_delta": {
				if (event.depth !== 0) {
					// The subagent's row shows its latest thinking line. Whole lines are kept so redaction sees each secret entire.
					const tail = `${this.subagentThinking.get(event.runId) ?? ""}${event.delta}`.split("\n").slice(-2).join("\n");
					this.subagentThinking.set(event.runId, tail);
					const latest = this.settings.redact(tail).split("\n").filter((l) => l.trim() !== "").pop() ?? "";
					this.subagents.get(event.runId)?.thought(escapeControl(oneLine(latest.replace(/\*\*/g, ""), 160)));
					return;
				}
				if (!this.currentThinking) {
					// The answer after the thinking streams into a new block below it.
					this.endText();
					const component = new ThinkingBlock(this.ticker, this.view);
					this.currentThinking = { component, text: "" };
					this.chat.addChild(component);
					this.chat.setLive(component, true);
				}
				this.currentThinking.text += event.delta;
				this.currentThinking.component.setText(escapeControlKeepLines(this.settings.redact(this.currentThinking.text)));
				break;
			}
			case "steer_injected": {
				if (event.depth !== 0) return;
				const i = this.queued.findIndex((q) => q.steered);
				if (i >= 0) {
					this.queued.splice(i, 1);
					this.queueChanged();
				}
				// The reply to it streams into a new block below the message.
				this.endText();
				this.chat.addChild(new Block(escapeControlKeepLines(event.text), style.dim, "› "));
				break;
			}
			case "text_delta": {
				if (event.depth !== 0) return;
				if (!this.currentText) {
					const component = new StreamingMarkdown(markdownTheme);
					this.currentText = { component, text: "" };
					this.chat.addChild(component);
					this.chat.setLive(component, true);
				}
				this.currentText.text += event.delta;
				this.currentText.component.setText(escapeControlKeepLines(this.settings.redact(this.currentText.text)));
				break;
			}
			case "tool_start": {
				if (event.depth !== 0) {
					this.subagentThinking.delete(event.runId);
					this.subagents.get(event.runId)?.toolStarted(toolSummary(event.toolName, event.args, 50));
					return;
				}
				this.endText();
				const line = new ToolLine(toolSummary(event.toolName, event.args), toolSummary(event.toolName, event.args, Number.POSITIVE_INFINITY), this.ticker, this.view);
				this.tools.set(event.toolCallId, line);
				this.livePanel.add(line);
				break;
			}
			case "tool_end": {
				if (event.depth !== 0) {
					this.subagents.get(event.runId)?.toolEnded();
					return;
				}
				this.tools.get(event.toolCallId)?.finish(event.isError, event.durationMs, event.output);
				this.tools.delete(event.toolCallId);
				if (!this.livePanel.anyRunning) this.flushLive();
				break;
			}
			case "run_start": {
				if (event.depth === 0) {
					this.liveModel = { model: event.model, effort: event.effort };
					return;
				}
				const line = new SubagentLine(escapeControl(oneLine(event.instruction, 60)), event.depth, this.ticker, escapeControl(`${event.taskId ?? event.runId.slice(-6)} · ${event.model}`));
				this.subagents.set(event.runId, line);
				this.livePanel.add(line);
				break;
			}
			case "run_end": {
				if (event.depth === 0) return;
				this.subagents.get(event.runId)?.finish(event.status, event.costUsd, event.error ? escapeControl(`${event.error.code}: ${oneLine(event.error.message, 120)}`) : "");
				this.subagents.delete(event.runId);
				this.subagentThinking.delete(event.runId);
				if (!this.livePanel.anyRunning) this.flushLive();
				break;
			}
			case "llm_end":
				this.turnCost += event.costUsd;
				this.turnCredits += event.credits ?? 0;
				break;
			case "escalation": {
				if (event.depth !== 0) return;
				this.endText();
				if (event.applied) this.liveModel = { model: event.model, effort: event.effort };
				const why = `${event.trigger}: ${escapeControl(oneLine(event.reason, 120))}`;
				this.chat.addChild(
					event.applied
						? new Block(`↑ escalated to ${escapeControl(event.model)} — ${why}`, style.yellow, "  ")
						: new Block(`escalation suppressed (${escapeControl(event.blockedBy ?? "?")}) — ${why}`, style.gray, "  "),
				);
				break;
			}
			case "approval": {
				// A subagent's approvals update its own row (latest reason only) so parallel subagents don't flood the chat.
				if (event.depth > 0) {
					this.subagents.get(event.runId)?.approved(escapeControl(oneLine(event.reason, 160)));
					break;
				}
				// The reason shows under its call, which waits in the live panel; without one it goes into the chat.
				const reason = escapeControl(oneLine(event.reason, 160));
				const tool = this.tools.get(event.toolCallId);
				if (tool) tool.approved(reason);
				else this.chat.addChild(new Block(`auto-allowed: ${reason}`, style.gray, "    "));
				break;
			}
			case "escalation_failed": {
				if (event.depth !== 0) return;
				this.endText();
				this.liveModel = { model: event.model, effort: event.effort };
				const error = `[${escapeControl(oneLine(event.error.code, 40))}] ${escapeControl(oneLine(event.error.message, 120))}`;
				this.chat.addChild(new Block(`✗ s2 continuation failed ${error}; kept the previous answer`, style.red, "  "));
				break;
			}
			case "score": {
				if (event.depth !== 0) return;
				this.endText();
				this.chat.addChild(new Block(`score ${escapeControl(oneLine(event.scorer, 60))}: ${scoreVerdict(event)}`, style.gray, "  "));
				break;
			}
			case "loop_extended": {
				this.endText();
				const who = event.by === "user" ? "you allowed" : "the decision model allowed";
				this.chat.addChild(new Block(`tool-call cap reached after ${event.calls} calls; ${who} more (new cap ${event.limit})${event.by === "decider" && event.reason ? ` — ${escapeControl(oneLine(event.reason, 160))}` : ""}`, style.gray, "  "));
				break;
			}
			case "loop_guard": {
				this.endText();
				const what =
					event.kind === "max_tool_calls"
						? `tool-call cap reached (${event.limit} calls); the agent was asked to clean up and report`
						: `blocked ${escapeControl(oneLine(event.toolName, 40))}: ${event.count} identical calls in a row (loop.repeatLimit ${event.limit})`;
				this.chat.addChild(new Block(`⚠ ${what}`, style.yellow, "  "));
				break;
			}
			case "context_trim":
				if (event.depth !== 0) return;
				this.endText();
				this.chat.addChild(new Block(`context nearly full: cleared ${event.cleared} old tool outputs (~${event.tokensBefore} → ~${event.tokensAfter} tokens)`, style.gray, "  "));
				break;
			case "compaction_start":
				this.endText();
				this.chat.addChild(new Block("compacting earlier turns…", style.gray, "  "));
				break;
			case "compaction_end":
				this.chat.addChild(
					new Block(event.ok ? `earlier turns compacted (${usd(event.costUsd)})` : "compaction failed; continuing with the full history", style.gray, "  "),
				);
				break;
		}
		this.tui.requestRender();
	}

	/** Stops the root run's thinking clock; its block stays in the chat as one `thought for …` line. */
	private endThinking(): void {
		const block = this.currentThinking?.component;
		if (!block) return;
		block.finish();
		this.chat.setLive(block, false);
		this.currentThinking = null;
	}

	/** Ends the streaming answer: a table it was writing is drawn, and later text starts a new block. */
	private endText(): void {
		const text = this.currentText?.component;
		if (!text) return;
		text.finish();
		this.chat.setLive(text, false);
		this.currentText = null;
	}

	/** Moves the finished step (tool calls and subagents) from the live panel into the chat, where its rows stay frozen. */
	private flushLive(): void {
		for (const row of this.livePanel.takeAll()) this.chat.addChild(row);
	}

	// The ctrl+o transcript

	/**
	 * Shows the whole session on the alternate screen with every thinking block and tool output expanded, scrollable and
	 * following new output while a turn runs. The chat's TUI stops meanwhile, so the main screen and its scrollback stay
	 * exactly as they were; closing switches back without redrawing them.
	 */
	private openTranscript(): void {
		if (this.transcript) return;
		const pager = new TuiAltScreen(this.terminal, undefined, this.options.logDirectory);
		const root = new SafeContainer();
		root.addChild(this.chat);
		root.addChild({ render: (width) => this.livePanel.renderAll(width), invalidate: () => {} });
		root.addChild(new DynamicLine(() => ""));
		root.addChild(
			new DynamicLine(() =>
				style.gray(`── transcript${this.running ? " · nexo is working" : ""} · esc, q or ctrl+o back to the chat · ↑↓ pgup pgdn or the mouse wheel to scroll ──`),
			),
		);
		pager.addChild(root);
		pager.addInputListener((data) => this.onTranscriptKey(pager, data));
		this.view.verbose = true;
		this.tui.stop({ preserveScreen: true });
		this.transcript = pager;
		this.tui.follower = pager;
		startTui(pager);
	}

	/** Back to the chat, which the terminal restores as it was; only what changed meanwhile is drawn. */
	private closeTranscript(): void {
		const pager = this.transcript;
		if (!pager) return;
		this.transcript = null;
		this.tui.follower = null;
		stopTui(pager, { preserveScreen: true });
		this.view.verbose = false;
		this.tui.start();
		// Render requests made while it was stopped leave pi-tui's pending flag set; renderNow clears it.
		this.tui.renderNow();
	}

	/** Keys the transcript's own scrolling (page keys, wheel, search) leaves over. */
	private onTranscriptKey(pager: TuiAltScreen, data: string): { consume: boolean } | undefined {
		if (isKeyRelease(data)) return undefined;
		// While its search box has focus, typed keys are the search's.
		if (pager.getFocusedComponent()) return undefined;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+o") || matchesKey(data, "ctrl+c") || data === "q") {
			if (!isKeyRepeat(data)) this.closeTranscript();
		} else if (matchesKey(data, "up")) pager.scrollBy(-1);
		else if (matchesKey(data, "down")) pager.scrollBy(1);
		else if (matchesKey(data, "home")) pager.scrollToTop();
		else if (matchesKey(data, "end")) pager.scrollToBottom();
		return { consume: true };
	}

	private startTicker(): void {
		this.stopTicker();
		this.loader = new Loader(this.tui, style.cyan, style.gray, "working… (esc to stop)");
		this.status.addChild(this.loader);
		this.tickTimer = setInterval(() => {
			this.ticker.frame++;
			this.tui.requestRender();
		}, TICK_MS);
	}

	private stopTicker(): void {
		if (this.tickTimer) clearInterval(this.tickTimer);
		this.tickTimer = null;
		this.loader?.stop();
		this.loader = null;
		this.status.clear();
	}

	// Slash commands

	private runCommand(name: string, args: string): void {
		const session = this.session;
		if (!session) return;
		const idleOnly = !["help", "cost", "sessions", "exit"].includes(name);
		if (idleOnly && this.running && SLASH_COMMANDS.some((c) => c.name === name)) {
			this.say(`A turn is running — press esc to stop it before /${name}`);
			return;
		}
		try {
			switch (name) {
				case "help":
					{
						const skills = skillSlashCommands(session.skills()).map((c) => `/${c.name}`);
						const skillLine = skills.length > 0 ? `\n\nskills (/<name> [instruction] runs a turn with that skill): ${skills.join(" ")}` : "";
						this.say(`${helpText()}${skillLine}\n\n${filesLine(session)}`);
					}
					break;
				case "done":
					session.review("done");
					this.say("marked the last turn done");
					break;
				case "notdone":
					session.review("not_done", args || undefined);
					this.say(`marked the last turn not done${args ? " with your comment" : ""}`);
					break;
				case "cost":
					this.say(
						`session ${usd(session.costUsd)} of ${usd(session.budgetUsd)} (${usd(session.remainingUsd)} left) · last turn ${usd(this.lastTurnCost)}${this.lastTurnApprovalCost > 0 ? ` (+ ${usd(this.lastTurnApprovalCost)} approvals, not budgeted)` : ""} · ${session.turns} turn${session.turns === 1 ? "" : "s"}${session.credits > 0 ? ` · ${credits(session.credits)} plan credits (last turn ${credits(this.lastTurnCredits)}); credit-billed calls have no dollar price` : ""}`,
					);
					break;
				case "budget": {
					const value = args.replace(/^\$/, "");
					session.setBudget(value === "" ? Number.NaN : Number(value));
					this.say(`session budget set to ${usd(session.budgetUsd)}`);
					break;
				}
				case "model":
					if (!args) this.say(`model: ${escapeControl(session.model ?? `${this.defaultModel} (default)`)}`);
					else {
						session.setModel(args === "default" ? null : args);
						this.say(session.model ? `model set to ${escapeControl(session.model)} for this session` : "model override cleared");
					}
					break;
				case "effort":
					if (!args) this.say(`effort: ${escapeControl(session.effort ?? `${this.defaultEffort || "default"} (default)`)}`);
					else {
						session.setEffort(args === "default" ? null : (args as Effort));
						this.say(session.effort ? `effort set to ${session.effort} for this session` : "effort override cleared");
					}
					break;
				case "auto": {
					if (!args) {
						const source = session.autoApproveOverride === null ? "tools.autoApprove" : "/auto for this session";
						this.say(`auto mode: ${session.autoApprove ? "on" : "off"} (${source})`);
					} else if (args === "on" || args === "off" || args === "default") {
						session.setAutoApprove(args === "default" ? null : args === "on");
						this.say(`auto mode ${session.autoApprove ? "on" : "off"}${args === "default" ? " (following tools.autoApprove)" : " for this session"}`);
					} else {
						this.sayError({ code: "INVALID_REQUEST", message: `Unknown /auto argument "${escapeControl(oneLine(args, 40))}"`, hint: "Use on, off or default" });
					}
					break;
				}
				case "allow-all": {
					if (!args) {
						this.say(`allow-all mode: ${session.allowAll ? "on" : "off"}`);
					} else if (args === "on" || args === "off") {
						session.setAllowAll(args === "on");
						this.say(`allow-all mode ${session.allowAll ? "on" : "off"} for this session`);
					} else {
						this.sayError({ code: "INVALID_REQUEST", message: `Unknown /allow-all argument "${escapeControl(oneLine(args, 40))}"`, hint: "Use on or off" });
					}
					break;
				}
				case "permissions": {
					if (!args) {
						const rules = session.sessionRules;
						this.say(
							rules.length === 0
								? "no session rules (pick “Always allow” in an approval box to add one)"
								: rules.map((r, i) => `${i + 1}. ${r.kind === "prefix" ? `${escapeControl(r.tool)} ` : ""}${describeSessionRule(r)}`).join("\n"),
						);
					} else if (args === "clear") {
						this.say(`removed ${session.clearSessionRules()} session rule(s)`);
					} else {
						const match = /^remove\s+(\d+)$/.exec(args);
						if (!match) this.sayError({ code: "INVALID_REQUEST", message: `Unknown /permissions argument "${escapeControl(oneLine(args, 40))}"`, hint: "Use /permissions, /permissions remove <n> or /permissions clear" });
						else {
							try {
								this.say(`removed ${describeSessionRule(session.removeSessionRule(Number(match[1])))}`);
							} catch (error) {
								this.sayError(toErrorPayload(error));
							}
						}
					}
					break;
				}
				case "compact":
					session.compact();
					this.say("older turns will be summarized at the start of the next turn");
					break;
				case "clear":
					session.clear();
					// A forced render after emptying the chat clears the screen and scrollback, then draws only what follows.
					this.chat.clear();
					this.renderHeader(session, { transcript: false });
					this.say("── conversation cleared ── (same session; earlier turns stay in its history)");
					this.tui.requestRender(true);
					break;
				case "queue": {
					const items = reviewQueue(this.options.db, { limit: 10 });
					this.say(
						items.length === 0
							? "no unreviewed runs in the last 7 days"
							: items.map((i) => `${i.runId.slice(-6)} ${i.failureMode} ${i.score === null ? "–" : i.score.toFixed(2)} ${escapeControl(i.instruction)}`).join("\n"),
					);
					break;
				}
				case "sessions":
					this.say(this.sessionsText(session));
					break;
				case "resume":
					this.resume(session, args);
					break;
				case "settings":
					void this.openSettings("settings").then(() => {
						this.refreshDefaults();
						try {
							session.refreshConfig();
						} catch (error) {
							this.sayError(toErrorPayload(error));
						}
						this.tui.requestRender();
						this.say("settings closed; changes apply to this session from its next turn and to sessions opened later");
					});
					break;
				case "exit":
					this.requestExit();
					break;
				default:
					this.sayError({ code: "INVALID_REQUEST", message: `Unknown command /${name}`, hint: "Type /help for the list" });
			}
		} catch (error) {
			this.sayError(toErrorPayload(error));
		}
		this.tui.requestRender();
	}

	/** `/resume <id>` switches directly; `/resume` shows a picker of the other recent sessions. */
	private resume(current: Session, args: string): void {
		if (!this.options.resumeSession) {
			this.sayError({ code: "INVALID_REQUEST", message: "/resume is not available here", hint: "Start nexo with --resume <id>" });
			return;
		}
		const all = args.trim() === "--all";
		if (args && !all) {
			this.switchTo(current, args);
			return;
		}
		const rows: SessionChoice[] = listSessions(this.options.db, { limit: 50, ...(all ? {} : { underDir: projectRoots(current.cwd) }) }).filter((r) => r.id !== current.id);
		if (rows.length === 0) {
			this.say(all ? "no other sessions to resume" : "no other sessions in this project (try /resume --all)");
			return;
		}
		this.screen = "picker";
		const picker = createSessionPickerScreen({
			sessions: rows,
			now: this.now(),
			rows: () => this.terminal.rows,
			onPick: (id) => {
				this.showEditor();
				this.switchTo(current, id);
			},
			onCancel: () => this.showEditor(),
		});
		this.slot.clear();
		this.slot.addChild(picker);
		this.tui.setFocus(picker);
		this.tui.requestRender();
	}

	// The phone, through nexo remote

	/** A message from the phone: a turn, a steer or a queued message, as if typed here. Commands and `!` lines stay in the terminal. */
	private submitFromPhone(raw: string): "started" | "steered" | "queued" {
		const text = raw.trim();
		const session = this.session;
		if (!session || this.exiting) throw new NexoError({ code: "CONFLICT", message: "The terminal chat has no session open", hint: "Go back to the session list" });
		if (!text) throw new NexoError({ code: "INVALID_REQUEST", message: "The message is empty" });
		const command = parseSlashCommand(text);
		if (text.startsWith("!") || (command && !isSkillCommand(command.name, session.skills()))) {
			throw new NexoError({ code: "INVALID_REQUEST", message: "Commands and ! lines run from the terminal only", hint: "Type them in the terminal, or send a plain message" });
		}
		if (this.running) {
			const steered = !this.runningShell && !text.startsWith("/") && session.steer(text);
			this.queued.push({ id: this.nextQueueId(), text, steered, source: "phone" });
			this.queueChanged();
			this.say(`from your phone · queued (${this.queued.length}) · ${steered ? "sent to the agent at its next step" : `sent when the ${this.runningShell ? "command" : "turn"} ends`}`);
			this.tui.requestRender();
			return steered ? "steered" : "queued";
		}
		this.dispatch(text, "phone");
		this.say("from your phone");
		this.tui.requestRender();
		return "started";
	}

	/** Stop on the phone: the waiting messages go to the phone instead of this editor, then the turn stops. */
	private stopFromPhone(): { stopped: boolean; returned: string[] } {
		if (!this.running || !this.turnAbort) return { stopped: false, returned: [] };
		const returned = this.queued.map((q) => q.text);
		this.queued = [];
		this.session?.clearSteering();
		this.queueChanged();
		this.phoneReturned = returned;
		this.turnAbort.abort();
		const moved = returned.length > 0 ? ` · ${returned.length} queued ${returned.length === 1 ? "message" : "messages"} moved to your phone` : "";
		this.say(`stopped from your phone${moved}`);
		this.tui.requestRender();
		return { stopped: true, returned };
	}

	private removeQueuedFromPhone(itemId: string): boolean {
		const index = this.queued.findIndex((q) => q.id === itemId);
		if (index < 0) return false;
		const [removed] = this.queued.splice(index, 1);
		const session = this.session;
		if (removed?.steered && session) {
			// Steering has no remove: clear it and steer the others again, in order.
			session.clearSteering();
			for (const q of this.queued) if (q.steered) q.steered = session.steer(q.text);
		}
		this.queueChanged();
		this.tui.requestRender();
		return true;
	}

	/** /resume of a session nexo remote has open for the phone: it lets go (once a running turn ends), then it opens here. */
	private async moveFromPhone(current: Session, id: string): Promise<void> {
		const share = this.options.share;
		if (!share) return;
		this.say("moving this session from your phone…");
		this.tui.requestRender();
		let released = false;
		try {
			released = await share.take(id, () => {
				this.say("a turn from your phone is still running; the session opens here when it ends");
				this.tui.requestRender();
			});
		} catch (error) {
			this.sayError(toErrorPayload(error));
		}
		if (this.exiting || this.session !== current) return;
		if (!released) {
			this.sayError({ code: "CONFLICT", message: "nexo remote did not let go of the session", hint: "Leave it on the phone, or wait 2 minutes after the phone leaves it" });
			this.tui.requestRender();
			return;
		}
		this.switchTo(current, id, true);
		if (this.session?.id === id) this.say("moved from your phone · it stays shared with the phone");
		this.tui.requestRender();
	}

	/** Opens the target first and closes the current session only once that worked, so a failed resume changes nothing. */
	private switchTo(current: Session, id: string, moved = false): void {
		const open = this.options.resumeSession;
		if (!open) return;
		if (id === current.id) {
			this.say("already in that session");
			return;
		}
		let next: Session;
		try {
			if (!getSessionRow(this.options.db, id)) throw sessionNotFound(id);
			next = open(id, this.prompter);
		} catch (error) {
			const payload = toErrorPayload(error);
			// Open on the phone: nexo remote hands it over instead of the resume failing.
			if (!moved && this.options.share && payload.code === "CONFLICT" && (payload.context as { openIn?: unknown } | undefined)?.openIn === "phone") {
				void this.moveFromPhone(current, id);
				return;
			}
			this.sayError(payload);
			this.tui.requestRender();
			return;
		}
		try {
			current.close();
		} catch (error) {
			next.close();
			this.sayError(toErrorPayload(error));
			this.tui.requestRender();
			return;
		}
		// The editor's up-arrow history is deliberately not reloaded here: it belongs to the project nexo was started in.
		this.session = next;
		this.options.share?.setSession(next);
		this.turnCost = 0;
		this.turnCredits = 0;
		this.lastTurnCost = 0;
		this.lastTurnApprovalCost = 0;
		this.lastScore = null;
		this.currentText = null;
		this.currentThinking = null;
		this.subagentThinking.clear();
		this.liveModel = null;
		this.tools.clear();
		this.subagents.clear();
		this.livePanel.clear();
		this.editor.setAutocompleteProvider(createAutocompleteProvider([...SLASH_COMMANDS, ...skillSlashCommands(next.skills())], next.cwd));
		this.chat.clear();
		// The footer's default model is the one the resumed session opened with.
		this.refreshDefaults();
		this.renderHeader(next);
		this.tui.requestRender(true);
	}

	private sessionsText(current: Session): string {
		const rows = listSessions(this.options.db, { limit: 10 });
		if (rows.length === 0) return "no sessions yet";
		const lines = rows.map((r) => {
			const mark = r.id === current.id ? "*" : " ";
			const title = r.title ? escapeControl(oneLine(r.title, 40)) : "(untitled)";
			return `${mark} ${r.id}  ${title}  ${r.turns} turn${r.turns === 1 ? "" : "s"}  ${usd(r.costUsd)}  ${r.updatedAt.slice(0, 16).replace("T", " ")}`;
		});
		lines.push("resume one later with: nexo --resume <id>");
		return lines.join("\n");
	}

	// Settings

	private openSettings(mode: SettingsScreenMode): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			this.screen = "settings";
			const screen = new SettingsScreen({
				settings: this.settings,
				mode,
				rows: () => this.terminal.rows,
				requestRender: () => this.tui.requestRender(),
				onClose: (completed) => {
					if (this.session) this.showEditor();
					else {
						this.slot.clear();
						this.screen = "chat";
					}
					resolve(completed);
				},
			});
			this.slot.clear();
			this.slot.addChild(screen);
			this.tui.setFocus(screen);
			this.tui.requestRender();
			void this.exitRequested.then(() => resolve(false));
		});
	}
}

/**
 * Runs an interactive session in the terminal until the user quits. Returns the exit code: 0 after a normal exit, 1
 * when first-run setup was cancelled. The terminal is restored and the session closed before it returns. Errors
 * thrown by `openSession` are rethrown after the terminal is restored.
 */
export function runInteractive(options: InteractiveOptions): Promise<number> {
	return new InteractiveApp(options).run();
}

export interface SettingsScreenRunOptions {
	settings: Settings;
	terminal?: Terminal;
	/** "settings" (default): the full settings screen; "setup": the first-run model and key steps. */
	mode?: SettingsScreenMode;
	/** Aborting it closes the screen. */
	signal?: AbortSignal;
}

export interface SettingsScreenResult {
	/** False when setup was cancelled or could not run. */
	completed: boolean;
	/** Set when the config cannot be read (setup mode); nothing was shown. */
	error?: ErrorPayload;
}

/** Runs the settings screen (or first-run setup) on its own, for `nexo settings` and first-run outside a session. */
export async function runSettingsScreen(options: SettingsScreenRunOptions): Promise<SettingsScreenResult> {
	const mode = options.mode ?? "settings";
	if (mode === "setup") {
		const status = options.settings.setupStatus();
		if (status.error) return { completed: false, error: status.error };
		if (!status.needed) return { completed: true };
	}
	const terminal = options.terminal ?? new ProcessTerminal();
	const tui = new TuiMainScreen(terminal);
	let resolveDone: (completed: boolean) => void = () => {};
	const done = new Promise<boolean>((resolve) => {
		resolveDone = resolve;
	});
	const screen = new SettingsScreen({
		settings: options.settings,
		mode,
		rows: () => terminal.rows,
		requestRender: () => tui.requestRender(),
		onClose: (completed) => resolveDone(completed),
	});
	const root = new SafeContainer();
	root.addChild(screen);
	tui.addChild(root);
	tui.setFocus(screen);
	const onAbort = () => resolveDone(false);
	options.signal?.addEventListener("abort", onAbort, { once: true });
	startTui(tui);
	try {
		if (options.signal?.aborted) resolveDone(false);
		const completed = await done;
		return { completed };
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
		try {
			await terminal.drainInput(1000, 50);
		} finally {
			stopTui(tui);
		}
	}
}
