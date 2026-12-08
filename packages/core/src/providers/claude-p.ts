import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	type ImageContent,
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
	type Tool,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { spawnGroup } from "./process-runner.ts";
import { ReplyTextExtractor } from "./reply-text.ts";

/** Provider id: models are referenced as `claude-p/<model>`, e.g. `claude-p/opus` or `claude-p/claude-sonnet-5-5`. */
export const CLAUDE_P_PROVIDER = "claude-p";
const CLAUDE_P_API = "claude-p";
/** Environment variable naming the Claude Code executable; `claude` on the PATH otherwise. */
export const CLAUDE_P_COMMAND_ENV = "NEXO_CLAUDE_P_COMMAND";

/** Aliases the Claude Code CLI resolves to the newest model of the family. */
const ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;
/** `claude --effort` values; pi's `minimal` maps to `low`. */
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** One `claude -p` invocation: the arguments after the executable, the prompt on stdin and the working directory. */
export interface ClaudePRequest {
	args: string[];
	stdin: string;
	cwd: string;
	signal?: AbortSignal;
}

/** A running invocation: its stdout lines and its exit. */
export interface ClaudePProcess {
	lines: AsyncIterable<string>;
	exit: Promise<{ code: number | null; stderr: string }>;
}

export type ClaudePRunner = (request: ClaudePRequest) => ClaudePProcess;

export interface ClaudePProviderOptions {
	/** Executable to run; defaults to `$NEXO_CLAUDE_P_COMMAND`, then `claude`. */
	command?: string;
	/** Replaces process spawning (tests). */
	run?: ClaudePRunner;
}

function spawnRunner(command: string): ClaudePRunner {
	return (request) => spawnGroup(command, request);
}

/** The Claude models from pi-ai's Anthropic catalog, re-homed under `claude-p`, plus the CLI's family aliases. */
function claudePModels(): Model<string>[] {
	const anthropic = getBuiltinModels("anthropic").filter((m) => !/-\d{8}$/.test(m.id));
	const rehome = (m: Model<string>, id: string, name: string): Model<string> => ({
		...m,
		id,
		name,
		api: CLAUDE_P_API,
		provider: CLAUDE_P_PROVIDER,
		baseUrl: "",
		input: ["text", "image"],
	});
	const out = anthropic.map((m) => rehome(m, m.id, `${m.name} (claude -p)`));
	for (const alias of ALIASES) {
		const newest = anthropic
			.filter((m) => m.id.startsWith(`claude-${alias}-`))
			.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
			.at(-1);
		if (newest) out.push(rehome(newest, alias, `Claude ${alias} (claude -p, newest)`));
	}
	return out;
}

/** A piece of a rendered conversation: text, or an image that sits at that point in it. */
export type PromptPart = TextContent | ImageContent;

type Block = { type: string; text?: string; data?: string; mimeType?: string };

/** Appends text to `parts`, joining it to a trailing text part. */
export function pushText(parts: PromptPart[], text: string): void {
	if (!text) return;
	const last = parts.at(-1);
	if (last?.type === "text") last.text += text;
	else parts.push({ type: "text", text });
}

function pushContent(parts: PromptPart[], content: string | readonly Block[]): void {
	if (typeof content === "string") return pushText(parts, content);
	content.forEach((b, i) => {
		if (i > 0) pushText(parts, "\n");
		if (b.type === "text") pushText(parts, b.text ?? "");
		else if (b.type === "image" && b.data && b.mimeType) parts.push({ type: "image", data: b.data, mimeType: b.mimeType });
	});
}

