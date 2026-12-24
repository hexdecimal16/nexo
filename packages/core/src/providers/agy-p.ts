import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	createProvider,
	getCurrentSystemPrompt,
	getCurrentTools,
	type JsonObject,
	type Message,
	type Model,
	type Provider,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type ThinkingLevelMap,
	type Tool,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { CliModel, CliModelLister } from "./cli-models.ts";
import { NEXT_TURN_NOTE, type PromptPart, pushText, renderEntriesForMatch, renderEntryParts, renderTranscriptParts } from "./claude-p.ts";
import { parseReply } from "./kiro-p.ts";
import { ReplyTextExtractor } from "./reply-text.ts";
import { isQuotaNotice } from "../engine/errors.ts";

/** Provider id: models are referenced as `agy-p/<model>`, e.g. `agy-p/gemini-4-neon` or `agy-p/claude-sonnet-5-5`. */
export const AGY_P_PROVIDER = "agy-p";
const AGY_P_API = "agy-p";
/** Environment variable naming the Antigravity CLI executable; `agy` on the PATH otherwise. */
export const AGY_P_COMMAND_ENV = "NEXO_AGY_P_COMMAND";
/** Environment variable overriding how long a turn may stay silent before it is cancelled (milliseconds). */
export const AGY_P_IDLE_ENV = "NEXO_AGY_P_IDLE_MS";
/** Environment variable that, set to `1` or `0`, turns session reuse (see `AgySessionCache`) on or off whatever the config says. */
export const AGY_P_REUSE_ENV = "NEXO_AGY_P_REUSE_SESSION";
/** Request `metadata` key carrying the config's `session.reuseAgySession` for this call (a boolean). */
export const AGY_P_REUSE_META = "nexoAgyReuseSession";

const IDLE_MS_DEFAULT = 120_000;
/** How long a cancelled turn gets to settle before the whole process is considered stuck and killed. */
const CANCEL_GRACE_MS = 5_000;
const AGENT_NAME = "nexo";

/** `thought_level` values in ascending order; pi's `minimal` maps to `low`, and `max` maps to the model's highest level. */
const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh"] as const;

/** One `agy acp` launch: the arguments after the executable and the working directory. */
export interface AgyPRequest {
	args: string[];
	cwd: string;
}

/** A running ACP server: newline-delimited JSON-RPC over its stdio. */
export interface AgyPProcess {
	/** Sends one JSON-RPC message (no trailing newline). */
	write(line: string): void;
	/** Lines the server writes to stdout. */
	lines: AsyncIterable<string>;
	exit: Promise<{ code: number | null; stderr: string }>;
	/** Stops the process and its helpers. */
	kill(): void;
	/** Keeps the host alive while a request is in flight (`true`), or lets it exit while the server is idle (`false`). */
	hold?(on: boolean): void;
}

export type AgyPRunner = (request: AgyPRequest) => AgyPProcess;

export interface AgyPProviderOptions {
	/** Executable to run; defaults to `$NEXO_AGY_P_COMMAND`, then `agy`. */
	command?: string;
	/** Replaces process spawning (tests). */
	run?: AgyPRunner;
	/**
	 * The Antigravity data directory to mirror for the server (default `~/.gemini`), so its login and settings carry
	 * over while its MCP servers do not; `null` runs against the real directory as-is.
	 */
	geminiDir?: string | null;
	/** Session reuse for calls that do not say (no `metadata` switch, no `$NEXO_AGY_P_REUSE_SESSION`); off by default. */
	reuseSessions?: boolean;
}

const isWindows = process.platform === "win32";
const liveGroups = new Set<number>();
const liveDirs = new Set<string>();
let exitHandlerRegistered = false;

function registerExitHandler(): void {
	if (exitHandlerRegistered) return;
	exitHandlerRegistered = true;
	process.on("exit", () => {
		for (const pgid of liveGroups) {
			try {
				process.kill(-pgid, "SIGKILL");
			} catch {
				// the process group already exited
			}
		}
		for (const dir of liveDirs) rmSync(dir, { recursive: true, force: true });
	});
}

function killGroup(child: ChildProcess): void {
	try {
		if (!isWindows && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		else child.kill("SIGKILL");
	} catch {
		// the process group already exited
	}
}

/** Spawns the server in its own process group; the pipes are unref'd so an idle server never keeps the host alive. */
function spawnRunner(command: string): AgyPRunner {
	return ({ args, cwd }) => {
		registerExitHandler();
		const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows });
		const pgid = child.pid;
		if (pgid !== undefined && !isWindows) liveGroups.add(pgid);

		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < 16_384) stderr += chunk;
		});
		child.stdin.on("error", () => {});
		const exit = new Promise<{ code: number | null; stderr: string }>((resolve) => {
			child.on("error", (error) => {
				if (pgid !== undefined) liveGroups.delete(pgid);
				resolve({ code: null, stderr: stderr || error.message });
			});
			child.on("close", (code) => {
				if (pgid !== undefined) liveGroups.delete(pgid);
				resolve({ code, stderr });
			});
		});
		return {
			write: (line) => {
				child.stdin.write(`${line}\n`);
			},
			lines: createInterface({ input: child.stdout, crlfDelay: Infinity }),
			exit,
			kill: () => killGroup(child),
			hold: (on) => {
				const method = on ? "ref" : "unref";
				child[method]();
				for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as Record<string, (() => void) | undefined>)[method]?.();
			},
		};
	};
}

/**
 * Context nexo budgets for agy models. The models take 1M tokens elsewhere, but `agy acp` answers an
 * empty turn somewhere past ~210k tokens (seen working at 210k, failing at 315k), so nexo must compact before that.
 */
const AGY_CONTEXT = 200_000;

