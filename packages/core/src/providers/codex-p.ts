import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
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
	type Tool,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { CliModel, CliModelLister } from "./cli-models.ts";
import { NEXT_TURN_NOTE, type PromptPart, partsText, pushText, renderEntries, renderEntryParts, renderTranscriptParts } from "./claude-p.ts";
import { type ServerProcess, type ServerRequest, type SpawnedProcess, type SpawnRequest, spawnGroup, spawnServer } from "./process-runner.ts";
import { ReplyTextExtractor } from "./reply-text.ts";

/** Provider id: models are referenced as `codex-p/<model>`, e.g. `codex-p/gpt-6-astra`. */
export const CODEX_P_PROVIDER = "codex-p";
const CODEX_P_API = "codex-p";
/** Environment variable naming the Codex executable; `codex` on the PATH otherwise. */
export const CODEX_P_COMMAND_ENV = "NEXO_CODEX_P_COMMAND";
/** Environment variable that, set to `exec`, runs every call as its own `codex exec` instead of on the shared app-server. */
export const CODEX_P_TRANSPORT_ENV = "NEXO_CODEX_P_TRANSPORT";
/** Environment variable overriding how long a turn may stay silent before it is interrupted (milliseconds). */
export const CODEX_P_IDLE_ENV = "NEXO_CODEX_P_IDLE_MS";
/** Environment variable that, set to `1` or `0`, turns thread reuse (see `SessionCache`) on or off whatever the config says. */
export const CODEX_P_REUSE_ENV = "NEXO_CODEX_P_REUSE_SESSION";
/** Request `metadata` key carrying the config's `session.reuseCodexSession` for this call (a boolean). */
export const CODEX_P_REUSE_META = "nexoCodexReuseSession";
/** Environment variable that, set to `1` or `0`, turns base-thread forks (see `openThread`) on or off. */
export const CODEX_P_FORKS_ENV = "NEXO_CODEX_P_FORKS";

/**
 * Silence after which a turn is interrupted. Longer than kiro-p's 120 s: at low and medium effort Codex often streams
 * no reasoning text, so a long think is silent until the answer starts.
 */
const IDLE_MS_DEFAULT = 600_000;
/** How long an interrupted turn gets to settle before the server is considered stuck and killed. */
const CANCEL_GRACE_MS = 5_000;
/** Threads kept loaded for reuse at once; the oldest is unloaded first. */
const REUSE_MAX = 16;
/** Share of the context window past which a thread is not kept, so Codex never compacts a kept thread on its own. */
const REUSE_MAX_SHARE = 0.7;
/** Fork bases (persisted threads) one server keeps; the oldest is deleted first. */
const BASE_MAX = 16;

/** `model_reasoning_effort` values passed through; pi's `minimal` maps to `low`, which every Codex model accepts. */
const EFFORTS = new Set(["low", "medium", "high", "xhigh"]);

/** Codex features that add tools or prompt sections. All are off, so the model sees only nexo's instructions and actions. */
const DISABLED_FEATURES = [
	"shell_tool",
	"unified_exec",
	"code_mode",
	"code_mode_host",
	"apps",
	"browser_use",
	"computer_use",
	"in_app_browser",
	"image_generation",
	"view_image",
	"sleep_tool",
	"skill_search",
	"tool_suggest",
	"multi_agent",
	"goals",
	"plugins",
	"hooks",
	"request_permissions_tool",
	"default_mode_request_user_input",
];
/** `-c` overrides that drop Codex's own prompt sections (web search, skills, permissions, environment, apps, modes). */
const PROMPT_SECTIONS_OFF = [
	'web_search="disabled"',
	"skills.include_instructions=false",
	"include_permissions_instructions=false",
	"include_environment_context=false",
	"include_apps_instructions=false",
	"include_collaboration_mode_instructions=false",
];
/**
 * `-c` overrides for the app-server, which has no `--ignore-user-config`: no approval prompts, no notify program after
 * each turn and no prompt history file. MCP servers are turned off by name (see `userMcpServers`).
 */
const APP_SERVER_OVERRIDES = ['approval_policy="never"', "notify=[]", 'history.persistence="none"'];
/** Base instructions when the request has no system prompt; Codex's own would otherwise apply. */
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
/**
 * Thread items that mean the model reached a tool of Codex's own, which codex-p never offers: the turn is stopped. That
 * ends the turn, not the call. Under `approval_policy="never"` Codex refuses an MCP tool that needs approval but runs
 * one annotated `readOnlyHint` at once, before `item/started` arrives (Codex 0.174), which is why the user's MCP servers
 * are turned off as well (see `userMcpServers`).
 */
const NATIVE_ITEMS = new Set([
	"commandExecution",
	"fileChange",
	"mcpToolCall",
	"dynamicToolCall",
	"collabAgentToolCall",
	"subAgentActivity",
	"webSearch",
	"imageGeneration",
	"imageView",
	"sleep",
]);

/** The JSON `codex debug models` prints: `{ models: [{ slug, base_instructions, tool_mode, ... }] }`. */
export type CodexCatalog = { models: Record<string, unknown>[] } & Record<string, unknown>;

export type CodexPRequest = SpawnRequest;
export type CodexPProcess = SpawnedProcess;
export type CodexPRunner = (request: CodexPRequest) => CodexPProcess;
export type CodexPServerRequest = ServerRequest;
export type CodexPServerProcess = ServerProcess;
export type CodexPServerRunner = (request: CodexPServerRequest) => CodexPServerProcess;

export interface CodexPProviderOptions {
	/** Executable to run; defaults to `$NEXO_CODEX_P_COMMAND`, then `codex`. */
	command?: string;
	/** Replaces spawning `codex exec` and `codex debug models` (tests). */
	run?: CodexPRunner;
	/** Replaces spawning `codex app-server` (tests). */
	serve?: CodexPServerRunner;
	/** Replaces loading the model catalog with `codex debug models` (tests). */
	catalog?: () => Promise<CodexCatalog>;
	/** `app-server` (the default) or `exec`; `$NEXO_CODEX_P_TRANSPORT` wins. */
	transport?: "app-server" | "exec";
	/** Thread reuse for calls that do not say (no `metadata` switch, no `$NEXO_CODEX_P_REUSE_SESSION`); off by default. */
	reuseSessions?: boolean;
	/** Base-thread forks (see `openThread`); on by default, `$NEXO_CODEX_P_FORKS` wins. */
	forks?: boolean;
	/** Codex's home, read for the MCP servers its config.toml defines; `$CODEX_HOME`, then `~/.codex`. */
	codexHome?: string;
	/** Parent of the servers' thread directories (tests); `nexo-codex-p-threads` in the OS temp dir otherwise. */
	threadsRoot?: string;
}

/** The models pi-ai lists for ChatGPT-login Codex, re-homed under `codex-p`. */
function codexPModels(): Model<string>[] {
	// `compat` holds OpenAI Responses quirks that do not apply to the codex-p api.
	return getBuiltinModels("openai-codex").map(({ compat: _compat, ...m }): Model<string> => ({
		...m,
		name: `${m.name} (codex CLI)`,
		api: CODEX_P_API,
		provider: CODEX_P_PROVIDER,
		baseUrl: "",
		input: ["text", "image"],
	}));
}

/** Reads `codex debug models`. Models Codex hides from its own picker (reviewers, old versions) are left out. */
export function parseCodexModels(stdout: string): CliModel[] {
	const parsed: unknown = JSON.parse(stdout);
	if (!isCatalog(parsed)) throw new Error("codex printed no model catalog");
	return parsed.models.flatMap((m) => {
		if (typeof m.slug !== "string" || m.visibility !== "list") return [];
		const levels = Array.isArray(m.supported_reasoning_levels) ? (m.supported_reasoning_levels as { effort?: unknown }[]) : [];
		return [
			{
				id: m.slug,
				...(typeof m.display_name === "string" ? { name: m.display_name } : {}),
				...(typeof m.context_window === "number" ? { contextWindow: m.context_window } : {}),
				efforts: levels.flatMap((l) => (typeof l?.effort === "string" ? [l.effort] : [])),
			},
		];
	});
}