function attr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** The conversation's entries as tagged blocks, in order, with images left in place; system messages are left out. */
export function renderEntryParts(messages: readonly Message[]): PromptPart[] {
	const parts: PromptPart[] = [];
	messages.forEach((m, i) => {
		if (i > 0) pushText(parts, "\n\n");
		if (m.role === "user") {
			pushText(parts, "<user>\n");
			pushContent(parts, m.content);
			pushText(parts, "\n</user>");
		} else if (m.role === "assistant") {
			const body = m.content
				.map((b) => {
					if (b.type === "text") return b.text;
					if (b.type === "toolCall") return `<tool_call id="${attr(b.id)}" name="${attr(b.name)}">${JSON.stringify(b.arguments)}</tool_call>`;
					return "";
				})
				.filter((s) => s.length > 0)
				.join("\n");
			pushText(parts, `<assistant>\n${body}\n</assistant>`);
		} else if (m.role === "toolResult") {
			pushText(parts, `<tool_result id="${attr(m.toolCallId)}" name="${attr(m.toolName)}"${m.isError ? ' is_error="true"' : ""}>\n`);
			pushContent(parts, m.content);
			pushText(parts, "\n</tool_result>");
		}
	});
	return parts;
}

/** Text of `parts` with each image replaced by `marker(n)` (n counts from 1). */
export function partsText(parts: readonly PromptPart[], marker: (n: number) => string = () => "[image]"): string {
	let n = 0;
	return parts.map((p) => (p.type === "text" ? p.text : marker(++n))).join("");
}

/** The conversation's entries as tagged blocks, in order, as text: images become `[image]`. Used where only text goes (hashing). */
export function renderEntries(messages: readonly Message[]): string {
	return partsText(renderEntryParts(messages));
}

/**
 * `renderEntries` with the body of every tool result left out: what a kept CLI session is matched by. The engine
 * replaces old tool outputs with a stub when a request nears the context window; the session already holds them in
 * full, so that must not make the conversation look like a different one.
 */
export function renderEntriesForMatch(messages: readonly Message[]): string {
	return renderEntries(messages.map((m) => (m.role === "toolResult" ? { ...m, content: [] } : m)));
}

/** Closes a rendered transcript (or the new entries of one) with the request for the next turn. */
export const NEXT_TURN_NOTE = "Write the assistant's next turn, continuing from the last entry above.";

/** Renders the conversation as parts. A lone user message goes as-is; anything longer becomes a tagged transcript. */
export function renderTranscriptParts(messages: readonly Message[]): PromptPart[] {
	const turns = messages.filter((m) => m.role !== "system");
	const only = turns[0];
	if (turns.length === 1 && only?.role === "user") {
		const parts: PromptPart[] = [];
		pushContent(parts, only.content);
		return parts;
	}
	const parts = renderEntryParts(turns);
	pushText(parts, `\n\n${NEXT_TURN_NOTE}`);
	return parts;
}

/** Renders the conversation for stdin as text, images as `[image]`. */
export function renderTranscript(messages: readonly Message[]): string {
	return partsText(renderTranscriptParts(messages));
}

/**
 * The stdin line for `claude -p --input-format stream-json`: one user message whose content blocks are the parts in
 * order, images as base64 sources.
 */