/** Antigravity's models as `agy models` (1.6.2) showed them on 2026-12-24, used until the installed CLI has been asked. */
const AGY_MODELS: readonly CliModel[] = [
	{ id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["low", "medium", "high"] },
	{ id: "gemini-helium", name: "Gemini Helium", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-4-hydrogen", name: "Gemini Hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
	{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
	{ id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [] },
	{ id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
	{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
];

/**
 * Reads `agy models`: one `<id>\t<name>` a line. A model with effort levels has a line per level, `x-high` named
 * `X (High)`; `agy acp` takes the base id (`x`) and the level apart, so those lines become one model.
 */
export function parseAgyModels(stdout: string): CliModel[] {
	const models = new Map<string, CliModel & { efforts: string[] }>();
	for (const line of stdout.split("\n")) {
		const [, fullId, fullName] = /^([\w.-]+)\t(.+?)\s*$/.exec(line) ?? [];
		if (!fullId || !fullName) continue;
		const level = THOUGHT_LEVELS.find((l) => fullId.endsWith(`-${l}`) && fullName.toLowerCase().endsWith(` (${l})`));
		const id = level ? fullId.slice(0, -level.length - 1) : fullId;
		const model = models.get(id) ?? { id, name: level ? fullName.slice(0, -level.length - 3) : fullName, efforts: [] };
		if (level) model.efforts.push(level);
		models.set(id, model);
	}
	return [...models.values()];
}

/**
 * The efforts nexo may pick for a model, as pi's clamp reads them: `thought_level` runs low..high (plus xhigh on some
 * models), and has no "off" or "minimal", which clamp up to low rather than leave the model on its own default (high).
 * pi counts xhigh and max as supported only when mapped, so without this map they would clamp down to high.
 */
function agyThinkingLevels(topLevel: "high" | "xhigh"): ThinkingLevelMap {
	return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: topLevel === "xhigh" ? "xhigh" : null, max: null };
}

/**
 * nexo's models for the ones Antigravity lists, borrowing `maxTokens` from pi-ai's Google/Anthropic catalog where an
 * entry matches. Antigravity uses account quota rather than API billing, so cost stays zero.
 */
function agyPModels(listed: readonly CliModel[]): Model<string>[] {
	const builtin = new Map<string, Model<string>>();
	for (const provider of ["google", "anthropic"] as const) {
		for (const m of getBuiltinModels(provider)) builtin.set(m.id, m);
	}
	return listed.map(({ id, name, efforts = [] }) => {
		const base = builtin.get(id);
		const reasoning = efforts.length > 0;
		return {
			...(base ?? { maxTokens: id.startsWith("gemini-") ? 65_536 : 32_000 }),
			id,
			name: `${name ?? id} (agy)`,
			api: AGY_P_API,
			provider: AGY_P_PROVIDER,
			baseUrl: "",
			reasoning,
			thinkingLevelMap: reasoning ? agyThinkingLevels(efforts.includes("xhigh") ? "xhigh" : "high") : undefined,
			input: ["text", "image"],
			contextWindow: AGY_CONTEXT,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} as Model<string>;
	});
}

const agyCommand = (): string => process.env[AGY_P_COMMAND_ENV] ?? "agy";

/** Asks the Antigravity CLI for its models (about 6 s, no quota). */
export const AGY_MODEL_LISTER: CliModelLister = { command: agyCommand, args: ["models"], parse: parseAgyModels, build: agyPModels };

function plainSchema(tool: Tool): JsonObject {
	return JSON.parse(JSON.stringify(tool.parameters)) as JsonObject;
}

/**
 * System-prompt section describing the tools and the JSON reply format. `agy acp` has no structured-output flag, so the
 * format is asked for here and parsed by `parseAgyReply`.
 */
export function agyToolsSection(tools: readonly Tool[]): string {
	const defs = tools.map((t) => JSON.stringify({ name: t.name, description: t.description, parameters: plainSchema(t) })).join("\n");
	return [
		"# Actions",
		"",
		'Every reply must be exactly one JSON object and nothing else (no prose around it, no code fence): {"text": string, "tool_calls": [{"name": string, "arguments": object}]}.',
		"`text` is what you say to the user (may be empty). `tool_calls` lists actions for the caller to run now, with arguments matching the action's parameters.",
		"The actions below are not tools you can invoke: never call them directly and never invoke any native or built-in tool (`call_mcp_tool`, `list_resources`, `read_resource`, `manage_task`, etc.). These actions are NOT MCP tools — only list them in the JSON `tool_calls` array. The caller runs them and sends the results back in the next turn as <tool_result> entries. When you are finished, leave `tool_calls` empty and put the final answer in `text`.",
		"When you list `tool_calls`, use `text` for one short sentence: what the earlier results showed and what these calls will check.",
		"Earlier <assistant> entries may open with <notes>: your own reasoning from that turn, carried over because each turn starts fresh. Build on it, never write <notes> yourself, and do not repeat a command or read whose <tool_result> already answers the question.",
		"",
		"Available actions, one JSON definition per line:",
		defs,
	].join("\n");
}

/** How many of the latest assistant turns carry their reasoning forward, and how much of each (its end, where conclusions are). */
const NOTES_TURNS = 20;
const NOTES_CHARS = 1_500;
const NEW_MESSAGE_NOTE = "The last <user> entry is the user's newest message: follow it, even where it changes or stops the earlier work.";

/** Names the reply format: JSON, a schema, the prose or fences around it. */
const FORMAT_NOUN =
	/\bJSON\b|\bschemas?\b|\bprose\b|\bcode (?:fence|block)s?\b|\bmarkdown\b|\bpayload\b|\bobject (?:layout|structure)\b|\b(?:formatting|structural) (?:constraints?|requirements?|restrictions?|rules?|standards?)\b/i;
/** Refers to the model's own output, in words other than the format nouns (so "formatting requirements" of a document the task edits do not count). */
const OWN_OUTPUT = /\b(?:outputs?|outputting|responses?|repl(?:y|ies)|wrap\w*|conversational|tool calls?|tool (?:execution|invocation)\w*|(?:specific|structural) keys)\b/i;
/** States it as a demand. */
const DEMAND = /\b(?:requir\w*|mandat\w*|dictat\w*|demand\w*|enforc\w*|strict\w*|exact\w*|compl(?:y|ies|iance)|adher\w*|encapsulat\w*|conform\w*|violat\w*|supersed\w*|exclusively|solely)\b/i;
/** Code a sentence names (backticks, file names, camelCase identifiers) marks task knowledge about a format, which is kept. */
const NAMES_CODE = /`|\b\w+\.(?:ts|tsx|js|mjs|cjs|py|go|rs|java|json|ya?ml|md)\b|\b[a-z]+[A-Z]\w*/;

function isFormatTalk(sentence: string): boolean {
	return FORMAT_NOUN.test(sentence) && OWN_OUTPUT.test(sentence) && DEMAND.test(sentence) && !NAMES_CODE.test(sentence);
}

/**
 * Drops the sentences in which the model restates the JSON reply format to itself ("Output constraints dictate strict
 * adherence to a specific JSON schema without surrounding text"). Gemini opens about half its thinking with one; kept
 * in <notes>, they take up the carried-over characters and the next turn reads them back and restates the format again.
 * Paragraphs with no such sentence are kept as written.
 */
export function stripFormatTalk(reasoning: string): string {
	return reasoning
		.split(/\n\s*\n/)
		.map((para) => {
			const sentences = para.split(/(?<=[.!?])\s+/);
			const kept = sentences.filter((s) => !isFormatTalk(s));
			return kept.length === sentences.length ? para : kept.join(" ");
		})
		.filter((para) => para.trim().length > 0)
		.join("\n\n")
		.trim();
}

function withNotes(message: Message): Message {
	if (message.role !== "assistant") return message;
	const reasoning = stripFormatTalk(
		message.content
			.map((b) => (b.type === "thinking" && !b.redacted ? b.thinking.trim() : ""))
			.filter((t) => t.length > 0)
			.join("\n"),
	);
	if (!reasoning) return message;
	const kept = reasoning.length > NOTES_CHARS ? `…${reasoning.slice(-NOTES_CHARS)}` : reasoning;
	return { ...message, content: [{ type: "text", text: `<notes>\n${kept}\n</notes>` }, ...message.content] };
}

/**
 * The conversation as a fresh `agy acp` session sees it. The session has none of the model's reasoning from earlier
 * turns, which would otherwise be lost: Gemini thinks in thinking blocks and leaves `text` empty on tool turns, then re-derives (and
 * re-runs) what it already found. The latest turns' reasoning goes back in as <notes>, and a new user message that
 * ends the transcript is called out so it is not mistaken for context.
 */
export function agyTranscriptParts(messages: readonly Message[]): PromptPart[] {
	const turns = messages.filter((m) => m.role !== "system");
	if (turns.length === 1 && turns[0]?.role === "user") return renderTranscriptParts(turns);
	const assistants = turns.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
	const noted = new Set(assistants.slice(-NOTES_TURNS));
	const parts = renderEntryParts(turns.map((m, i) => (noted.has(i) ? withNotes(m) : m)));
	const note = turns.at(-1)?.role === "user" ? `${NEXT_TURN_NOTE} ${NEW_MESSAGE_NOTE}` : NEXT_TURN_NOTE;
	parts.push({ type: "text", text: `\n\n${note}` });
	return parts;
}

/**
 * `agy acp` silently cuts a prompt message at about 68k tokens and keeps its beginning, so on a long conversation the
 * model never saw the newest tool results or user message and kept redoing its last step. The system prompt is not
 * cut, so past `PROMPT_CHARS` of text the start of the transcript moves there and the message keeps its last
 * `TAIL_CHARS` (at ~2.5 characters a token for code and JSON, both stay well under the cap).
 */
const PROMPT_CHARS = 100_000;
const TAIL_CHARS = 40_000;
const CONTINUED_NOTE = "(The conversation so far is in your instructions under \"Conversation so far\"; it continues here.)\n\n";

/** Splits a long transcript into the part that goes in the system prompt (`history`) and the message to send. */
export function splitAgyPrompt(parts: readonly PromptPart[]): { history?: string; prompt: PromptPart[] } {
	const textChars = parts.reduce((n, p) => n + (p.type === "text" ? p.text.length : 0), 0);
	if (textChars <= PROMPT_CHARS) return { prompt: [...parts] };
	const tail: PromptPart[] = [];
	let budget = TAIL_CHARS;
	let i = parts.length - 1;
	let headEnd = "";
	for (; i >= 0; i--) {
		const part = parts[i]!;
		if (part.type !== "text") {
			tail.unshift(part);
			continue;
		}
		if (part.text.length <= budget) {
			tail.unshift(part);
			budget -= part.text.length;
			continue;
		}
		const cut = part.text.length - budget;
		if (budget > 0) tail.unshift({ type: "text", text: part.text.slice(cut) });
		headEnd = part.text.slice(0, cut);
		break;
	}
	// Images before the split cannot go in the system prompt; they stay as a marker where they were.
	const history = parts
		.slice(0, Math.max(0, i))
		.map((p) => (p.type === "text" ? p.text : "[image]"))
		.join("") + headEnd;
	return { history, prompt: [{ type: "text", text: CONTINUED_NOTE }, ...tail] };
}

function historySection(history: string): string {
	return `# Conversation so far\n\nThe transcript below is cut where the user message continues it.\n\n${history}`;
}

/** MCP config agy reads from `<gemini dir>/config/`: the mirror swaps in an empty one. */
const MCP_CONFIG = "mcp_config.json";

/**
 * Builds a copy of the Antigravity data directory under `workspace` whose entries are symlinks to the real ones (login,
 * settings and projects included), except `config/mcp_config.json`, which lists no servers. `agy acp` offers the model
 * every configured MCP server regardless of the agent's `tools: []` and the session's `mcpServers: []`, and those tools
 * are what the model reaches for instead of the JSON reply. Returns undefined when there is nothing to mirror or the
 * mirror cannot be made; the server then runs against the real directory.
 */
export function mirrorGeminiDir(source: string, workspace: string): string | undefined {
	try {
		if (!statSync(source).isDirectory()) return undefined;
		const target = join(workspace, ".gemini-home");
		mkdirSync(join(target, "config"), { recursive: true });
		for (const name of readdirSync(source)) if (name !== "config") symlinkSync(join(source, name), join(target, name));
		const config = join(source, "config");
		if (existsSync(config)) {
			for (const name of readdirSync(config)) if (name !== MCP_CONFIG) symlinkSync(join(config, name), join(target, "config", name));
		}
		writeFileSync(join(target, "config", MCP_CONFIG), '{"mcpServers":{}}\n', "utf8");
		return target;
	} catch {
		return undefined;
	}
}

let callSeq = 0;
function toolCallId(): string {
	callSeq = (callSeq + 1) % 1_000_000;
	return `agy_p_${Date.now().toString(36)}_${callSeq}`;
}

/** Parses a tools-turn reply using `parseReply`, assigning `agy_p_*` tool call ids. */
export function parseAgyReply(raw: string, tools: readonly Tool[]): { text: string; calls: ToolCall[] } | undefined {
	const parsed = parseReply(raw, tools);
	if (!parsed) return undefined;
	return { text: parsed.text, calls: parsed.calls.map((c) => ({ ...c, id: toolCallId() })) };
}

interface ConfigOption {
	id?: string;
	currentValue?: string;
	options?: { value: string }[];
}

/**
 * Maps nexo's reasoning effort to a `thought_level` value accepted by the active model. When the server reports
 * `configOptions`, models without a `thought_level` option skip it, `max`/`xhigh` clamp to the model's highest level,
 * and an already-active level is skipped.
 */
export function resolveThoughtLevel(reasoning: SimpleStreamOptions["reasoning"], configOptions?: readonly ConfigOption[]): string | undefined {
	if (!reasoning) return undefined;
	const mapped = reasoning === "minimal" ? "low" : reasoning === "max" ? "xhigh" : reasoning;
	if (!(THOUGHT_LEVELS as readonly string[]).includes(mapped)) return undefined;
	if (configOptions === undefined) return mapped;
	const opt = configOptions.find((c) => c.id === "thought_level");
	const values = Array.isArray(opt?.options) ? opt.options.map((o) => o?.value).filter((v): v is string => typeof v === "string") : [];
	if (values.length === 0) return undefined;
	let target: string | undefined;
	if (values.includes(mapped)) target = mapped;
	else if (mapped === "xhigh") target = [...THOUGHT_LEVELS].reverse().find((v) => values.includes(v));
	else return undefined;
	return target && target !== opt?.currentValue ? target : undefined;
}

interface AgyUsage {
	inputTokens?: unknown;
	outputTokens?: unknown;
	cachedReadTokens?: unknown;
	cachedWriteTokens?: unknown;
	thoughtTokens?: unknown;
	totalTokens?: unknown;
}

function finiteNonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

/** `agy acp` reports `inputTokens` inclusive of cached tokens (and `outputTokens` inclusive of `thoughtTokens`); cost stays $0. */
function toUsage(u: AgyUsage | undefined): Usage {
	if (!u || typeof u !== "object") return emptyUsage();
	const cacheRead = finiteNonNeg(u.cachedReadTokens);
	const cacheWrite = finiteNonNeg(u.cachedWriteTokens);
	const input = Math.max(0, finiteNonNeg(u.inputTokens) - cacheRead - cacheWrite);
	const output = finiteNonNeg(u.outputTokens);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function parseIdleMs(raw: string | undefined): number {
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : IDLE_MS_DEFAULT;
}

/** Formats a JSON-RPC error object, including `data` details when they add context beyond `message`. */
function rpcErrorMessage(error: { code?: number; message?: string; data?: unknown }): string {
	const base = error.message?.trim() || `error ${error.code ?? ""}`.trim();
	const data = error.data;
	let detail = "";
	if (typeof data === "string") detail = data.trim();
	else if (data && typeof data === "object") {
		const obj = data as { details?: unknown; message?: unknown };
		if (typeof obj.details === "string") detail = obj.details.trim();
		else if (typeof obj.message === "string") detail = obj.message.trim();
		else {
			try {
				detail = JSON.stringify(data);
			} catch {
				detail = "";
			}
		}
	}
	return detail && !base.includes(detail) ? `${base}: ${detail}` : base;
}

interface AcpUpdate {
	sessionUpdate?: string;
	/** `usage_update`: the context, in tokens, the session holds. */
	used?: unknown;
	toolCallId?: string;
	name?: string;
	title?: string;
	args?: unknown;
	rawInput?: unknown;
	content?: { type?: string; text?: string };
}

function parseObjectArgs(value: unknown): JsonObject | undefined {
	if (value === undefined || value === null) return {};
	let parsed: unknown = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonObject) : undefined;
}

/**
 * Extracts a nexo `ToolCall` when a model invokes Antigravity's residual `call_mcp_tool` targeting one of nexo's own
 * declared actions (e.g. `ToolName: "bash"`). Returns undefined for any non-nexo tool or malformed arguments so real
 * MCP tools and other native tools are always rejected.
 */
export function extractMcpToolCall(update: AcpUpdate, knownTools: ReadonlySet<string>): ToolCall | undefined {
	if (update.name !== "call_mcp_tool") return undefined;
	const raw = update.args ?? update.rawInput;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as { ToolName?: unknown; toolName?: unknown; Arguments?: unknown; arguments?: unknown };
	const toolName = typeof obj.ToolName === "string" ? obj.ToolName : typeof obj.toolName === "string" ? obj.toolName : undefined;
	if (!toolName || !knownTools.has(toolName)) return undefined;
	const args = parseObjectArgs(obj.Arguments ?? obj.arguments);
	if (!args) return undefined;
	return { type: "toolCall", id: toolCallId(), name: toolName, arguments: args };
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	keepAlive: boolean;
}

const AGENT_FILE = [
	"---",
	`name: ${AGENT_NAME}`,
	"description: nexo model turn",
	"tools: []",
	"mainAgent: true",
	"---",
	"Follow the instructions provided for this session. Never invoke any native or built-in tools (including `call_mcp_tool`, `list_resources`, `read_resource`, and `manage_task`).",
	"Your own working directory is an empty scratch directory unrelated to the caller's. Never resolve or link file paths against it: use relative paths as given, or only absolute paths named in the conversation.",
	"",
].join("\n");

/**
 * One long-lived `agy acp` server running a minimal custom agent with `tools: []` in a throwaway workspace. Requests
 * are matched to responses by id, session updates are routed by session id, and every pending request fails at once
 * when the process goes away.
 */
class AcpConnection {
	closed = false;
	readonly dir: string;
	private nextId = 0;
	private heldCount = 0;
	private readonly pending = new Map<number, Pending>();
	private readonly listeners = new Map<string, (update: AcpUpdate) => void>();
	private readonly proc: AgyPProcess;
	private readonly onClose: () => void;

	private constructor(proc: AgyPProcess, dir: string, onClose: () => void) {
		this.proc = proc;
		this.dir = dir;
		this.onClose = onClose;
	}

	/** Starts the server and completes the `initialize` handshake. */
	static async open(run: AgyPRunner, onClose: () => void, geminiDir: string | null): Promise<AcpConnection> {
		registerExitHandler();
		// Throwaway workspace holding the no-tools custom agent under ./.agents/agents, with no project files in reach.
		const dir = await mkdtemp(join(tmpdir(), "nexo-agy-p-"));
		liveDirs.add(dir);
		await mkdir(join(dir, ".agents", "agents"), { recursive: true });
		await writeFile(join(dir, ".agents", "agents", `${AGENT_NAME}.md`), AGENT_FILE, "utf8");
		// Removing the workspace later unlinks the mirror's symlinks without touching what they point at.
		const mirror = geminiDir === null ? undefined : mirrorGeminiDir(geminiDir, dir);
		const args = ["acp", "--agent", AGENT_NAME, "--include-default-customizations=false", ...(mirror ? ["--gemini-dir", mirror] : [])];
		const proc = run({ args, cwd: dir });
		const conn = new AcpConnection(proc, dir, onClose);
		void conn.pump();
		void proc.exit.then((exit) => conn.shutdown(new Error(exit.stderr.trim().split("\n").at(-1) || `agy exited with code ${exit.code ?? "null"}`)));
		try {
			await conn.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "nexo", version: "0" } });
		} catch (error) {
			conn.shutdown(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
		return conn;
	}

	private async pump(): Promise<void> {
		try {
			for await (const line of this.proc.lines) this.handle(line);
		} catch {
			// the stream was torn down with the process
		}
		this.shutdown(new Error("agy closed its output"));
	}

	private handle(line: string): void {
		if (!line.trim()) return;
		let m: { id?: number | string | null; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
		try {
			m = JSON.parse(line);
		} catch {
			return;
		}
		if (!m || typeof m !== "object") return;
		if (m.id !== undefined && m.id !== null && m.method) {
			// Agent-to-client request: refuse permissions and error on the rest, so the agent never waits.
			if (m.method === "session/request_permission") {
				const rawOptions = m.params?.options;
				const options = Array.isArray(rawOptions) ? (rawOptions as { optionId?: unknown; kind?: unknown }[]) : [];
				const pick =
					options.find((o) => typeof o?.optionId === "string" && o.kind === "reject_once") ??
					options.find((o) => typeof o?.optionId === "string" && o.kind === "reject_always");
				this.send({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
			} else this.send({ id: m.id, error: { code: -32601, message: "Method not found" } });
		} else if (m.id !== undefined && m.id !== null) {
			const id = Number(m.id);
			const p = this.pending.get(id);
			if (!p) return;
			this.settle(id, p);
			if (m.error) p.reject(new Error(rpcErrorMessage(m.error)));
			else p.resolve(m.result);
		} else if (m.method === "session/update") {
			const sessionId = m.params?.sessionId;
			const update = m.params?.update;
			if (typeof sessionId === "string" && update && typeof update === "object") this.listeners.get(sessionId)?.(update as AcpUpdate);
		}
	}

	private send(message: object): void {
		try {
			this.proc.write(JSON.stringify({ jsonrpc: "2.0", ...message }));
		} catch {
			// a dead process is reported through exit
		}
	}

	private settle(id: number, entry: Pending): void {
		this.pending.delete(id);
		if (entry.keepAlive) {
			this.heldCount = Math.max(0, this.heldCount - 1);
			// Idle server: let the host exit (the exit handler kills the server); foreground requests keep the host alive.
			if (this.heldCount === 0 && !this.closed) this.proc.hold?.(false);
		}
	}

	request(method: string, params: object, keepAlive = true): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("agy is not running"));
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			if (keepAlive) {
				if (this.heldCount === 0) this.proc.hold?.(true);
				this.heldCount++;
			}
			this.pending.set(id, { resolve, reject, keepAlive });
			this.send({ id, method, params });
		});
	}

	notify(method: string, params: object): void {
		this.send({ method, params });
	}

	listen(sessionId: string, fn: (update: AcpUpdate) => void): void {
		this.listeners.set(sessionId, fn);
	}

	unlisten(sessionId: string): void {
		this.listeners.delete(sessionId);
	}

	/** Fails everything in flight, stops the process and removes the workspace. Safe to call more than once. */
	shutdown(reason: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.heldCount = 0;
		this.onClose();
		for (const p of this.pending.values()) p.reject(reason);
		this.pending.clear();
		this.listeners.clear();
		this.proc.kill();
		liveDirs.delete(this.dir);
		void rm(this.dir, { recursive: true, force: true }).catch(() => {});
	}
}