/**
 * pi-ai's Codex models, which carry prices, plus the ones only the CLI lists yet, at zero cost until pi-ai knows them.
 * None is dropped: Codex also runs models it hides from its list.
 */
function codexPModelsWith(listed: readonly CliModel[]): Model<string>[] {
	const known = codexPModels();
	const ids = new Set(known.map((m) => m.id));
	const added = listed
		.filter((m) => !ids.has(m.id))
		.map(({ id, name, contextWindow, efforts = [] }): Model<string> => {
			const level = (effort: string): string | null => (efforts.includes(effort) ? effort : null);
			return {
				id,
				name: `${name ?? id} (codex CLI)`,
				api: CODEX_P_API,
				provider: CODEX_P_PROVIDER,
				baseUrl: "",
				reasoning: efforts.length > 0,
				thinkingLevelMap: { off: null, minimal: level("low"), low: level("low"), medium: level("medium"), high: level("high"), xhigh: level("xhigh"), max: level("max") },
				input: ["text", "image"],
				contextWindow: contextWindow ?? 272_000,
				maxTokens: 128_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
		});
	return [...known, ...added];
}

const codexCommand = (): string => process.env[CODEX_P_COMMAND_ENV] ?? "codex";

/** Asks the Codex CLI for its models (about 1 s, no model call). */
export const CODEX_MODEL_LISTER: CliModelLister = { command: codexCommand, args: ["debug", "models"], parse: parseCodexModels, build: codexPModelsWith };

/** File extension for an attached image's type. */
const IMAGE_EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

function plainSchema(tool: Tool): JsonObject {
	return JSON.parse(JSON.stringify(tool.parameters)) as JsonObject;
}

/** Developer-instructions section describing the tools and the `{ text, tool_calls }` reply the output schema enforces. */
export function codexToolsSection(tools: readonly Tool[]): string {
	const defs = tools.map((t) => JSON.stringify({ name: t.name, description: t.description, parameters: plainSchema(t) })).join("\n");
	return [
		"# Actions",
		"",
		"Every reply must be one JSON object matching the response schema: `text` (what you say to the user, may be empty) and `tool_calls` (actions for the caller to run now, each `{ name, arguments_json }`, where `arguments_json` is a JSON-encoded object matching that action's parameters).",
		"Do not run shell commands or use any tool of your own. The caller runs the actions you list and sends the results back in the next turn as <tool_result> entries. When you are finished, leave `tool_calls` empty and put the final answer in `text`.",
		"Your own working directory is an empty scratch directory unrelated to the caller's. Never resolve paths against it: pass relative paths exactly as given, and use only absolute paths that the conversation itself names.",
		"",
		"Available actions, one JSON definition per line:",
		defs,
	].join("\n");
}

/**
 * Reply schema for a tools turn (`outputSchema` on the app-server, `--output-schema` for `codex exec`). Codex enforces
 * OpenAI strict structured outputs, which reject optional properties, so arguments travel as a JSON string and are
 * parsed here; pi validates them against the tool.
 */
export function codexReplySchema(tools: readonly Tool[]): JsonObject {
	return {
		type: "object",
		properties: {
			text: { type: "string" },
			tool_calls: {
				type: "array",
				items: {
					type: "object",
					properties: { name: { type: "string", enum: tools.map((t) => t.name) }, arguments_json: { type: "string" } },
					required: ["name", "arguments_json"],
					additionalProperties: false,
				},
			},
		},
		required: ["text", "tool_calls"],
		additionalProperties: false,
	};
}

let callSeq = 0;
function toolCallId(): string {
	callSeq = (callSeq + 1) % 1_000_000;
	return `codex_p_${Date.now().toString(36)}_${callSeq}`;
}

/** Parses the final agent message of a tools turn. Unparseable arguments become `{}` so pi's validation reports them to the model. */
export function parseCodexReply(raw: string): { text: string; calls: ToolCall[] } {
	let obj: { text?: unknown; tool_calls?: unknown };
	try {
		obj = JSON.parse(raw) as typeof obj;
	} catch {
		return { text: raw, calls: [] };
	}
	const text = typeof obj?.text === "string" ? obj.text : "";
	const calls: ToolCall[] = [];
	if (Array.isArray(obj?.tool_calls)) {
		for (const c of obj.tool_calls as { name?: unknown; arguments_json?: unknown; arguments?: unknown }[]) {
			if (typeof c?.name !== "string") continue;
			let args: unknown = c.arguments;
			if (typeof c.arguments_json === "string") {
				try {
					args = JSON.parse(c.arguments_json);
				} catch {
					args = undefined;
				}
			}
			const argObj = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as JsonObject) : {};
			calls.push({ type: "toolCall", id: toolCallId(), name: c.name, arguments: argObj });
		}
	}
	return { text, calls };
}

interface CodexUsage {
	input_tokens?: number;
	cached_input_tokens?: number;
	cache_write_input_tokens?: number;
	output_tokens?: number;
}

/** The app-server's `TokenUsageBreakdown`: the counts `codex exec` reports, camelCased. */
interface TokenBreakdown {
	totalTokens?: number;
	inputTokens?: number;
	cachedInputTokens?: number;
	cacheWriteInputTokens?: number;
	outputTokens?: number;
}

function fromBreakdown(b: TokenBreakdown | undefined): CodexUsage | undefined {
	return b && { input_tokens: b.inputTokens, cached_input_tokens: b.cachedInputTokens, cache_write_input_tokens: b.cacheWriteInputTokens, output_tokens: b.outputTokens };
}