export function streamJsonInput(parts: readonly PromptPart[]): string {
	const content = parts.map((p) => (p.type === "text" ? { type: "text", text: p.text } : { type: "image", source: { type: "base64", media_type: p.mimeType, data: p.data } }));
	return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

function plainSchema(tool: Tool): JsonObject {
	return JSON.parse(JSON.stringify(tool.parameters)) as JsonObject;
}

/**
 * System-prompt section describing the tools and the reply format the JSON schema enforces. The definitions are
 * written as data, not tool declarations: Claude otherwise invokes them natively and burns a turn on the failure.
 */
export function toolsSection(tools: readonly Tool[]): string {
	const defs = tools.map((t) => JSON.stringify({ name: t.name, description: t.description, parameters: plainSchema(t) })).join("\n");
	return [
		"# Actions",
		"",
		"Your only tool is StructuredOutput, and every reply must be one StructuredOutput call with `text` (what you say to the user, may be empty) and `tool_calls` (actions for the caller to run now, each `{ name, arguments }` with arguments matching the action's parameters).",
		"The actions below are not tools you can invoke: never call them directly, only list them in `tool_calls`. The caller runs them and sends the results back in the next turn as <tool_result> entries. When you are finished, leave `tool_calls` empty and put the final answer in `text`.",
		"",
		"Available actions, one JSON definition per line:",
		defs,
	].join("\n");
}

/** Reply schema for `--json-schema`: each tool call is constrained to one tool's name and parameters. */
export function replySchema(tools: readonly Tool[]): JsonObject {
	return {
		type: "object",
		properties: {
			text: { type: "string" },
			tool_calls: {
				type: "array",
				items: {
					anyOf: tools.map((t) => ({
						type: "object",
						properties: { name: { const: t.name }, arguments: plainSchema(t) },
						required: ["name", "arguments"],
					})),
				},
			},
		},
		required: ["text", "tool_calls"],
	};
}

function effortFlag(reasoning: SimpleStreamOptions["reasoning"]): string | undefined {
	if (!reasoning) return undefined;
	const effort = reasoning === "minimal" ? "low" : reasoning;
	return EFFORTS.has(effort) ? effort : undefined;
}

interface ResultEvent {
	type: "result";
	subtype?: string;
	is_error?: boolean;
	result?: string;
	structured_output?: unknown;
	stop_reason?: string | null;
	api_error_status?: number | null;
	total_cost_usd?: number;
	errors?: unknown;
	usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

function toUsage(model: Model<string>, result: ResultEvent | undefined): Usage {
	const u = result?.usage ?? {};
	const usage: Usage = {
		input: u.input_tokens ?? 0,
		output: u.output_tokens ?? 0,
		cacheRead: u.cache_read_input_tokens ?? 0,
		cacheWrite: u.cache_creation_input_tokens ?? 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	usage.cost = calculateCost(model, usage);
	// The CLI's own figure (what the request costs at list price) wins over the catalog estimate.
	if (typeof result?.total_cost_usd === "number" && result.total_cost_usd > 0) usage.cost.total = result.total_cost_usd;
	return usage;
}

function resultError(result: ResultEvent | undefined, exit: { code: number | null; stderr: string }): string | undefined {
	if (result && !result.is_error && result.subtype === "success") return undefined;
	const status = result?.api_error_status ? ` (${result.api_error_status})` : "";
	const detail =
		(result?.result && result.result.trim()) ||
		(Array.isArray(result?.errors) && result.errors.length > 0 ? JSON.stringify(result.errors) : "") ||
		exit.stderr.trim() ||
		(result ? (result.subtype ?? "error") : `exited with code ${exit.code ?? "null"} without a result`);
	return `claude -p failed${status}: ${detail}`;
}

let callSeq = 0;
function toolCallId(): string {
	callSeq = (callSeq + 1) % 1_000_000;
	return `claude_p_${Date.now().toString(36)}_${callSeq}`;
}

function parseStructured(value: unknown): { text: string; calls: ToolCall[] } {
	const obj = (typeof value === "object" && value !== null ? value : {}) as { text?: unknown; tool_calls?: unknown };
	const text = typeof obj.text === "string" ? obj.text : "";
	const calls: ToolCall[] = [];
	if (Array.isArray(obj.tool_calls)) {
		for (const c of obj.tool_calls as { name?: unknown; arguments?: unknown }[]) {
			if (typeof c?.name !== "string") continue;
			const args = typeof c.arguments === "object" && c.arguments !== null && !Array.isArray(c.arguments) ? (c.arguments as JsonObject) : {};
			calls.push({ type: "toolCall", id: toolCallId(), name: c.name, arguments: args });
		}
	}
	return { text, calls };
}

function streamClaudeP(run: ClaudePRunner, model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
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

	queueMicrotask(async () => {
		const signal = options?.signal;
		if (signal?.aborted) return fail("aborted", "Request was aborted");
		const tools = getCurrentTools(context.messages);
		const useTools = tools.length > 0 && options?.toolChoice !== "none";
		const systemPrompt = [getCurrentSystemPrompt(context.messages), useTools ? toolsSection(tools) : ""].filter((s) => s.length > 0).join("\n\n");

		let dir: string | undefined;
		try {
			dir = await mkdtemp(join(tmpdir(), "nexo-claude-p-"));
			const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", model.id, "--tools", "", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"];
			if (systemPrompt) {
				const file = join(dir, "system-prompt.md");
				await writeFile(file, systemPrompt, "utf8");
				args.push("--system-prompt-file", file);
			}
			const effort = effortFlag(options?.reasoning);
			if (effort) args.push("--effort", effort);
			if (useTools) args.push("--json-schema", JSON.stringify(replySchema(tools)));

			// Images go as content blocks of a stream-json user message; a text-only prompt stays plain stdin.
			const parts = renderTranscriptParts(context.messages);
			const withImages = parts.some((p) => p.type === "image");
			if (withImages) args.push("--input-format", "stream-json");
			const stdin = withImages ? streamJsonInput(parts) : partsText(parts);
			const proc = run({ args, stdin, cwd: dir, ...(signal ? { signal } : {}) });
			stream.push({ type: "start", partial: snapshot() });

			let result: ResultEvent | undefined;
			/** Open streamed block per API content index, for the current API message. */
			const open = new Map<number, number>();
			// A tools turn arrives as one StructuredOutput call; its `text` field is shown while the call's JSON is still
			// being written. Only the first call streams: a second one (the CLI asking again) would repeat it.
			const replyText = useTools ? new ReplyTextExtractor() : undefined;
			let replyStarted = false;
			let replyIndex: number | undefined;
			let replyBlock: number | undefined;
			const closeReply = (): void => {
				if (replyBlock === undefined) return;
				stream.push({ type: "text_end", contentIndex: replyBlock, content: (partial.content[replyBlock] as TextContent).text, partial: snapshot() });
				replyBlock = undefined;
			};
			for await (const line of proc.lines) {
				if (!line.trim()) continue;
				let event: { type?: string; parent_tool_use_id?: string | null; event?: Record<string, unknown> } & Partial<ResultEvent>;
				try {
					event = JSON.parse(line);
				} catch {
					continue;
				}
				if (event.type === "result") {
					result = event as ResultEvent;
					continue;
				}
				if (event.type !== "stream_event" || event.parent_tool_use_id || !event.event) continue;
				const e = event.event as {
					type: string;
					index?: number;
					content_block?: { type: string; name?: string };
					delta?: { type: string; text?: string; thinking?: string; partial_json?: string };
				};
				if (replyText) {
					if (e.type === "content_block_start" && e.content_block?.type === "tool_use" && e.content_block.name === "StructuredOutput") {
						if (replyIndex === undefined && !replyStarted) replyIndex = e.index;
						replyStarted = true;
					} else if (e.type === "content_block_delta" && e.index === replyIndex && e.delta?.type === "input_json_delta" && e.delta.partial_json) {
						const delta = replyText.push(e.delta.partial_json);
						if (delta) {
							if (replyBlock === undefined) {
								replyBlock = partial.content.length;
								partial.content.push({ type: "text", text: "" });
								stream.push({ type: "text_start", contentIndex: replyBlock, partial: snapshot() });
							}
							(partial.content[replyBlock] as TextContent).text += delta;
							stream.push({ type: "text_delta", contentIndex: replyBlock, delta, partial: snapshot() });
						}
					} else if (e.type === "content_block_stop" && e.index === replyIndex) {
						closeReply();
						replyIndex = undefined;
					}
					continue;
				}
				if (e.type === "message_start") open.clear();
				else if (e.type === "content_block_start" && e.index !== undefined) {
					const kind = e.content_block?.type;
					if (kind !== "text" && kind !== "thinking") continue;
					const contentIndex = partial.content.length;
					partial.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
					open.set(e.index, contentIndex);
					stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex, partial: snapshot() });
				} else if (e.type === "content_block_delta" && e.index !== undefined) {
					const contentIndex = open.get(e.index);
					const block = contentIndex === undefined ? undefined : partial.content[contentIndex];
					if (contentIndex === undefined || !block) continue;
					if (block.type === "text" && e.delta?.type === "text_delta" && e.delta.text) {
						block.text += e.delta.text;
						stream.push({ type: "text_delta", contentIndex, delta: e.delta.text, partial: snapshot() });
					} else if (block.type === "thinking" && e.delta?.type === "thinking_delta" && e.delta.thinking) {
						block.thinking += e.delta.thinking;
						stream.push({ type: "thinking_delta", contentIndex, delta: e.delta.thinking, partial: snapshot() });
					}
				} else if (e.type === "content_block_stop" && e.index !== undefined) {
					const contentIndex = open.get(e.index);
					const block = contentIndex === undefined ? undefined : partial.content[contentIndex];
					if (contentIndex === undefined || !block) continue;
					open.delete(e.index);
					if (block.type === "text") stream.push({ type: "text_end", contentIndex, content: block.text, partial: snapshot() });
					else if (block.type === "thinking") stream.push({ type: "thinking_end", contentIndex, content: (block as ThinkingContent).thinking, partial: snapshot() });
				}
			}
			const exit = await proc.exit;
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			const usage = toUsage(model, result);
			const error = resultError(result, exit);
			if (error) return fail("error", error, usage);

			// Drop thinking the CLI did not display (signature only) so it is not replayed as empty blocks.
			partial.content = partial.content.filter((b) => b.type !== "thinking" || b.thinking.length > 0);
			let stopReason: "stop" | "length" | "toolUse" = result?.stop_reason === "max_tokens" ? "length" : "stop";
			if (useTools) {
				closeReply();
				const { text, calls } = parseStructured(result?.structured_output);
				// The structured output is the answer. Text that streamed is normally the same; where it is not, the block takes it.
				const streamed = partial.content.findIndex((b) => b.type === "text");
				if (streamed >= 0) {
					if (text) (partial.content[streamed] as TextContent).text = text;
					else partial.content.splice(streamed, 1);
				} else if (text) {
					const contentIndex = partial.content.length;
					partial.content.push({ type: "text", text: "" });
					stream.push({ type: "text_start", contentIndex, partial: snapshot() });
					(partial.content[contentIndex] as TextContent).text = text;
					stream.push({ type: "text_delta", contentIndex, delta: text, partial: snapshot() });
					stream.push({ type: "text_end", contentIndex, content: text, partial: snapshot() });
				}
				for (const call of calls) {
					const contentIndex = partial.content.length;
					partial.content.push({ ...call, arguments: {} });
					stream.push({ type: "toolcall_start", contentIndex, partial: snapshot() });
					partial.content[contentIndex] = call;
					stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: snapshot() });
					stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: snapshot() });
				}
				stopReason = calls.length > 0 ? "toolUse" : "stop";
			} else if (!partial.content.some((b) => b.type === "text") && result?.result) {
				const contentIndex = partial.content.length;
				partial.content.push({ type: "text", text: result.result });
				stream.push({ type: "text_start", contentIndex, partial: snapshot() });
				stream.push({ type: "text_delta", contentIndex, delta: result.result, partial: snapshot() });
				stream.push({ type: "text_end", contentIndex, content: result.result, partial: snapshot() });
			}
			const message: AssistantMessage = { ...snapshot(), usage, stopReason };
			stream.push({ type: "done", reason: stopReason, message });
			stream.end(message);
		} catch (error) {
			if (signal?.aborted) return fail("aborted", "Request was aborted");
			fail("error", `claude -p failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	});
	return stream;
}

/**
 * Runs Claude through the local Claude Code CLI (`claude -p`), authenticated by whatever login the CLI has (a Claude
 * subscription or its own API key), so no nexo key is needed. Claude's built-in tools are disabled; when the request
 * carries nexo tools, the reply is constrained by `--json-schema` to `{ text, tool_calls }` and returned as real tool
 * calls; the reply's `text` streams as it is written.
 */
export function claudePProvider(options: ClaudePProviderOptions = {}): Provider {
	const run = options.run ?? spawnRunner(options.command ?? process.env[CLAUDE_P_COMMAND_ENV] ?? "claude");
	const api = {
		stream: (model: Model<string>, context: TranscriptContext, opts?: SimpleStreamOptions) => streamClaudeP(run, model, context, opts),
		streamSimple: (model: Model<string>, context: TranscriptContext, opts?: SimpleStreamOptions) => streamClaudeP(run, model, context, opts),
	};
	return createProvider({
		id: CLAUDE_P_PROVIDER,
		name: "Claude Code (claude -p)",
		auth: {
			apiKey: {
				name: "Claude Code CLI login",
				resolve: async () => ({ auth: {}, source: "claude CLI login" }),
			},
		},
		models: claudePModels(),
		api,
	});
}