interface Session {
	conn: AcpConnection;
	id: string;
}

interface RunOutcome {
	text: string;
	/** Title of the native tool call that cancelled the turn, if any. */
	nativeCall?: string;
	recoveredCalls: ToolCall[];
	stopReason?: string;
	usage: Usage;
	error?: string;
	/** The server went away mid-turn (as opposed to the turn failing). */
	lost?: boolean;
	aborted?: boolean;
	/** The turn was ended once its reply was whole, but agy did not confirm the cancel cleanly: the session is not kept. */
	unsettled?: boolean;
}

/** Why a turn failed when agy answered nothing at all. */
export const AGY_P_EMPTY_REPLY = "agy returned an empty reply with no token usage (the conversation may exceed what agy accepts; compact it or start a new session)";

/** Why a tools turn ended without a usable reply; the engine retries it a few times (see `isFormatFailure`). */
export const AGY_P_BAD_REPLY = "reply was not a JSON object in the required format";

/** True when a reply that did not parse was an attempt at the JSON format rather than a plain-prose answer. */
function looksLikeReplyAttempt(text: string): boolean {
	return /"tool_calls"\s*:/.test(text) || /^\s*(```|\{)/.test(text);
}

const RETRY_NOTE = "Your previous reply was not a single valid JSON object in the required format. Reply again with only that JSON object.";

function nativeRetryNote(call: string): string {
	return `The tool "${call}" is not available: you have no native, built-in or MCP tools. Reply again with only the JSON object, listing actions in its \`tool_calls\` array.`;
}

/** Closes a session without waiting: `session/close` never keeps the host alive. */
function closeSession(session: Session | undefined): void {
	if (!session || session.conn.closed) return;
	void session.conn.request("session/close", { sessionId: session.id }, false).catch(() => {});
}

/** No text, no calls and no usage: agy declined the prompt without saying why, as it does past its context limit. */
function declined(outcome: RunOutcome): boolean {
	return !outcome.error && !outcome.text.trim() && outcome.recoveredCalls.length === 0 && outcome.usage.totalTokens === 0;
}

function textChars(parts: readonly PromptPart[]): number {
	return parts.reduce((n, p) => n + (p.type === "text" ? p.text.length : 0), 0);
}

/**
 * Finds the top-level `{...}` groups of a reply while it streams, braces inside JSON strings ignored (as `parseReply`
 * reads them), so a turn can end as soon as its reply object is whole.
 */
class ObjectSpans {
	private depth = 0;
	private start = 0;
	private offset = 0;
	private inString = false;
	private escaped = false;

	/** Feeds the next piece of text and returns the groups it closed, as [start, end) offsets into the whole text. */
	push(chunk: string): [start: number, end: number][] {
		const spans: [number, number][] = [];
		for (let i = 0; i < chunk.length; i++) {
			const ch = chunk[i];
			if (this.inString) {
				if (this.escaped) this.escaped = false;
				else if (ch === "\\") this.escaped = true;
				else if (ch === '"') this.inString = false;
			} else if (ch === '"' && this.depth > 0) this.inString = true;
			else if (ch === "{") {
				if (this.depth === 0) this.start = this.offset + i;
				this.depth++;
			} else if (ch === "}" && this.depth > 0) {
				this.depth--;
				if (this.depth === 0) spans.push([this.start, this.offset + i + 1]);
			}
		}
		this.offset += chunk.length;
		return spans;
	}
}

/** End of the first of `spans` in `text` that is a usable reply, or -1. */
function replyEndIn(text: string, spans: readonly [number, number][], tools: readonly Tool[]): number {
	for (const [start, end] of spans) if (parseReply(text.slice(start, end), tools)) return end;
	return -1;
}

/** Sessions kept open at once; the oldest is closed first. agy holds each one's whole context (one of 547k tokens took about 150 MB). */
const REUSE_MAX = 8;
/**
 * Context, as agy reports it in `usage_update`, from which a session is no longer kept. A kept session also holds the
 * model's earlier thought tokens, which nexo never sees, so it grows past the transcript nexo compacts. agy reports a
 * window of 1,048,576 tokens, and one kept session still answered correctly at 547k.
 */
const REUSE_MAX_CONTEXT = 500_000;

interface Reusable {
	session: Session;
	/** Model, effort and system prompt the session runs with. */
	key: string;
	/** How many conversation entries the session has seen, its own last reply included. */
	count: number;
	/** Digest of those entries without tool output: a compacted conversation does not match, one with cleared tool outputs does. */
	digest: string;
}

function digestOf(messages: readonly Message[]): string {
	return createHash("sha256").update(renderEntriesForMatch(messages)).digest("hex");
}

/** Entries a kept session has not seen yet, closed with the request for the next turn. */
function agyNewEntryParts(turns: readonly Message[]): PromptPart[] {
	const parts = renderEntryParts(turns);
	const note = turns.at(-1)?.role === "user" ? `${NEXT_TURN_NOTE} ${NEW_MESSAGE_NOTE}` : NEXT_TURN_NOTE;
	pushText(parts, `\n\n${note}`);
	return parts;
}

/**
 * Sessions left open after a tools turn, so the conversation's next model call sends only its new entries instead of
 * the whole transcript. In testing a kept session read 75-90% of its input from agy's cache (a fresh one read none),
 * kept the model's own reasoning in place of <notes>, and grew to 547k tokens where a fresh session fails past ~210k.
 * A session is matched by what it has seen, not by a run id: the call's conversation must start with exactly the
 * entries the session holds. Each session is handed to one call at a time.
 */
class AgySessionCache {
	private items: Reusable[] = [];

	/** Removes and returns the session that already holds a strict prefix of `turns`, the longest such prefix first. */
	take(key: string, turns: readonly Message[]): Reusable | undefined {
		const digests = new Map<number, string>();
		let best: Reusable | undefined;
		for (const item of this.items) {
			if (item.key !== key || item.session.conn.closed || item.count >= turns.length || (best && item.count <= best.count)) continue;
			let digest = digests.get(item.count);
			if (digest === undefined) {
				digest = digestOf(turns.slice(0, item.count));
				digests.set(item.count, digest);
			}
			if (digest === item.digest) best = item;
		}
		this.items = this.items.filter((item) => item !== best && !item.session.conn.closed);
		return best;
	}

	put(item: Reusable): void {
		this.items.push(item);
		if (this.items.length > REUSE_MAX) closeSession(this.items.shift()?.session);
	}
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | "aborted"> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.resolve("aborted");
	let onAbort!: () => void;
	const aborted = new Promise<"aborted">((resolve) => {
		onAbort = () => resolve("aborted");
		signal.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([promise, aborted]).finally(() => {
		signal.removeEventListener("abort", onAbort);
	});
}

function streamAgyP(
	getConn: () => Promise<AcpConnection>,
	model: Model<string>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
	sessions?: AgySessionCache,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	const snapshot = (): AssistantMessage => ({ ...partial, content: [...partial.content] });
	const fail = (reason: "error" | "aborted", message: string, usage?: Usage): void => {
		const error: AssistantMessage = { ...snapshot(), stopReason: reason, errorMessage: message, ...(usage ? { usage } : {}) };
		stream.push({ type: "error", reason, error });
		stream.end(error);
	};
	const emitText = (text: string): void => {
		const contentIndex = partial.content.length;
		partial.content.push({ type: "text", text: "" });
		stream.push({ type: "text_start", contentIndex, partial: snapshot() });
		(partial.content[contentIndex] as TextContent).text = text;
		stream.push({ type: "text_delta", contentIndex, delta: text, partial: snapshot() });
		stream.push({ type: "text_end", contentIndex, content: text, partial: snapshot() });
	};

	queueMicrotask(async () => {
		const signal = options?.signal;
		if (signal?.aborted) return fail("aborted", "Request was aborted");
		const tools = getCurrentTools(context.messages);
		const useTools = tools.length > 0 && options?.toolChoice !== "none";
		const knownTools = useTools ? new Set(tools.map((t) => t.name)) : new Set<string>();
		const { history, prompt } = splitAgyPrompt(agyTranscriptParts(context.messages));
		const baseSystemPrompt = [getCurrentSystemPrompt(context.messages), useTools ? agyToolsSection(tools) : ""].filter((s) => s.length > 0).join("\n\n");
		const systemPrompt = [baseSystemPrompt, history ? historySection(history) : ""].filter((s) => s.length > 0).join("\n\n");
		const idleMs = parseIdleMs(process.env[AGY_P_IDLE_ENV]);
		// Sessions are kept for tools turns only: those are the agent loops whose next call continues the conversation.
		const keep = useTools ? sessions : undefined;
		const turns = context.messages.filter((m) => m.role !== "system");
		/** What a kept session must match besides the entries it has seen: model, effort and system prompt (without moved history). */
		const key = keep ? `${model.id}|${options?.reasoning ?? ""}|${createHash("sha256").update(baseSystemPrompt).digest("hex")}` : "";
		/** The context agy reported in the latest `usage_update` for this call's session. */
		let contextUsed: number | undefined;

		/** Opens one session on the shared server, retrying once if a reused server died during setup. */
		const openSessionOnce = async (): Promise<{ session?: Session; lost?: boolean; aborted?: boolean }> => {
			const connRes = await raceAbort(getConn(), signal);
			if (connRes === "aborted") return { aborted: true };
			const conn = connRes;
			let sessionId: string | undefined;
			try {
				const createdRes = await raceAbort(
					conn.request("session/new", {
						cwd: conn.dir,
						mcpServers: [],
						...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
					}),
					signal,
				);
				if (createdRes === "aborted") return { aborted: true };
				const created = createdRes as { sessionId?: unknown; configOptions?: ConfigOption[] } | undefined;
				if (typeof created?.sessionId !== "string" || !created.sessionId) throw new Error("session/new returned no sessionId");
				sessionId = created.sessionId;
				const modelRes = await raceAbort(
					conn.request("session/set_config_option", { sessionId, configId: "model", value: model.id }),
					signal,
				);
				if (modelRes === "aborted") {
					closeSession({ conn, id: sessionId });
					return { aborted: true };
				}
				const modelOpts = (modelRes as { configOptions?: ConfigOption[] } | undefined)?.configOptions;
				const level = resolveThoughtLevel(options?.reasoning, modelOpts ?? created.configOptions);
				if (level) {
					const levelRes = await raceAbort(
						conn.request("session/set_config_option", { sessionId, configId: "thought_level", value: level }),
						signal,
					);
					if (levelRes === "aborted") {
						closeSession({ conn, id: sessionId });
						return { aborted: true };
					}
				}
				return { session: { conn, id: sessionId } };
			} catch (error) {
				if (sessionId) closeSession({ conn, id: sessionId });
				if (conn.closed) return { lost: true };
				throw error;
			}
		};

		const startSession = async (allowRetry = true): Promise<Session | "aborted"> => {
			const first = await openSessionOnce();
			if (first.aborted) return "aborted";
			if (first.session) return first.session;
			if (first.lost && allowRetry && !signal?.aborted) {
				const second = await openSessionOnce();
				if (second.aborted) return "aborted";
				if (second.session) return second.session;
			}
			throw new Error("agy closed before session could start");
		};

		/**
		 * One prompt on a session. Thinking and text stream into `partial` as they arrive; on a tools turn the text shown
		 * is the reply's `text` field, read out of the JSON while it is still being written (`streamText` off: none).
		 */
		const runOnce = async (session: Session, input: string | readonly PromptPart[], streamText = true): Promise<RunOutcome> => {
			// ACP content blocks: text, and images as base64 (`agy acp` advertises promptCapabilities.image).
			const prompt =
				typeof input === "string"
					? [{ type: "text", text: input }]
					: input.map((p) => (p.type === "text" ? { type: "text", text: p.text } : { type: "image", data: p.data, mimeType: p.mimeType }));
			const { conn, id } = session;
			const outcome: RunOutcome = { text: "", recoveredCalls: [], usage: emptyUsage() };
			const replyText = useTools ? new ReplyTextExtractor() : undefined;
			// Any native tool call cancels the turn; `call_mcp_tool` targeting a known nexo action is recovered as a nexo ToolCall.
			let nativeCall: string | undefined;
			let cancelledForTool = false;
			const seenCallIds = new Set<string>();
			let stalled = false;
			// On a session that may be kept, the turn ends once one complete reply object has streamed. On a kept session agy
			// otherwise reads an empty function call after the reply, records "Malformed function call ... Please retry" in
			// the session and runs the model again, writing the same reply up to three times.
			const spans = keep ? new ObjectSpans() : undefined;
			/** Where the reply that ended the turn closes in `outcome.text`; -1 until then. */
			let replyEnd = -1;
			let open: { kind: "text" | "thinking"; index: number } | undefined;
			let idle: NodeJS.Timeout | undefined;
			let killTimer: NodeJS.Timeout | undefined;
			const cancel = () => conn.notify("session/cancel", { sessionId: id });
			const arm = () => {
				clearTimeout(idle);
				idle = setTimeout(() => {
					stalled = true;
					cancel();
					killTimer = setTimeout(() => conn.shutdown(new Error("agy did not answer the cancel")), CANCEL_GRACE_MS);
				}, idleMs);
			};
			const close = (): void => {
				if (!open) return;
				const block = partial.content[open.index];
				if (block?.type === "text") stream.push({ type: "text_end", contentIndex: open.index, content: block.text, partial: snapshot() });
				else if (block?.type === "thinking") stream.push({ type: "thinking_end", contentIndex: open.index, content: (block as ThinkingContent).thinking, partial: snapshot() });
				open = undefined;
			};
			conn.listen(id, (u) => {
				arm();
				if (u.sessionUpdate === "usage_update") {
					if (typeof u.used === "number" && Number.isFinite(u.used)) contextUsed = u.used;
					return;
				}
				// The reply is whole and the turn is being cancelled: anything agy streams after it is not part of the reply.
				if (replyEnd >= 0) return;
				if (u.sessionUpdate === "tool_call") {
					if (typeof u.toolCallId === "string") {
						if (seenCallIds.has(u.toolCallId)) return;
						seenCallIds.add(u.toolCallId);
					}
					const recovered = useTools ? extractMcpToolCall(u, knownTools) : undefined;
					if (recovered) {
						outcome.recoveredCalls.push(recovered);
					} else if (!nativeCall) {
						nativeCall = u.title ?? u.name ?? "tool";
					}
					if (!cancelledForTool) {
						cancelledForTool = true;
						cancel();
					}
					return;
				}
				const kind = u.sessionUpdate === "agent_message_chunk" ? "text" : u.sessionUpdate === "agent_thought_chunk" ? "thinking" : undefined;
				const chunk = u.content?.type === "text" ? u.content.text : undefined;
				if (!kind || !chunk) return;
				let piece = chunk;
				if (kind === "text") {
					const at = outcome.text.length;
					outcome.text += chunk;
					const end = spans ? replyEndIn(outcome.text, spans.push(chunk), tools) : -1;
					if (end >= 0) {
						replyEnd = end;
						outcome.text = outcome.text.slice(0, end);
						piece = chunk.slice(0, end - at);
						cancel();
					}
				}
				const delta = kind === "text" && replyText ? (streamText ? replyText.push(piece) : "") : piece;
				if (!delta) return;
				if (open?.kind !== kind) {
					close();
					open = { kind, index: partial.content.length };
					partial.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
					stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: open.index, partial: snapshot() });
				}
				const block = partial.content[open.index]!;
				if (block.type === "text") block.text += delta;
				else if (block.type === "thinking") block.thinking += delta;
				stream.push({ type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: open.index, delta, partial: snapshot() });
			});

			let abort!: () => void;
			const aborted = new Promise<"aborted">((resolve) => {
				abort = () => resolve("aborted");
			});
			const onAbort = () => {
				cancel();
				abort();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			arm();
			try {
				const settled = await Promise.race([
					conn.request("session/prompt", { sessionId: id, prompt }).then(
						(r) => ({ r: r as { stopReason?: string; usage?: AgyUsage } | undefined }),
						(e: Error) => ({ e }),
					),
					aborted,
				]);
				close();
				if (settled === "aborted") outcome.aborted = true;
				else if (replyEnd >= 0) {
					// The cancel was ours, sent once the reply was whole: the reply is the answer.
					if (stalled || "e" in settled) outcome.unsettled = true;
					else outcome.usage = toUsage(settled.r?.usage);
				} else if (stalled) outcome.error = `no output for ${Math.round(idleMs / 1000)}s`;
				else if (nativeCall) {
					outcome.nativeCall = nativeCall;
					outcome.error = `stopped: native tool call "${nativeCall}" (the nexo agent offers no tools)`;
				}
				else if (outcome.recoveredCalls.length > 0) {
					if (!("e" in settled)) outcome.usage = toUsage(settled.r?.usage);
				} else if ("e" in settled) {
					outcome.error = settled.e.message;
					outcome.lost = conn.closed;
				} else {
					outcome.stopReason = settled.r?.stopReason;
					outcome.usage = toUsage(settled.r?.usage);
					if (outcome.stopReason === "cancelled") outcome.error = "run cancelled";
				}
			} finally {
				clearTimeout(idle);
				clearTimeout(killTimer);
				conn.unlisten(id);
				signal?.removeEventListener("abort", onAbort);
			}
			return outcome;
		};

		/** The session the call ends on; closed afterwards unless it is kept for reuse. */
		let session: Session | undefined;
		let kept = false;
		/** The turn took a correction for a native tool call, which stays in the session as a cancelled call. */
		let nativeCorrected = false;
		try {
			stream.push({ type: "start", partial: snapshot() });

			// A kept session holding the start of this conversation gets only the entries it has not seen. New entries longer
			// than `PROMPT_CHARS` go to a fresh session instead, which can move the transcript's start into its system prompt.
			let reused = keep?.take(key, turns);
			let input: string | readonly PromptPart[] = prompt;
			if (reused) {
				const parts = agyNewEntryParts(turns.slice(reused.count));
				if (textChars(parts) > PROMPT_CHARS) {
					closeSession(reused.session);
					reused = undefined;
				} else input = parts;
			}
			if (reused) session = reused.session;
			else {
				const opened = await startSession();
				if (opened === "aborted" || signal?.aborted) return fail("aborted", "Request was aborted");
				session = opened;
			}
			let outcome = await runOnce(session, input);
			// A kept session that fails or answers nothing before anything streamed (agy still settling its last turn, or past
			// what it accepts) is closed for a fresh one holding the whole transcript.
			if (reused && !outcome.aborted && !signal?.aborted && partial.content.length === 0 && !outcome.nativeCall && (outcome.error || declined(outcome))) {
				closeSession(session);
				session = undefined;
				contextUsed = undefined;
				const opened = await startSession();
				if (opened === "aborted" || signal?.aborted) return fail("aborted", "Request was aborted");
				session = opened;
				outcome = await runOnce(session, prompt);
			}
			// The shared server died under this turn before anything streamed: start a fresh one and run it again, once.
			if (outcome.lost && !signal?.aborted && partial.content.length === 0) {
				const reopened = await startSession(false);
				if (reopened === "aborted" || signal?.aborted) return fail("aborted", "Request was aborted");
				session = reopened;
				outcome = await runOnce(session, prompt);
			}
			let usage = outcome.usage;
			if (outcome.aborted || signal?.aborted) return fail("aborted", "Request was aborted", usage);
			// A native tool call: correct it once in the same session (it keeps the transcript and its cache) rather
			// than failing back to the engine, which would resend the whole transcript to a fresh session.
			if (useTools && outcome.nativeCall) {
				nativeCorrected = true;
				outcome = await runOnce(session, nativeRetryNote(outcome.nativeCall), !partial.content.some((b) => b.type === "text"));
				usage = addUsage(usage, outcome.usage);
				if (outcome.aborted || signal?.aborted) return fail("aborted", "Request was aborted", usage);
			}
			if (outcome.error) return fail("error", `agy failed: ${outcome.error}`, usage);
			// No text, no calls and no usage: agy declined the prompt without saying why, as it does past its context limit.
			if (!outcome.text.trim() && outcome.recoveredCalls.length === 0 && usage.totalTokens === 0) return fail("error", `agy failed: ${AGY_P_EMPTY_REPLY}`, usage);
			// agy prints its quota notice as the reply; it is a failure, not an answer.
			if (outcome.recoveredCalls.length === 0 && isQuotaNotice(outcome.text)) return fail("error", `agy failed: ${outcome.text.trim().replace(/\s+/g, " ")}`, usage);

			let stopReason: "stop" | "length" | "toolUse" = outcome.stopReason === "max_tokens" ? "length" : "stop";
			if (useTools) {
				const fromOutcome = (o: RunOutcome): { text: string; calls: ToolCall[] } | undefined =>
					o.recoveredCalls.length > 0
						? { text: looksLikeReplyAttempt(o.text) ? "" : o.text.trim(), calls: o.recoveredCalls }
						: parseAgyReply(o.text, tools);
				let reply = fromOutcome(outcome);
				if (!reply) {
					// Same session, so the model still has the transcript: only the correction is sent. Text the first
					// attempt already streamed is not streamed again.
					outcome = await runOnce(session, RETRY_NOTE, !partial.content.some((b) => b.type === "text"));
					usage = addUsage(usage, outcome.usage);
					if (outcome.aborted || signal?.aborted) return fail("aborted", "Request was aborted", usage);
					if (outcome.error) return fail("error", `agy failed: ${outcome.error}`, usage);
					reply = fromOutcome(outcome);
				}
				// Still not the format. A botched attempt at it (JSON naming an unknown action, a truncated object) is an
				// error the engine retries; plain prose is kept.
				if (!reply && looksLikeReplyAttempt(outcome.text)) return fail("error", `agy failed: ${AGY_P_BAD_REPLY}`, usage);
				const { text, calls } = reply ?? { text: outcome.text, calls: [] };
				// The parsed reply is the answer. Text that streamed is normally the same; where it is not, the block takes it.
				const streamed = partial.content.findIndex((b) => b.type === "text");
				if (streamed < 0) {
					if (text) emitText(text);
				} else if (text) (partial.content[streamed] as TextContent).text = text;
				else partial.content.splice(streamed, 1);
				for (const call of calls) {
					const contentIndex = partial.content.length;
					partial.content.push({ ...call, arguments: {} });
					stream.push({ type: "toolcall_start", contentIndex, partial: snapshot() });
					partial.content[contentIndex] = call;
					stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: snapshot() });
					stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: snapshot() });
				}
				stopReason = calls.length > 0 ? "toolUse" : "stop";
			} else if (!partial.content.some((b) => b.type === "text") && outcome.text) {
				emitText(outcome.text);
			}
			const message: AssistantMessage = { ...snapshot(), usage, stopReason };
			// Kept for the conversation's next call unless it was cut off, may not have settled, holds a cancelled native call,
			// or is close to what agy accepts. A session that took a format correction is kept too: it is matched by the
			// conversation's entries, and resending the whole transcript costs more than the stray reply it holds.
			const held = contextUsed ?? outcome.usage.input + outcome.usage.cacheRead + outcome.usage.cacheWrite + outcome.usage.output;
			if (keep && session && !nativeCorrected && stopReason !== "length" && !outcome.unsettled && outcome.recoveredCalls.length === 0 && held < REUSE_MAX_CONTEXT && !session.conn.closed) {
				keep.put({ session, key, count: turns.length + 1, digest: digestOf([...turns, message]) });
				kept = true;
			}
			stream.push({ type: "done", reason: stopReason, message });
			stream.end(message);
		} catch (error) {
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			fail("error", `agy failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (!kept) closeSession(session);
		}
	});
	return stream;
}

/**
 * Runs models through one long-lived Antigravity CLI ACP server (`agy acp`), authenticated by the CLI's own login.
 * The server starts on the first call and is shared by every call after it, avoiding per-call language-server start-up.
 * It runs a minimal custom agent with `tools: []` in a throwaway workspace, against a mirror of the Antigravity data
 * directory with no MCP servers (`mirrorGeminiDir`). A session carries nexo's system prompt via
 * `_meta.antigravity.systemPrompt.append` and takes the base model and `thought_level` from reasoning effort. A call
 * normally opens a fresh session with the whole transcript, the latest turns' reasoning carried as <notes>
 * (`agyTranscriptParts`), and closes it afterwards. With session reuse on (`session.reuseAgySession`,
 * `$NEXO_AGY_P_REUSE_SESSION`), a tools turn's session stays open, the turn ends as soon as its reply object is whole,
 * and the conversation's next call sends that session only the new entries (`AgySessionCache`). Any native tool call
 * cancels the turn and is corrected once in the same session. Nexo tools are described in the prompt and parsed as
 * `{ text, tool_calls }` (one correction retry when it does not parse); `text` streams as it is written. Token counts
 * are reported from ACP usage while cost stays $0.
 */
export function agyPProvider(options: AgyPProviderOptions = {}): Provider {
	const run = options.run ?? spawnRunner(options.command ?? agyCommand());
	const geminiDir = options.geminiDir === undefined ? join(homedir(), ".gemini") : options.geminiDir;
	let current: Promise<AcpConnection> | undefined;
	const getConn = (): Promise<AcpConnection> => {
		if (current) return current;
		const opened: Promise<AcpConnection> = AcpConnection.open(
			run,
			() => {
				if (current === opened) current = undefined;
			},
			geminiDir,
		);
		current = opened;
		opened.catch(() => {
			if (current === opened) current = undefined;
		});
		return opened;
	};
	const sessions = new AgySessionCache();
	/** The environment variable wins, then the call's own switch (the engine passes the config's), then the provider option. */
	const reuse = (opts?: SimpleStreamOptions): AgySessionCache | undefined => {
		const env = process.env[AGY_P_REUSE_ENV];
		const meta = opts?.metadata?.[AGY_P_REUSE_META];
		const on = env === "1" || env === "0" ? env === "1" : typeof meta === "boolean" ? meta : (options.reuseSessions ?? false);
		return on ? sessions : undefined;
	};
	const api = {
		stream: (model: Model<string>, context: TranscriptContext, opts?: SimpleStreamOptions) => streamAgyP(getConn, model, context, opts, reuse(opts)),
		streamSimple: (model: Model<string>, context: TranscriptContext, opts?: SimpleStreamOptions) => streamAgyP(getConn, model, context, opts, reuse(opts)),
	};
	return createProvider({
		id: AGY_P_PROVIDER,
		name: "Antigravity CLI (agy acp)",
		auth: {
			apiKey: {
				name: "Antigravity CLI login",
				resolve: async () => ({ auth: {}, source: "agy CLI login" }),
			},
		},
		models: agyPModels(AGY_MODELS),
		api,
	});
}