/** Codex reports `input_tokens` including the cached part; pi counts them separately. */
function toUsage(model: Model<string>, u: CodexUsage | undefined): Usage {
	const cached = u?.cached_input_tokens ?? 0;
	const usage: Usage = {
		input: Math.max(0, (u?.input_tokens ?? 0) - cached),
		output: u?.output_tokens ?? 0,
		cacheRead: cached,
		cacheWrite: u?.cache_write_input_tokens ?? 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	usage.cost = calculateCost(model, usage);
	return usage;
}

function effortFlag(reasoning: SimpleStreamOptions["reasoning"]): string | undefined {
	if (!reasoning) return undefined;
	const effort = reasoning === "minimal" ? "low" : reasoning;
	return EFFORTS.has(effort) ? effort : undefined;
}

function lastLine(text: string): string {
	return text.trim().split("\n").at(-1)?.trim() ?? "";
}

function readText(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

type CodexEvent = {
	type?: string;
	message?: string;
	error?: { message?: string };
	usage?: CodexUsage;
	item?: { type?: string; text?: string };
};

function isCatalog(value: unknown): value is CodexCatalog {
	return typeof value === "object" && value !== null && Array.isArray((value as { models?: unknown }).models);
}

/** Loads the catalog the installed Codex CLI uses (about 1 s, no model call). */
async function readCatalog(run: CodexPRunner): Promise<CodexCatalog> {
	const proc = run({ args: ["debug", "models"], stdin: "", cwd: tmpdir() });
	const lines: string[] = [];
	for await (const line of proc.lines) lines.push(line);
	const exit = await proc.exit;
	let parsed: unknown;
	try {
		parsed = JSON.parse(lines.join("\n"));
	} catch {
		parsed = undefined;
	}
	if (exit.code !== 0 || !isCatalog(parsed)) throw new Error(`codex debug models failed: ${lastLine(exit.stderr) || `exit code ${exit.code ?? "null"}`}`);
	return parsed;
}

function strippedEntry(entry: Record<string, unknown>, instructions: string): Record<string, unknown> {
	const { multi_agent_version: _agents, model_messages: _messages, apply_patch_tool_type: _patch, ...rest } = entry;
	return {
		...rest,
		base_instructions: instructions,
		tool_mode: "direct_model_only",
		shell_type: "disabled",
		experimental_supported_tools: [],
		supports_search_tool: false,
	};
}

/**
 * Rewrites the model's catalog entry so Codex sends only nexo's instructions and no tools of its own: `base_instructions`
 * replaces Codex's 21k-char prompt, `direct_model_only` and `shell_type: disabled` drop the code-mode `exec` and shell
 * tools, and removing `multi_agent_version` and `apply_patch_tool_type` drops the sub-agent and patch tools. These are
 * undocumented catalog fields, found with `codex debug prompt-input` on Codex 0.167.2 and checked again on 0.174.0; a
 * Codex update may rename them.
 */
export function strippedCatalog(catalog: CodexCatalog, slug: string, instructions: string): CodexCatalog {
	const entry = catalog.models.find((m) => m.slug === slug);
	if (!entry) throw new Error(`model ${slug} is not in the Codex CLI's model catalog (codex debug models)`);
	return { ...catalog, models: catalog.models.map((m) => (m === entry ? strippedEntry(m, instructions) : m)) };
}

/** Every model stripped as `strippedCatalog` does, for the shared app-server: each thread brings its own `baseInstructions`. */
export function strippedCatalogAll(catalog: CodexCatalog): CodexCatalog {
	return { ...catalog, models: catalog.models.map((m) => strippedEntry(m, DEFAULT_INSTRUCTIONS)) };
}

/** Reads a TOML dotted key (`a."b.c".'d'`) at the start of `text`: its segments and the index after it, or undefined. */
function readKeyPath(text: string): { path: string[]; end: number } | undefined {
	const path: string[] = [];
	let i = 0;
	const skipSpace = (): void => {
		while (text[i] === " " || text[i] === "\t") i++;
	};
	for (;;) {
		skipSpace();
		const rest = text.slice(i);
		const segment = /^"(?:[^"\\]|\\.)*"/.exec(rest)?.[0] ?? /^'[^']*'/.exec(rest)?.[0] ?? /^[A-Za-z0-9_-]+/.exec(rest)?.[0];
		if (!segment) return undefined;
		if (segment.startsWith('"')) {
			try {
				path.push(JSON.parse(segment) as string);
			} catch {
				return undefined;
			}
		} else path.push(segment.startsWith("'") ? segment.slice(1, -1) : segment);
		i += segment.length;
		skipSpace();
		if (text[i] !== ".") return { path, end: i };
		i++;
	}
}

/**
 * Names of the MCP servers a Codex config.toml defines: `[mcp_servers.<name>]` tables and their sub-tables,
 * `<name> = ...` entries under `[mcp_servers]`, and `mcp_servers.<name>.<key>` lines before the first table, whether
 * the name is bare, quoted or literal. Plugin servers are not in the file and must not be named: an override would
 * create an entry with no transport, and Codex refuses to start ("invalid transport"). `--disable plugins` turns those off.
 */
export function userMcpServers(toml: string): string[] {
	const names = new Set<string>();
	/** Key path of the current table: empty before the first header, undefined in an array of tables. */
	let table: string[] | undefined = [];
	for (const raw of toml.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("[")) {
			const key = line.startsWith("[[") ? undefined : readKeyPath(line.slice(1));
			// An array of tables (`[[x]]`) or an unreadable header holds no MCP server, and its keys are not top-level ones.
			table = key && line.slice(1 + key.end).trimStart().startsWith("]") ? key.path : undefined;
			if (table?.[0] === "mcp_servers" && table[1] !== undefined) names.add(table[1]);
			continue;
		}
		if (!table) continue;
		const key = readKeyPath(line);
		if (!key || !line.slice(key.end).trimStart().startsWith("=")) continue;
		const path = [...table, ...key.path];
		if (path[0] === "mcp_servers" && path[1] !== undefined) names.add(path[1]);
	}
	return [...names];
}

/**
 * The `-c` override that turns the named MCP servers off, or undefined for none. It is one inline table, which Codex
 * merges into the servers' own entries. A dotted key cannot address a quoted name (Codex splits it at every dot, quotes
 * included, and the entry it creates has no transport, so the server refuses to start), and a second
 * `-c mcp_servers={...}` replaces the first instead of merging with it. Checked on Codex 0.174.
 */
export function mcpServersOff(names: readonly string[]): string | undefined {
	if (names.length === 0) return undefined;
	return `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
}

function appServerArgs(catalogFile: string, mcpServers: readonly string[]): string[] {
	// A JSON string literal is also a valid TOML basic string, which is how `-c` parses the value.
	const args = ["app-server", "-c", `model_catalog_json=${JSON.stringify(catalogFile)}`];
	for (const override of APP_SERVER_OVERRIDES) args.push("-c", override);
	const mcpOff = mcpServersOff(mcpServers);
	if (mcpOff) args.push("-c", mcpOff);
	for (const override of PROMPT_SECTIONS_OFF) args.push("-c", override);
	for (const feature of DISABLED_FEATURES) args.push("--disable", feature);
	return args;
}

const liveDirs = new Set<string>();
/** Thread directories of the servers open in this process; any other under the root belongs to a server that is gone. */
const liveThreadDirs = new Set<string>();
let exitHandlerRegistered = false;

function registerExitHandler(): void {
	if (exitHandlerRegistered) return;
	exitHandlerRegistered = true;
	// process-runner kills the server processes on exit; this removes their directories.
	process.on("exit", () => {
		for (const dir of liveDirs) rmSync(dir, { recursive: true, force: true });
	});
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The fields of app-server notifications that codex-p reads. */
interface Notice {
	threadId?: string;
	turnId?: string;
	itemId?: string;
	delta?: string;
	message?: string;
	willRetry?: boolean;
	error?: { message?: string };
	item?: { type?: string; id?: string; text?: string; summary?: string[]; content?: string[] };
	turn?: { id?: string; status?: string; error?: { message?: string } | null };
	tokenUsage?: { last?: TokenBreakdown; modelContextWindow?: number | null };
}
type Listener = (method: string, params: Notice) => void;
/** Pseudo-notification a thread's listener gets when the server goes away; `message` says why. */
const CLOSED = "nexo/closed";

/** A thread on one server, as codex-p tracks it. */
interface CodexThread {
	server: CodexAppServer;
	id: string;
	/** Written to Codex's session store (it was started as a fork base), so it is deleted rather than unloaded at the end. */
	persisted: boolean;
	/** A persisted thread that is no longer a fork base: deleted once released. */
	retired: boolean;
	/** In use by a call or kept by the session cache. */
	held: boolean;
}

/** The persisted thread whose forks a key's calls start from, and the turn they are forked before. */
interface ForkBase {
	thread: CodexThread;
	firstTurnId: string;
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

type ThreadResult = { thread?: { id?: string; preview?: string } };

/**
 * One long-lived `codex app-server`. Requests are matched to responses by id, notifications are routed by thread id,
 * and everything waiting fails at once when the process goes away.
 */
class CodexAppServer {
	closed = false;
	/** Holds the stripped catalog; removed when the server closes. */
	readonly dir: string;
	/** The threads' working directory, kept empty. Its name ties persisted threads to this server (see `sweep`). */
	readonly threadDir: string;
	readonly catalog: CodexCatalog;
	/** Fork bases by key (model and instructions), oldest first; a pending entry is a base whose first turn is starting. */
	readonly bases = new Map<string, Promise<ForkBase | undefined>>();
	/** A fork came back with history (see `openThread`): calls on this server start plain threads from then on. */
	forksOff = false;
	private nextId = 0;
	/** Requests and turns in flight; the host is held open while there are any. */
	private busy = 0;
	private readonly pending = new Map<number, Pending>();
	private readonly listeners = new Map<string, Listener>();
	private readonly proc: CodexPServerProcess;
	private readonly onClose: () => void;

	private constructor(proc: CodexPServerProcess, dir: string, threadDir: string, catalog: CodexCatalog, onClose: () => void) {
		this.proc = proc;
		this.dir = dir;
		this.threadDir = threadDir;
		this.catalog = catalog;
		this.onClose = onClose;
	}

	/** Starts the server with every catalog model stripped and the user's MCP servers off, and completes the handshake. */
	static async open(serve: CodexPServerRunner, catalog: CodexCatalog, paths: { codexHome: string; threadsRoot: string }, onClose: () => void): Promise<CodexAppServer> {
		registerExitHandler();
		const dir = await mkdtemp(join(tmpdir(), "nexo-codex-p-"));
		liveDirs.add(dir);
		const threadDir = join(paths.threadsRoot, `${process.pid}.${randomBytes(4).toString("hex")}`);
		mkdirSync(threadDir, { recursive: true });
		liveThreadDirs.add(threadDir);
		const catalogFile = join(dir, "model-catalog.json");
		await writeFile(catalogFile, JSON.stringify(strippedCatalogAll(catalog)), "utf8");
		const mcpServers = userMcpServers(readText(join(paths.codexHome, "config.toml")));
		const proc = serve({ args: appServerArgs(catalogFile, mcpServers), cwd: dir });
		const server = new CodexAppServer(proc, dir, threadDir, catalog, onClose);
		void server.pump();
		void proc.exit.then((exit) => server.shutdown(new Error(lastLine(exit.stderr) || `codex app-server exited with code ${exit.code ?? "null"}`)));
		try {
			// experimentalApi: `thread/fork` takes `beforeTurnId` only from clients that opt in.
			await server.request("initialize", { clientInfo: { name: "nexo", title: null, version: "0" }, capabilities: { experimentalApi: true, requestAttestation: false } });
		} catch (error) {
			server.shutdown(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
		server.notify("initialized");
		void server.sweep(paths.threadsRoot);
		return server;
	}

	private async pump(): Promise<void> {
		try {
			for await (const line of this.proc.lines) this.handle(line);
		} catch {
			// the stream was torn down with the process
		}
		// The exit, which normally follows at once, says why (its stderr); wait for it briefly.
		const exit = await Promise.race([this.proc.exit, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1_000).unref())]);
		this.shutdown(new Error((exit && lastLine(exit.stderr)) || "codex app-server closed its output"));
	}

	private handle(line: string): void {
		if (!line.trim()) return;
		let m: { id?: number | string; method?: string; params?: Notice; result?: unknown; error?: { code?: number; message?: string } };
		try {
			m = JSON.parse(line);
		} catch {
			return;
		}
		if (m.id !== undefined && m.method) {
			// A server-to-client request (an approval, a question for the user): none applies, so each is refused at once.
			this.send({ id: m.id, error: { code: -32601, message: "codex-p answers no server requests" } });
			return;
		}
		if (m.id !== undefined) {
			const id = Number(m.id);
			const p = this.pending.get(id);
			if (!p) return;
			this.pending.delete(id);
			this.release();
			if (m.error) p.reject(new Error(m.error.message ?? `error ${m.error.code ?? ""}`));
			else p.resolve(m.result);
			return;
		}
		const threadId = m.params?.threadId;
		if (m.method && typeof threadId === "string") this.listeners.get(threadId)?.(m.method, m.params ?? {});
	}

	private send(message: object): void {
		try {
			this.proc.write(JSON.stringify(message));
		} catch {
			// a dead process is reported through exit
		}
	}

	/** Marks a request or turn in flight: the host stays alive until it settles. */
	acquire(): void {
		if (this.busy++ === 0 && !this.closed) this.proc.hold?.(true);
	}

	/** Idle server: lets the host exit (the exit handlers kill the server). */
	release(): void {
		if (this.busy > 0 && --this.busy === 0 && !this.closed) this.proc.hold?.(false);
	}

	request(method: string, params: object): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("codex app-server is not running"));
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.acquire();
			this.pending.set(id, { resolve, reject });
			this.send({ id, method, params });
		});
	}

	notify(method: string, params?: object): void {
		this.send(params ? { method, params } : { method });
	}

	/** A request sent without waiting and not counted as in flight, so it never holds the host open; the reply is ignored. */
	fire(method: string, params: object): void {
		if (this.closed) return;
		this.send({ id: ++this.nextId, method, params });
	}

	listen(threadId: string, fn: Listener): void {
		this.listeners.set(threadId, fn);
	}

	unlisten(threadId: string): void {
		this.listeners.delete(threadId);
	}

	adopt(id: string, persisted: boolean): CodexThread {
		return { server: this, id, persisted, retired: false, held: true };
	}

	/** A thread a call or the session cache let go: unloaded, or deleted when it is a persisted thread nothing needs. */
	releaseThread(thread: CodexThread): void {
		thread.held = false;
		if (thread.persisted && thread.retired) this.fire("thread/delete", { threadId: thread.id });
		else this.fire("thread/unsubscribe", { threadId: thread.id });
	}

	/** A persisted thread that stopped being a fork base: deleted now, or when whoever holds it lets go. */
	private retire(thread: CodexThread): void {
		thread.retired = true;
		if (!thread.held) this.fire("thread/delete", { threadId: thread.id });
	}

	/**
	 * Claims `key`'s fork base for a thread about to run its first turn. Calls that miss in the meantime wait for it
	 * rather than persist threads of their own. Settle with the base once its first turn has an id, or with nothing if
	 * that failed.
	 */
	claimBase(key: string): (base: ForkBase | undefined) => void {
		let resolve!: (base: ForkBase | undefined) => void;
		const claimed = new Promise<ForkBase | undefined>((r) => {
			resolve = r;
		});
		this.bases.set(key, claimed);
		if (this.bases.size > BASE_MAX) {
			const oldest = this.bases.keys().next().value as string;
			const evicted = this.bases.get(oldest);
			this.bases.delete(oldest);
			void evicted?.then((base) => base && this.retire(base.thread));
		}
		let settled = false;
		return (base) => {
			if (settled) return;
			settled = true;
			if (!base && this.bases.get(key) === claimed) this.bases.delete(key);
			resolve(base);
		};
	}

	/** Stops forking on this server and retires every base: deleted now, or when whoever holds it lets go. */
	disableForks(): void {
		this.forksOff = true;
		const claims = [...this.bases.values()];
		this.bases.clear();
		for (const claimed of claims) void claimed.then((base) => base && this.retire(base.thread));
	}

	/** Marks a base as just used, so it is evicted last. */
	touchBase(key: string, claimed: Promise<ForkBase | undefined>): void {
		if (this.bases.get(key) !== claimed) return;
		this.bases.delete(key);
		this.bases.set(key, claimed);
	}

	/** Forgets a base that could not be forked (deleted outside nexo, say); the key's next new thread becomes its base. */
	dropBase(key: string, claimed: Promise<ForkBase | undefined>, base: ForkBase): void {
		if (this.bases.get(key) === claimed) this.bases.delete(key);
		this.retire(base.thread);
	}

	/**
	 * Deletes the persisted threads (fork bases) that servers now gone left in Codex's session store, found by their
	 * working directory, then those directories. A server's own process deletes its bases only while it runs, so the
	 * bases of every nexo that exited are removed here, by the next server to start.
	 */
	private async sweep(root: string): Promise<void> {
		let names: string[];
		try {
			names = readdirSync(root);
		} catch {
			return;
		}
		for (const name of names) {
			const dir = join(root, name);
			const pid = Number.parseInt(name, 10);
			if (liveThreadDirs.has(dir) || !Number.isInteger(pid) || (pid !== process.pid && pidAlive(pid))) continue;
			try {
				const listed = (await this.request("thread/list", { cwd: dir, limit: 100 })) as { data?: { id?: unknown }[] } | undefined;
				const threads = listed?.data ?? [];
				for (const t of threads) if (typeof t.id === "string") this.fire("thread/delete", { threadId: t.id });
				if (threads.length < 100) rmSync(dir, { recursive: true, force: true });
			} catch {
				// The server went away or refused; the next one tries again.
				return;
			}
		}
	}

	/** Fails everything in flight, stops the process and removes its directory. Safe to call more than once. */
	shutdown(reason: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.onClose();
		for (const p of this.pending.values()) p.reject(reason);
		this.pending.clear();
		const listeners = [...this.listeners.values()];
		this.listeners.clear();
		for (const fn of listeners) fn(CLOSED, { message: reason.message });
		this.proc.kill();
		liveDirs.delete(this.dir);
		// The thread directory stays behind: the next server deletes the persisted threads it names (see `sweep`).
		liveThreadDirs.delete(this.threadDir);
		void rm(this.dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** A thread kept loaded after a turn, for the same conversation's next model call. */
interface Reusable {
	thread: CodexThread;
	/** Model and instructions the thread runs with. */
	key: string;
	/** How many conversation entries the thread has seen, its own last reply included. */
	count: number;
	/** Digest of those entries as rendered, so a conversation that was compacted or trimmed since does not match. */
	digest: string;
}

function digestOf(messages: readonly Message[]): string {
	return createHash("sha256").update(renderEntries(messages)).digest("hex");
}

/** Entries a kept thread has not seen yet, closed with the request for the next turn. */
function newEntries(turns: readonly Message[]): PromptPart[] {
	const parts = renderEntryParts(turns);
	pushText(parts, `\n\n${NEXT_TURN_NOTE}`);
	return parts;
}

/**
 * Threads left loaded after a turn, so the conversation's next model call sends only its new entries instead of the
 * whole transcript. Measured on gpt-6-astra: a follow-up on the same thread took 1.65-1.9 s against 2.3-2.8 s on a new
 * one, and read 2,816 of its ~2,950 input tokens from the cache. A thread is matched by what it has seen, not by a run
 * id: the call's conversation must start with exactly the entries the thread holds. Each thread is handed to one call
 * at a time.
 */
class SessionCache {
	private items: Reusable[] = [];

	/** Removes and returns the thread that already holds a strict prefix of `turns`, the longest such prefix first. */
	take(key: string, turns: readonly Message[]): Reusable | undefined {
		const digests = new Map<number, string>();
		let best: Reusable | undefined;
		for (const item of this.items) {
			if (item.key !== key || item.thread.server.closed || item.count >= turns.length || (best && item.count <= best.count)) continue;
			let digest = digests.get(item.count);
			if (digest === undefined) {
				digest = digestOf(turns.slice(0, item.count));
				digests.set(item.count, digest);
			}
			if (digest === item.digest) best = item;
		}
		this.items = this.items.filter((item) => item !== best && !item.thread.server.closed);
		return best;
	}

	put(item: Reusable): void {
		this.items.push(item);
		if (this.items.length > REUSE_MAX) {
			const evicted = this.items.shift();
			if (evicted) evicted.thread.server.releaseThread(evicted.thread);
		}
	}
}

interface TurnOutcome {
	/** The turn's last agent message: the reply. */
	text: string;
	usage?: TokenBreakdown;
	contextWindow?: number;
	error?: string;
	/** The server went away under the turn (as opposed to the turn failing). */
	lost?: boolean;
	aborted?: boolean;
	/** Codex compacted the thread, so it no longer holds exactly the entries it was matched by. */
	compacted?: boolean;
}

/** A thread for a call's first turn; `started` and `settle` finish a fork-base claim (see `openThread`). */
interface OpenedThread {
	thread: CodexThread;
	started?: (turnId: string) => void;
	settle?: () => void;
}

/** Text block id on a tools turn: the reply's `text` streams into one block whichever agent message carries it. */
const REPLY_ITEM = "reply";

interface AppServerCallSettings {
	sessions?: SessionCache;
	forks: boolean;
	idleMs: number;
}

function streamCodexAppServer(
	getServer: () => Promise<CodexAppServer>,
	model: Model<string>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	settings: AppServerCallSettings,
): AssistantMessageEventStream {
	const { sessions, forks, idleMs } = settings;
	const stream = createAssistantMessageEventStream();
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: toUsage(model, undefined),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	const snapshot = (): AssistantMessage => ({ ...partial, content: [...partial.content] });
	const fail = (reason: "error" | "aborted", message: string, usage?: Usage): void => {
		const error: AssistantMessage = { ...snapshot(), stopReason: reason, errorMessage: message, ...(usage ? { usage } : {}) };
		stream.push({ type: "error", reason, error });
		stream.end(error);
	};
	/** The block deltas go to, and the item (agent message or reasoning) it belongs to. */
	let open: { kind: "text" | "thinking"; itemId: string; index: number } | undefined;
	/** Text blocks by agent message id. */
	const textItems = new Map<string, number>();
	const close = (): void => {
		if (!open) return;
		const block = partial.content[open.index];
		if (block?.type === "text") stream.push({ type: "text_end", contentIndex: open.index, content: block.text, partial: snapshot() });
		else if (block?.type === "thinking") stream.push({ type: "thinking_end", contentIndex: open.index, content: block.thinking, partial: snapshot() });
		open = undefined;
	};
	const pushDelta = (kind: "text" | "thinking", itemId: string, delta: string): void => {
		if (!delta) return;
		if (open?.kind !== kind || open.itemId !== itemId) {
			close();
			open = { kind, itemId, index: partial.content.length };
			partial.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
			if (kind === "text") textItems.set(itemId, open.index);
			stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: open.index, partial: snapshot() });
		}
		const block = partial.content[open.index];
		if (block?.type === "text") block.text += delta;
		else if (block?.type === "thinking") block.thinking += delta;
		stream.push({ type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: open.index, delta, partial: snapshot() });
	};
	/** A block that arrived whole (an item that streamed no deltas). */
	const emitWhole = (kind: "text" | "thinking", body: string): void => {
		close();
		const contentIndex = partial.content.length;
		if (kind === "text") {
			partial.content.push({ type: "text", text: body });
			stream.push({ type: "text_start", contentIndex, partial: snapshot() });
			stream.push({ type: "text_delta", contentIndex, delta: body, partial: snapshot() });
			stream.push({ type: "text_end", contentIndex, content: body, partial: snapshot() });
		} else {
			partial.content.push({ type: "thinking", thinking: body });
			stream.push({ type: "thinking_start", contentIndex, partial: snapshot() });
			stream.push({ type: "thinking_delta", contentIndex, delta: body, partial: snapshot() });
			stream.push({ type: "thinking_end", contentIndex, content: body, partial: snapshot() });
		}
	};
	/** A completed agent message on a plain turn: its block takes the final text (the deltas normally add up to it). */
	const finishText = (itemId: string, text: string): void => {
		const index = textItems.get(itemId);
		if (index === undefined) {
			if (text) emitWhole("text", text);
			return;
		}
		const block = partial.content[index];
		if (block?.type === "text") block.text = text;
		if (open?.index === index) close();
	};
	const emitCall = (call: ToolCall): void => {
		const contentIndex = partial.content.length;
		partial.content.push({ ...call, arguments: {} });
		stream.push({ type: "toolcall_start", contentIndex, partial: snapshot() });
		partial.content[contentIndex] = call;
		stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: snapshot() });
		stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: snapshot() });
	};

	queueMicrotask(async () => {
		const signal = options?.signal;
		if (signal?.aborted) return fail("aborted", "Request was aborted");
		const tools = getCurrentTools(context.messages);
		const useTools = tools.length > 0 && options?.toolChoice !== "none";
		const instructions =
			[getCurrentSystemPrompt(context.messages), useTools ? codexToolsSection(tools) : ""].filter((s) => s.length > 0).join("\n\n") || DEFAULT_INSTRUCTIONS;
		const effort = effortFlag(options?.reasoning);
		const outputSchema = useTools ? codexReplySchema(tools) : undefined;
		// Threads are matched by model and instructions (the tools are part of them); effort and the reply schema are per turn.
		const key = `${model.id}|${createHash("sha256").update(instructions).digest("hex")}`;
		const turns = context.messages.filter((m) => m.role !== "system");
		let imageDir: string | undefined;
		/** The thread the call ends on; let go afterwards unless it is kept for reuse. */
		let thread: CodexThread | undefined;
		let kept = false;

		const threadParams = (server: CodexAppServer) => ({
			model: model.id,
			cwd: server.threadDir,
			approvalPolicy: "never",
			sandbox: "read-only",
			baseInstructions: instructions,
		});

		/**
		 * A thread holding only the instructions. Codex routes its prompt cache by thread (the thread id is the request's
		 * `prompt_cache_key`), so a new thread per call almost never reads from the cache. The first thread for a key is
		 * persisted and becomes that key's base; later threads are forks of it taken before its first turn
		 * (`beforeTurnId`), which share its cache key and start with an empty history. Measured with a 3.2k-token prompt:
		 * 5 of 6 forked calls read 3,072 tokens from the cache, against 1 of 7 new threads. The base is the first call's
		 * own thread because a thread that never ran a turn cannot be forked ("no rollout found"). Forking works while the
		 * base runs a turn and after it was unloaded.
		 */
		const openThread = async (server: CodexAppServer): Promise<OpenedThread> => {
			if (forks && !server.forksOff) {
				const claimed = server.bases.get(key);
				const base = claimed ? await claimed : undefined;
				if (claimed && base && !server.closed) {
					try {
						const forked = (await server.request("thread/fork", {
							threadId: base.thread.id,
							ephemeral: true,
							// Ephemeral forks must leave the parent's turns out of the response.
							excludeTurns: true,
							beforeTurnId: base.firstTurnId,
						})) as ThreadResult;
						const fork = forked.thread;
						// A fork taken before the base's first turn has no first user message, so its preview is empty. Codex
						// ignores fields it does not know (0.174), so a version without `beforeTurnId` would hand this call the
						// base's first conversation; a fork with any other preview turns forks off for this server instead.
						if (fork?.id && fork.preview === "") {
							server.touchBase(key, claimed);
							return { thread: server.adopt(fork.id, false) };
						}
						if (fork?.id) {
							server.fire("thread/unsubscribe", { threadId: fork.id });
							server.disableForks();
						}
					} catch {
						// fall through to a new thread, which becomes the key's base
					}
					if (!server.forksOff) server.dropBase(key, claimed, base);
				}
				if (!server.forksOff && !server.bases.has(key)) {
					const settleBase = server.claimBase(key);
					let id: string | undefined;
					try {
						id = ((await server.request("thread/start", { ...threadParams(server), ephemeral: false })) as ThreadResult).thread?.id;
					} catch (error) {
						settleBase(undefined);
						throw error;
					}
					if (!id) {
						settleBase(undefined);
						throw new Error("thread/start returned no thread id");
					}
					const persisted = server.adopt(id, true);
					let turned = false;
					return {
						thread: persisted,
						started: (turnId) => {
							turned = true;
							settleBase({ thread: persisted, firstTurnId: turnId });
						},
						// The first turn never started: the thread is no base, and is deleted when the call lets it go.
						settle: () => {
							if (turned) return;
							persisted.retired = true;
							settleBase(undefined);
						},
					};
				}
			}
			const id = ((await server.request("thread/start", { ...threadParams(server), ephemeral: true })) as ThreadResult).thread?.id;
			if (!id) throw new Error("thread/start returned no thread id");
			return { thread: server.adopt(id, false) };
		};

		/** Turn input: text as is, images as files (`localImage`) in place, removed when the call ends. */
		const toInput = async (parts: readonly PromptPart[]): Promise<object[]> => {
			const input: object[] = [];
			let images = 0;
			for (const part of parts) {
				if (part.type === "text") {
					input.push({ type: "text", text: part.text, text_elements: [] });
					continue;
				}
				if (!imageDir) {
					imageDir = await mkdtemp(join(tmpdir(), "nexo-codex-p-images-"));
					liveDirs.add(imageDir);
				}
				const file = join(imageDir, `image-${++images}.${IMAGE_EXTENSION[part.mimeType] ?? "png"}`);
				await writeFile(file, Buffer.from(part.data, "base64"));
				input.push({ type: "localImage", path: file });
			}
			return input;
		};

		/**
		 * One turn on a thread. Thinking and text stream into `partial` as they arrive; on a tools turn the text shown is
		 * the reply's `text` field, read out of the JSON while it is still being written.
		 */
		const runTurn = async (target: CodexThread, parts: readonly PromptPart[], started?: (turnId: string) => void): Promise<TurnOutcome> => {
			const { server } = target;
			const outcome: TurnOutcome = { text: "" };
			const replyText = new Map<string, ReplyTextExtractor>();
			const streamedReasoning = new Set<string>();
			let turnId: string | undefined;
			let lastError: string | undefined;
			/** A native tool the model reached; the turn is interrupted. */
			let native: string | undefined;
			let stalled = false;
			let idle: NodeJS.Timeout | undefined;
			let killTimer: NodeJS.Timeout | undefined;
			let finish!: () => void;
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const silence = `no output for ${Math.round(idleMs / 1000)}s`;
			const interrupt = (): void => {
				if (turnId) server.fire("turn/interrupt", { threadId: target.id, turnId });
			};
			const arm = (): void => {
				clearTimeout(idle);
				idle = setTimeout(() => {
					stalled = true;
					interrupt();
					killTimer = setTimeout(() => server.shutdown(new Error("codex app-server did not answer turn/interrupt")), CANCEL_GRACE_MS);
				}, idleMs);
			};
			const stop = (type: string): void => {
				if (native) return;
				native = type;
				interrupt();
			};
			server.listen(target.id, (method, params) => {
				if (method === CLOSED) {
					if (!outcome.error) outcome.error = stalled ? silence : (params.message ?? "codex app-server went away");
					outcome.lost = true;
					finish();
					return;
				}
				if (turnId && params.turnId !== undefined && params.turnId !== turnId) return;
				arm();
				const item = params.item;
				switch (method) {
					case "item/agentMessage/delta": {
						const itemId = params.itemId ?? "";
						const delta = params.delta ?? "";
						if (!useTools) {
							pushDelta("text", itemId, delta);
							break;
						}
						let extractor = replyText.get(itemId);
						if (!extractor) {
							extractor = new ReplyTextExtractor();
							replyText.set(itemId, extractor);
						}
						pushDelta("text", REPLY_ITEM, extractor.push(delta));
						break;
					}
					case "item/reasoning/summaryTextDelta":
						if (params.itemId) streamedReasoning.add(params.itemId);
						pushDelta("thinking", params.itemId ?? "", params.delta ?? "");
						break;
					case "item/started":
						if (item?.type && NATIVE_ITEMS.has(item.type)) stop(item.type);
						break;
					case "item/completed":
						if (item?.type === "agentMessage" && typeof item.text === "string") {
							outcome.text = item.text;
							if (!useTools) finishText(item.id ?? "", item.text);
						} else if (item?.type === "reasoning") {
							if (item.id && streamedReasoning.has(item.id)) {
								if (open?.itemId === item.id) close();
							} else {
								const thinking = (item.summary ?? []).join("\n\n") || (item.content ?? []).join("\n\n");
								if (thinking) emitWhole("thinking", thinking);
							}
						} else if (item?.type === "contextCompaction") outcome.compacted = true;
						else if (item?.type && NATIVE_ITEMS.has(item.type)) stop(item.type);
						break;
					case "thread/compacted":
						outcome.compacted = true;
						break;
					case "thread/tokenUsage/updated":
						if (params.tokenUsage?.last) outcome.usage = params.tokenUsage.last;
						if (params.tokenUsage?.modelContextWindow) outcome.contextWindow = params.tokenUsage.modelContextWindow;
						break;
					case "error":
						if (params.willRetry === false && params.error?.message) lastError = params.error.message;
						break;
					case "turn/completed": {
						const turn = params.turn;
						if (turnId && turn?.id && turn.id !== turnId) return;
						const status = turn?.status;
						if (native) outcome.error = `stopped: native tool call "${native}" (codex-p offers no tools)`;
						else if (stalled) outcome.error = silence;
						else if (status === "failed") outcome.error = turn?.error?.message || lastError || "turn failed";
						else if (status !== "completed") outcome.error = lastError ?? `turn ended with status ${status ?? "unknown"}`;
						finish();
						break;
					}
				}
			});

			const onAbort = (): void => {
				outcome.aborted = true;
				interrupt();
				finish();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();
			server.acquire();
			arm();
			try {
				try {
					const input = await toInput(parts);
					const res = (await server.request("turn/start", {
						threadId: target.id,
						input,
						...(effort ? { effort } : {}),
						...(outputSchema ? { outputSchema } : {}),
					})) as { turn?: { id?: string } } | undefined;
					turnId = res?.turn?.id;
					if (turnId) started?.(turnId);
					// An abort that came before the turn id is passed on now.
					if (outcome.aborted) interrupt();
				} catch (error) {
					if (!outcome.error) outcome.error = error instanceof Error ? error.message : String(error);
					if (server.closed) outcome.lost = true;
					finish();
				}
				await finished;
			} finally {
				clearTimeout(idle);
				clearTimeout(killTimer);
				server.unlisten(target.id);
				signal?.removeEventListener("abort", onAbort);
				server.release();
				close();
			}
			return outcome;
		};

		try {
			stream.push({ type: "start", partial: snapshot() });
			const server = await getServer();
			if (!server.catalog.models.some((m) => m.slug === model.id)) throw new Error(`model ${model.id} is not in the Codex CLI's model catalog (codex debug models)`);
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			const prompt = renderTranscriptParts(context.messages);
			const reused = sessions?.take(key, turns);
			const first: OpenedThread = reused ? { thread: reused.thread } : await openThread(server);
			thread = first.thread;
			let outcome = await runTurn(first.thread, reused ? newEntries(turns.slice(reused.count)) : prompt, first.started);
			first.settle?.();
			/** Runs the whole transcript on a new thread, for a turn that failed before anything streamed. */
			const rerun = async (): Promise<TurnOutcome> => {
				if (thread) thread.server.releaseThread(thread);
				thread = undefined;
				const fresh = await openThread(await getServer());
				thread = fresh.thread;
				const result = await runTurn(fresh.thread, prompt, fresh.started);
				fresh.settle?.();
				return result;
			};
			const untouched = (o: TurnOutcome): boolean => !o.aborted && !signal?.aborted && partial.content.length === 0;
			// A kept thread that fails before anything streamed is dropped for a new one holding the whole transcript.
			if (reused && outcome.error && untouched(outcome)) outcome = await rerun();
			// The shared server died under this turn before anything streamed: run it again on a new server, once.
			if (outcome.lost && untouched(outcome)) outcome = await rerun();
			if (outcome.aborted || signal?.aborted) return fail("aborted", "Request was aborted");
			const usage = toUsage(model, fromBreakdown(outcome.usage));
			if (outcome.error) return fail("error", `codex app-server failed: ${outcome.error}`, usage);

			let stopReason: "stop" | "toolUse" = "stop";
			if (useTools) {
				const { text, calls } = parseCodexReply(outcome.text);
				// The parsed reply is the answer. The text that streamed out of it is normally the same; where it is not, the
				// first text block takes the parsed text and any others go.
				const streamed = partial.content.flatMap((b, i) => (b.type === "text" ? [i] : []));
				for (const i of streamed.slice(1).reverse()) partial.content.splice(i, 1);
				const firstText = streamed[0];
				if (firstText === undefined) {
					if (text) emitWhole("text", text);
				} else if (text) (partial.content[firstText] as TextContent).text = text;
				else partial.content.splice(firstText, 1);
				for (const call of calls) emitCall(call);
				if (calls.length > 0) stopReason = "toolUse";
			} else if (!partial.content.some((b) => b.type === "text") && outcome.text) emitWhole("text", outcome.text);

			const message: AssistantMessage = { ...snapshot(), usage, stopReason };
			// Kept for the conversation's next call unless Codex compacted it or it is close to the context window.
			const held = outcome.usage?.totalTokens ?? 0;
			const window = outcome.contextWindow || model.contextWindow || 0;
			if (sessions && thread && !thread.server.closed && !outcome.compacted && (window === 0 || held < window * REUSE_MAX_SHARE)) {
				sessions.put({ thread, key, count: turns.length + 1, digest: digestOf([...turns, message]) });
				kept = true;
			}
			stream.push({ type: "done", reason: stopReason, message });
			stream.end(message);
		} catch (error) {
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			fail("error", `codex app-server failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (thread && !kept) thread.server.releaseThread(thread);
			if (imageDir) {
				liveDirs.delete(imageDir);
				await rm(imageDir, { recursive: true, force: true }).catch(() => {});
			}
		}
	});
	return stream;
}

/** One call as its own `codex exec` (`$NEXO_CODEX_P_TRANSPORT=exec`): the transport codex-p used before the app-server. */
function streamCodexExec(
	run: CodexPRunner,
	getCatalog: () => Promise<CodexCatalog>,
	model: Model<string>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: toUsage(model, undefined),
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
		partial.content.push({ type: "text", text });
		stream.push({ type: "text_start", contentIndex, partial: snapshot() });
		stream.push({ type: "text_delta", contentIndex, delta: text, partial: snapshot() });
		stream.push({ type: "text_end", contentIndex, content: text, partial: snapshot() });
	};
	const emitThinking = (thinking: string): void => {
		const contentIndex = partial.content.length;
		partial.content.push({ type: "thinking", thinking });
		stream.push({ type: "thinking_start", contentIndex, partial: snapshot() });
		stream.push({ type: "thinking_delta", contentIndex, delta: thinking, partial: snapshot() });
		stream.push({ type: "thinking_end", contentIndex, content: thinking, partial: snapshot() });
	};
	const emitCall = (call: ToolCall): void => {
		const contentIndex = partial.content.length;
		partial.content.push({ ...call, arguments: {} });
		stream.push({ type: "toolcall_start", contentIndex, partial: snapshot() });
		partial.content[contentIndex] = call;
		stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: snapshot() });
		stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: snapshot() });
	};

	queueMicrotask(async () => {
		const signal = options?.signal;
		if (signal?.aborted) return fail("aborted", "Request was aborted");
		const tools = getCurrentTools(context.messages);
		const useTools = tools.length > 0 && options?.toolChoice !== "none";
		const instructions = [getCurrentSystemPrompt(context.messages), useTools ? codexToolsSection(tools) : ""].filter((s) => s.length > 0).join("\n\n");

		let dir: string | undefined;
		try {
			dir = await mkdtemp(join(tmpdir(), "nexo-codex-p-"));
			const catalogFile = join(dir, "model-catalog.json");
			await writeFile(catalogFile, JSON.stringify(strippedCatalog(await getCatalog(), model.id, instructions || DEFAULT_INSTRUCTIONS)), "utf8");
			// Codex's tools and prompt sections are stripped; the empty temp dir under a read-only sandbox, with no user config
			// or exec rules, stays as a second layer.
			const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-s", "read-only", "-C", dir, "-m", model.id];
			const effort = effortFlag(options?.reasoning);
			if (effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
			// A JSON string literal is also a valid TOML basic string, which is how `-c` parses the value.
			args.push("-c", `model_catalog_json=${JSON.stringify(catalogFile)}`);
			// Without it `codex exec` warns on every call that it cannot ask for approvals (Codex 0.174).
			args.push("-c", 'approval_policy="never"');
			for (const override of PROMPT_SECTIONS_OFF) args.push("-c", override);
			for (const feature of DISABLED_FEATURES) args.push("--disable", feature);
			if (useTools) {
				const file = join(dir, "reply-schema.json");
				await writeFile(file, JSON.stringify(codexReplySchema(tools)), "utf8");
				args.push("--output-schema", file);
			}
			// Images are attached as files with --image (in the order they appear); the transcript marks where each one was.
			const parts = renderTranscriptParts(context.messages);
			let imageCount = 0;
			for (const part of parts) {
				if (part.type !== "image") continue;
				const file = join(dir, `image-${++imageCount}.${IMAGE_EXTENSION[part.mimeType] ?? "png"}`);
				await writeFile(file, Buffer.from(part.data, "base64"));
				args.push(`--image=${file}`);
			}
			args.push("-");
			const prompt = partsText(parts, (n) => `[attached image ${n} of ${imageCount}]`);

			const proc = run({ args, stdin: prompt, cwd: dir, ...(signal ? { signal } : {}) });
			stream.push({ type: "start", partial: snapshot() });

			let rawUsage: CodexUsage | undefined;
			let completed = false;
			let turnFailed: string | undefined;
			let lastError: string | undefined;
			let finalMessage: string | undefined;
			let answered = false;
			const answer = (usage: Usage): void => {
				let stopReason: "stop" | "toolUse" = "stop";
				if (useTools && finalMessage !== undefined) {
					const { text, calls } = parseCodexReply(finalMessage);
					if (text) emitText(text);
					for (const call of calls) emitCall(call);
					if (calls.length > 0) stopReason = "toolUse";
				}
				const message: AssistantMessage = { ...snapshot(), usage, stopReason };
				stream.push({ type: "done", reason: stopReason, message });
				stream.end(message);
				answered = true;
			};
			for await (const line of proc.lines) {
				// After the answer the rest of the output is only drained, so the CLI can exit.
				if (answered || !line.trim()) continue;
				let event: CodexEvent;
				try {
					event = JSON.parse(line) as CodexEvent;
				} catch {
					continue;
				}
				if (event.type === "item.completed" && event.item) {
					const { type, text } = event.item;
					if (type === "reasoning" && text) emitThinking(text);
					else if (type === "agent_message" && typeof text === "string") {
						if (useTools) finalMessage = text;
						else if (text) emitText(text);
					}
				} else if (event.type === "turn.completed") {
					completed = true;
					rawUsage = event.usage;
					// The CLI takes about 0.3 s more to exit; the answer goes out now.
					if (!turnFailed && !signal?.aborted) answer(toUsage(model, event.usage));
				} else if (event.type === "turn.failed") turnFailed = event.error?.message ?? "turn failed";
				else if (event.type === "error" && event.message) lastError = event.message;
			}
			if (answered) return;
			const exit = await proc.exit;
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			const usage = toUsage(model, rawUsage);
			if (turnFailed || !completed) {
				const detail = turnFailed ?? lastError ?? (lastLine(exit.stderr) || `exited with code ${exit.code ?? "null"} without completing a turn`);
				return fail("error", `codex exec failed: ${detail}`, usage);
			}
			answer(usage);
		} catch (error) {
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			fail("error", `codex exec failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	});
	return stream;
}

/**
 * Runs OpenAI models through the local Codex CLI, authenticated by whatever login the CLI has (a ChatGPT plan or its own
 * API key), so no nexo key is needed. Calls go to one long-lived `codex app-server`, started on the first call and
 * replaced on the next call after it dies, which removes the per-call start-up of `codex exec`
 * (`$NEXO_CODEX_P_TRANSPORT=exec` brings that back). Codex's own prompt and tools are stripped through a patched model
 * catalog (see `strippedCatalog`), and the system prompt goes in as the thread's base instructions. With nexo tools the
 * reply is constrained to `{ text, tool_calls }` and returned as real tool calls; its `text` streams as it is written.
 * A conversation's thread stays loaded between calls (`SessionCache`), and a call without one forks the key's base
 * thread, which shares that thread's prompt cache (`openThread`). A turn silent for `$NEXO_CODEX_P_IDLE_MS` (10 min)
 * is interrupted, and one that reaches a Codex tool is stopped.
 */
export function codexPProvider(options: CodexPProviderOptions = {}): Provider {
	const command = options.command ?? codexCommand();
	const run: CodexPRunner = options.run ?? ((request) => spawnGroup(command, request));
	const serve: CodexPServerRunner = options.serve ?? ((request) => spawnServer(command, request));
	const load = options.catalog ?? (() => readCatalog(run));
	// Loaded once per provider; a failed load is retried on the next call.
	let cachedCatalog: Promise<CodexCatalog> | undefined;
	const getCatalog = (): Promise<CodexCatalog> => {
		cachedCatalog ??= load().catch((error: unknown) => {
			cachedCatalog = undefined;
			throw error;
		});
		return cachedCatalog;
	};
	const paths = {
		codexHome: options.codexHome ?? (process.env.CODEX_HOME || join(homedir(), ".codex")),
		threadsRoot: options.threadsRoot ?? join(tmpdir(), "nexo-codex-p-threads"),
	};
	let current: Promise<CodexAppServer> | undefined;
	const getServer = (): Promise<CodexAppServer> => {
		if (current) return current;
		const opened: Promise<CodexAppServer> = getCatalog().then((catalog) =>
			CodexAppServer.open(serve, catalog, paths, () => {
				if (current === opened) current = undefined;
			}),
		);
		current = opened;
		opened.catch(() => {
			if (current === opened) current = undefined;
		});
		return opened;
	};
	const sessions = new SessionCache();
	const envSwitch = (name: string): boolean | undefined => {
		const value = process.env[name];
		return value === "1" ? true : value === "0" ? false : undefined;
	};
	/** The environment variable wins, then the call's own switch (the engine passes the config's), then the provider option. */
	const reuse = (opts?: SimpleStreamOptions): SessionCache | undefined => {
		const meta = opts?.metadata?.[CODEX_P_REUSE_META];
		const on = envSwitch(CODEX_P_REUSE_ENV) ?? (typeof meta === "boolean" ? meta : (options.reuseSessions ?? false));
		return on ? sessions : undefined;
	};
	const streamFn = (model: Model<string>, context: TranscriptContext, opts?: SimpleStreamOptions): AssistantMessageEventStream => {
		if ((process.env[CODEX_P_TRANSPORT_ENV] || options.transport) === "exec") return streamCodexExec(run, getCatalog, model, context, opts);
		return streamCodexAppServer(getServer, model, context, opts, {
			sessions: reuse(opts),
			forks: envSwitch(CODEX_P_FORKS_ENV) ?? options.forks ?? true,
			idleMs: Number(process.env[CODEX_P_IDLE_ENV]) || IDLE_MS_DEFAULT,
		});
	};
	return createProvider({
		id: CODEX_P_PROVIDER,
		name: "Codex CLI (codex app-server)",
		auth: {
			apiKey: {
				name: "Codex CLI login",
				resolve: async () => ({ auth: {}, source: "codex CLI login" }),
			},
		},
		models: codexPModels(),
		api: { stream: streamFn, streamSimple: streamFn },
	});
}
