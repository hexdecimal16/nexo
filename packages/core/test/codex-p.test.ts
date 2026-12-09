import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CodexCatalog,
	CODEX_P_FORKS_ENV,
	CODEX_P_IDLE_ENV,
	CODEX_P_PROVIDER,
	CODEX_P_REUSE_ENV,
	CODEX_P_REUSE_META,
	CODEX_P_TRANSPORT_ENV,
	codexPProvider,
	type CodexPProviderOptions,
	type CodexPRequest,
	type CodexPServerRequest,
	type CodexPServerRunner,
	codexReplySchema,
	mcpServersOff,
	nexoModels,
	parseCodexReply,
	userMcpServers,
} from "../src/index.ts";

const CATALOG: CodexCatalog = {
	models: [
		{
			slug: "gpt-6-astra",
			base_instructions: "You are Codex.",
			tool_mode: "code_mode_only",
			shell_type: "unified_exec",
			multi_agent_version: "v2",
			apply_patch_tool_type: "freeform",
			model_messages: { persistent_instructions: "x" },
			experimental_supported_tools: ["clock"],
			supports_search_tool: true,
			context_window: 272000,
		},
		{ slug: "gpt-6-sol", base_instructions: "keep" },
	],
};
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const user = (content: string) => ({ messages: [{ role: "user" as const, content, timestamp: 1 }] });
const toolContext = (): Context => ({
	systemPrompt: "Agent.",
	tools: [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) }) }],
	...user("open a.ts"),
});
const scratch = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
	for (const name of [CODEX_P_FORKS_ENV, CODEX_P_IDLE_ENV, CODEX_P_REUSE_ENV, CODEX_P_TRANSPORT_ENV]) delete process.env[name];
});

function fakeRun(lines: object[], exit: Promise<{ code: number | null; stderr: string }> | { code: number | null; stderr: string } = { code: 0, stderr: "" }) {
	const requests: CodexPRequest[] = [];
	const catalogs: CodexCatalog[] = [];
	const run = (request: CodexPRequest) => {
		requests.push(request);
		// The provider deletes its temp dir afterwards, so read the catalog while the call is running.
		const flag = request.args.find((a) => a.startsWith("model_catalog_json="));
		if (flag) catalogs.push(JSON.parse(readFileSync(JSON.parse(flag.slice("model_catalog_json=".length)) as string, "utf8")) as CodexCatalog);
		return {
			lines: (async function* () {
				for (const l of lines) yield JSON.stringify(l);
			})(),
			exit: Promise.resolve(exit),
		};
	};
	return { run, requests, catalogs };
}

const started = [{ type: "thread.started", thread_id: "t1" }, { type: "turn.started" }];
const completed = { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0 } };
const message = (text: string) => ({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } });

function modelsWith(run: ReturnType<typeof fakeRun>["run"], catalog: () => Promise<CodexCatalog> = async () => structuredClone(CATALOG)) {
	const models = createModels();
	models.setProvider(codexPProvider({ run, catalog, transport: "exec" }));
	return models;
}

const argAfter = (args: string[], flag: string, nth = 0): string | undefined => {
	let seen = 0;
	for (let i = 0; i < args.length - 1; i++) if (args[i] === flag && seen++ === nth) return args[i + 1];
	return undefined;
};

describe("codex-p provider, codex exec transport", () => {
	it("registers the openai-codex catalog under codex-p in nexoModels", () => {
		const models = nexoModels();
		expect(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")).toMatchObject({ provider: "codex-p", api: "codex-p" });
		expect(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")?.contextWindow).toBeGreaterThan(0);
	});

	it("strips Codex's prompt and tools and returns text with effort and usage mapped", async () => {
		const { run, requests, catalogs } = fakeRun([...started, { type: "item.completed", item: { type: "reasoning", text: "thinking" } }, message("Hello"), completed]);
		const models = modelsWith(run);
		const model = models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!;
		const msg = await models.completeSimple(model, { systemPrompt: 'Be "terse".', ...user("hi") }, { reasoning: "minimal" });

		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([
			{ type: "thinking", thinking: "thinking" },
			{ type: "text", text: "Hello" },
		]);
		expect(msg.usage).toMatchObject({ input: 60, cacheRead: 40, output: 7, totalTokens: 107 });

		const req = requests[0]!;
		expect(req.stdin).toBe("hi");
		expect(req.args.slice(0, 2)).toEqual(["exec", "--json"]);
		expect(req.args).toEqual(expect.arrayContaining(["--ephemeral", "--ignore-user-config", "--ignore-rules", "-s", "read-only", "-m", "gpt-6-astra"]));
		expect(req.args).toEqual(expect.arrayContaining(['web_search="disabled"', "skills.include_instructions=false", "include_environment_context=false", 'approval_policy="never"']));
		expect(req.args).toEqual(expect.arrayContaining(["--disable", "shell_tool", "unified_exec", "multi_agent", "code_mode"]));
		expect(req.args.some((a) => a.startsWith("developer_instructions="))).toBe(false);
		expect(req.args.at(-1)).toBe("-");
		expect(argAfter(req.args, "-c", 0)).toBe('model_reasoning_effort="low"');
		expect(req.args).not.toContain("--output-schema");

		const [astra, sol] = catalogs[0]!.models;
		expect(astra).toMatchObject({
			slug: "gpt-6-astra",
			base_instructions: 'Be "terse".',
			tool_mode: "direct_model_only",
			shell_type: "disabled",
			experimental_supported_tools: [],
			supports_search_tool: false,
			context_window: 272000,
		});
		expect(astra).not.toHaveProperty("multi_agent_version");
		expect(astra).not.toHaveProperty("model_messages");
		expect(astra).not.toHaveProperty("apply_patch_tool_type");
		expect(sol).toEqual({ slug: "gpt-6-sol", base_instructions: "keep" });
	});

	it("turns the schema-constrained reply into tool calls, with the actions in the base instructions", async () => {
		const reply = JSON.stringify({ text: "Reading it.", tool_calls: [{ name: "read", arguments_json: JSON.stringify({ path: "a.ts" }) }] });
		const { run, requests, catalogs } = fakeRun([...started, message(reply), completed]);
		const models = modelsWith(run);
		const msg = await models.completeSimple(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!, toolContext());

		expect(msg.stopReason).toBe("toolUse");
		expect(msg.content[0]).toEqual({ type: "text", text: "Reading it." });
		expect(msg.content[1]).toMatchObject({ type: "toolCall", name: "read", arguments: { path: "a.ts" } });
		expect(argAfter(requests[0]!.args, "--output-schema")).toMatch(/reply-schema\.json$/);
		const instructions = catalogs[0]!.models[0]!.base_instructions as string;
		expect(instructions).toMatch(/^Agent\./);
		expect(instructions).toContain("# Actions");
	});

	it("answers on turn.completed without waiting for the CLI to exit", async () => {
		const { run } = fakeRun([...started, message("ok"), completed], new Promise(() => {}));
		const models = modelsWith(run);
		const msg = await models.completeSimple(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!, user("x"));
		expect(msg.content).toEqual([{ type: "text", text: "ok" }]);
	});

	it("is chosen by NEXO_CODEX_P_TRANSPORT=exec", async () => {
		process.env[CODEX_P_TRANSPORT_ENV] = "exec";
		const { run, requests } = fakeRun([...started, message("ok"), completed]);
		const models = createModels();
		const serve: CodexPServerRunner = () => {
			throw new Error("app-server started");
		};
		models.setProvider(codexPProvider({ run, serve, catalog: async () => structuredClone(CATALOG) }));
		const msg = await models.completeSimple(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!, user("x"));
		expect(msg.content).toEqual([{ type: "text", text: "ok" }]);
		expect(requests[0]!.args[0]).toBe("exec");
	});

	it("loads the catalog once across calls", async () => {
		const { run } = fakeRun([...started, message("ok"), completed]);
		let loads = 0;
		const models = modelsWith(run, async () => {
			loads++;
			return structuredClone(CATALOG);
		});
		const model = models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!;
		await models.completeSimple(model, user("a"));
		await models.completeSimple(model, user("b"));
		expect(loads).toBe(1);
	});

	it("fails without spawning codex exec when the model is not in Codex's catalog", async () => {
		const { run, requests } = fakeRun([...started, message("ok"), completed]);
		const models = modelsWith(run, async () => ({ models: [] }));
		const msg = await models.completeSimple(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!, user("x"));
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toBe("codex exec failed: model gpt-6-astra is not in the Codex CLI's model catalog (codex debug models)");
		expect(requests).toHaveLength(0);
	});

	it("builds a strict schema that names the tools", () => {
		const schema = codexReplySchema([{ name: "read", description: "", parameters: Type.Object({ path: Type.String() }) }]) as any;
		expect(schema.additionalProperties).toBe(false);
		expect(schema.properties.tool_calls.items.properties.name.enum).toEqual(["read"]);
		expect(schema.properties.tool_calls.items.required).toEqual(["name", "arguments_json"]);
	});

	it("parses bad arguments as {} and non-JSON replies as text", () => {
		expect(parseCodexReply('{"text":"","tool_calls":[{"name":"read","arguments_json":"not json"}]}').calls[0]).toMatchObject({ name: "read", arguments: {} });
		expect(parseCodexReply("plain words")).toEqual({ text: "plain words", calls: [] });
	});

	it("reports turn.failed as an error", async () => {
		const { run } = fakeRun([...started, { type: "error", message: "Your access token could not be refreshed." }, { type: "turn.failed", error: { message: "Your access token could not be refreshed." } }], { code: 1, stderr: "" });
		const models = modelsWith(run);
		const msg = await models.completeSimple(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!, user("x"));
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toBe("codex exec failed: Your access token could not be refreshed.");
	});

	it("reports stderr when the CLI exits without completing a turn", async () => {
		const { run } = fakeRun([], { code: null, stderr: "spawn codex ENOENT" });
		const models = modelsWith(run);
		const msg = await models.completeSimple(models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!, user("x"));
		expect(msg.errorMessage).toBe("codex exec failed: spawn codex ENOENT");
	});
});

/** What the fake app-server does for one `turn/start`. */
interface TurnScript {
	/** Notifications sent after the reply, each given the thread and turn ids. */
	notices?: [string, object][];
	/** How the turn ends (`completed` by default), and the error a failed one carries. */
	status?: "completed" | "failed";
	error?: string;
	/** Sends the notices, then waits for `turn/interrupt`. */
	hang?: boolean;
	/** The server process dies when this turn starts. */
	die?: boolean;
}

interface FakeServerOptions {
	/** `thread/fork` fails with this message. */
	forkError?: string;
	/** Preview of the threads `thread/fork` returns (`""`, a fork with no history, by default). */
	forkPreview?: string;
	/** Threads `thread/list` returns. */
	listed?: { id: string }[];
	/** Sees each `turn/start` as it arrives. */
	onTurn?: (params: any) => void;
}

/** A scripted `codex app-server`: answers the handshake and thread requests, and plays one script per turn (across spawns). */
function fakeServer(options: FakeServerOptions, ...scripts: TurnScript[]) {
	const spawns: CodexPServerRequest[] = [];
	const requests: { method: string; params: any }[] = [];
	const notifications: string[] = [];
	let threads = 0;
	let turns = 0;
	const serve: CodexPServerRunner = (request) => {
		spawns.push(request);
		const out: string[] = [];
		let notify: (() => void) | undefined;
		let done = false;
		const hung = new Map<string, string>();
		let resolveExit!: (r: { code: number | null; stderr: string }) => void;
		const exit = new Promise<{ code: number | null; stderr: string }>((r) => {
			resolveExit = r;
		});
		const emit = (m: object) => {
			if (done) return;
			out.push(JSON.stringify(m));
			notify?.();
		};
		const stop = (code: number | null, stderr = "") => {
			done = true;
			resolveExit({ code, stderr });
			notify?.();
		};
		const lines = (async function* () {
			while (true) {
				if (out.length) {
					yield out.shift()!;
					continue;
				}
				if (done) return;
				await new Promise<void>((r) => {
					notify = r;
				});
				notify = undefined;
			}
		})();
		const complete = (threadId: string, turnId: string, status: string, error?: string) =>
			emit({ method: "turn/completed", params: { threadId, turn: { id: turnId, status, error: error ? { message: error } : null } } });
		const write = (line: string) => {
			const msg = JSON.parse(line) as { id?: number; method?: string; params?: any };
			if (!msg.method) return;
			if (msg.id === undefined) {
				notifications.push(msg.method);
				return;
			}
			const p = msg.params ?? {};
			requests.push({ method: msg.method, params: p });
			const reply = (result: object) => emit({ id: msg.id, result });
			switch (msg.method) {
				case "initialize":
					return reply({ userAgent: "fake" });
				case "thread/start":
					return reply({ thread: { id: `t${++threads}` } });
				case "thread/fork":
					if (options.forkError) return emit({ id: msg.id, error: { code: -32600, message: options.forkError } });
					return reply({ thread: { id: `f${++threads}`, preview: options.forkPreview ?? "" } });
				case "thread/list":
					return reply({ data: options.listed ?? [] });
				case "turn/interrupt":
					reply({});
					if (hung.get(p.threadId) === p.turnId) {
						hung.delete(p.threadId);
						queueMicrotask(() => complete(p.threadId, p.turnId, "interrupted"));
					}
					return;
				case "turn/start": {
					const script = scripts[turns] ?? scripts.at(-1) ?? {};
					const turnId = `u${++turns}`;
					options.onTurn?.(p);
					if (script.die) return stop(1, "fatal: boom");
					reply({ turn: { id: turnId, status: "inProgress", items: [] } });
					queueMicrotask(() => {
						for (const [method, params] of script.notices ?? []) emit({ method, params: { threadId: p.threadId, turnId, ...params } });
						if (script.hang) hung.set(p.threadId, turnId);
						else complete(p.threadId, turnId, script.status ?? "completed", script.error);
					});
					return;
				}
				default:
					return reply({});
			}
		};
		return { write, lines, exit, kill: () => stop(null) };
	};
	const of = (method: string) => requests.filter((r) => r.method === method).map((r) => r.params);
	return { serve, spawns, requests, notifications, of };
}

const usage = { totalTokens: 107, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 0 };
const tokens: [string, object] = ["thread/tokenUsage/updated", { tokenUsage: { last: usage, total: usage, modelContextWindow: 272000 } }];
function say(text: string, chunks: string[] = [text], id = "m1"): [string, object][] {
	return [...chunks.map((delta): [string, object] => ["item/agentMessage/delta", { itemId: id, delta }]), ["item/completed", { item: { type: "agentMessage", id, text } }]];
}
function think(text: string, id = "r1"): [string, object][] {
	return [
		["item/reasoning/summaryTextDelta", { itemId: id, delta: text, summaryIndex: 0 }],
		["item/completed", { item: { type: "reasoning", id, summary: [text], content: [] } }],
	];
}
const ok = (text: string, chunks?: string[]): TurnScript => ({ notices: [...say(text, chunks), tokens] });
const textOf = (input: { type: string; text?: string }[]) =>
	input
		.filter((i) => i.type === "text")
		.map((i) => i.text)
		.join("");

function serverModels(serve: CodexPServerRunner, extra: CodexPProviderOptions = {}) {
	const models = createModels();
	models.setProvider(codexPProvider({ serve, catalog: async () => structuredClone(CATALOG), codexHome: scratch("nexo-codex-home-"), threadsRoot: scratch("nexo-codex-threads-"), ...extra }));
	return models;
}
const astra = (models: ReturnType<typeof createModels>) => models.getModel(CODEX_P_PROVIDER, "gpt-6-astra")!;

describe("codex-p provider, app-server transport", () => {
	it("runs calls on one app-server with Codex's tools, prompt sections and the user's MCP servers off", async () => {
		const home = scratch("nexo-codex-home-");
		writeFileSync(join(home, "config.toml"), ['model = "gpt-6-astra"', "[mcp_servers.temporal]", 'command = "temporal-mcp"', "[mcp_servers.temporal.env]", 'X = "1"', '[mcp_servers."github.com/x"]', 'command = "x"'].join("\n"));
		const { serve, spawns, notifications, of } = fakeServer({}, { notices: [...think("plan"), ...say("Hello", ["Hel", "lo"]), tokens] }, ok("Again"));
		let loads = 0;
		const catalog = async () => {
			loads++;
			return structuredClone(CATALOG);
		};
		const models = serverModels(serve, { codexHome: home, forks: false, catalog });
		const s = models.streamSimple(astra(models), { systemPrompt: 'Be "terse".', ...user("hi") }, { reasoning: "minimal" });
		const deltas: string[] = [];
		for await (const e of s) if (e.type === "text_delta" || e.type === "thinking_delta") deltas.push(`${e.type}:${e.delta}`);
		const msg = await s.result();
		expect(deltas).toEqual(["thinking_delta:plan", "text_delta:Hel", "text_delta:lo"]);
		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "Hello" },
		]);
		expect(msg.usage).toMatchObject({ input: 60, cacheRead: 40, output: 7, totalTokens: 107 });
		const second = await models.completeSimple(astra(models), { systemPrompt: 'Be "terse".', ...user("again") });
		expect(second.content).toEqual([{ type: "text", text: "Again" }]);
		expect(spawns).toHaveLength(1);
		expect(loads).toBe(1);

		const args = spawns[0]!.args;
		expect(args[0]).toBe("app-server");
		expect(args).toEqual(expect.arrayContaining(['approval_policy="never"', "notify=[]", 'web_search="disabled"', "include_environment_context=false"]));
		expect(args).toEqual(expect.arrayContaining(["--disable", "shell_tool", "unified_exec", "multi_agent", "plugins"]));
		expect(args.filter((a) => a.startsWith("mcp_servers"))).toEqual(['mcp_servers={"temporal"={enabled=false},"github.com/x"={enabled=false}}']);
		const flag = args.find((a) => a.startsWith("model_catalog_json="))!;
		const stripped = JSON.parse(readFileSync(JSON.parse(flag.slice("model_catalog_json=".length)) as string, "utf8")) as CodexCatalog;
		for (const m of stripped.models) expect(m).toMatchObject({ base_instructions: "You are a helpful assistant.", tool_mode: "direct_model_only", shell_type: "disabled" });
		expect(stripped.models[0]).not.toHaveProperty("multi_agent_version");

		expect(of("initialize")[0].capabilities).toMatchObject({ experimentalApi: true });
		expect(notifications).toContain("initialized");
		expect(of("thread/start")[0]).toMatchObject({ model: "gpt-6-astra", baseInstructions: 'Be "terse".', sandbox: "read-only", approvalPolicy: "never", ephemeral: true });
		expect(of("turn/start")[0]).toEqual({ threadId: "t1", input: [{ type: "text", text: "hi", text_elements: [] }], effort: "low" });
		expect(of("thread/unsubscribe").map((p) => p.threadId)).toEqual(["t1", "t2"]);
	});

	it("turns the schema-constrained reply into tool calls and streams its text field", async () => {
		const reply = JSON.stringify({ text: "Reading it.", tool_calls: [{ name: "read", arguments_json: JSON.stringify({ path: "a.ts" }) }] });
		const { serve, of } = fakeServer({}, { notices: [...say(reply, [reply.slice(0, 12), reply.slice(12)]), tokens] });
		const models = serverModels(serve);
		const s = models.streamSimple(astra(models), toolContext());
		const deltas: string[] = [];
		for await (const e of s) if (e.type === "text_delta") deltas.push(e.delta);
		const msg = await s.result();
		expect(msg.stopReason).toBe("toolUse");
		expect(msg.content[0]).toEqual({ type: "text", text: "Reading it." });
		expect(msg.content[1]).toMatchObject({ type: "toolCall", name: "read", arguments: { path: "a.ts" } });
		expect(deltas.join("")).toBe("Reading it.");
		expect(of("thread/start")[0].baseInstructions).toMatch(/^Agent\.\n\n# Actions/);
		expect(of("turn/start")[0].outputSchema).toEqual(codexReplySchema(toolContext().tools!));
	});

	it("forks the key's base thread before its first turn when no kept thread matches", async () => {
		const { serve, of } = fakeServer({}, ok("one"), ok("two"), ok("three"));
		const models = serverModels(serve);
		await models.completeSimple(astra(models), { systemPrompt: "S.", ...user("a") });
		const msg = await models.completeSimple(astra(models), { systemPrompt: "S.", ...user("b") });
		await models.completeSimple(astra(models), { systemPrompt: "Other.", ...user("c") });
		expect(msg.content).toEqual([{ type: "text", text: "two" }]);
		expect(of("thread/start").map((p) => [p.baseInstructions, p.ephemeral])).toEqual([
			["S.", false],
			["Other.", false],
		]);
		expect(of("thread/fork")).toEqual([{ threadId: "t1", ephemeral: true, excludeTurns: true, beforeTurnId: "u1" }]);
		expect(of("turn/start").map((p) => p.threadId)).toEqual(["t1", "f2", "t3"]);
		// A base is unloaded after its call, not deleted: later calls still fork it.
		expect(of("thread/delete")).toEqual([]);
		expect(of("thread/unsubscribe").map((p) => p.threadId)).toEqual(["t1", "f2", "t3"]);
	});

	it("starts ephemeral threads when NEXO_CODEX_P_FORKS=0", async () => {
		process.env[CODEX_P_FORKS_ENV] = "0";
		const { serve, of } = fakeServer({}, ok("one"));
		const models = serverModels(serve);
		await models.completeSimple(astra(models), user("a"));
		await models.completeSimple(astra(models), user("b"));
		expect(of("thread/start").map((p) => p.ephemeral)).toEqual([true, true]);
		expect(of("thread/fork")).toEqual([]);
	});

	it("makes a new base when the old one cannot be forked, and deletes the old one", async () => {
		const { serve, of } = fakeServer({ forkError: "no rollout found for thread id t1" }, ok("one"), ok("two"));
		const models = serverModels(serve);
		await models.completeSimple(astra(models), user("a"));
		const msg = await models.completeSimple(astra(models), user("b"));
		expect(msg.content).toEqual([{ type: "text", text: "two" }]);
		expect(of("thread/start").map((p) => p.ephemeral)).toEqual([false, false]);
		expect(of("thread/delete").map((p) => p.threadId)).toEqual(["t1"]);
	});

	it("turns forks off when a fork carries the base's turns, as on a Codex that ignores beforeTurnId", async () => {
		const { serve, of } = fakeServer({ forkPreview: "a" }, ok("one"), ok("two"), ok("three"));
		const models = serverModels(serve);
		await models.completeSimple(astra(models), user("a"));
		const msg = await models.completeSimple(astra(models), user("b"));
		await models.completeSimple(astra(models), user("c"));
		expect(msg.content).toEqual([{ type: "text", text: "two" }]);
		expect(of("thread/fork")).toHaveLength(1);
		expect(of("thread/start").map((p) => p.ephemeral)).toEqual([false, true, true]);
		expect(of("turn/start").map((p) => p.threadId)).toEqual(["t1", "t3", "t4"]);
		expect(of("thread/unsubscribe").map((p) => p.threadId)).toContain("f2");
		expect(of("thread/delete").map((p) => p.threadId)).toEqual(["t1"]);
	});

	it("reuses a conversation's thread and sends only the new entries", async () => {
		const { serve, of } = fakeServer({}, ok("Hello"), ok("Sure"), ok("Fresh"));
		const models = serverModels(serve);
		const on = { metadata: { [CODEX_P_REUSE_META]: true } };
		const first = user("hi");
		const reply = await models.completeSimple(astra(models), first, on);
		const next = { messages: [...first.messages, reply, { role: "user" as const, content: "next", timestamp: 2 }] };
		const msg = await models.completeSimple(astra(models), next, on);
		expect(msg.content).toEqual([{ type: "text", text: "Sure" }]);
		const second = of("turn/start")[1];
		expect(second.threadId).toBe("t1");
		expect(textOf(second.input)).toBe("<user>\nnext\n</user>\n\nWrite the assistant's next turn, continuing from the last entry above.");
		expect(of("thread/start")).toHaveLength(1);
		expect(of("thread/unsubscribe")).toEqual([]);

		// The environment variable wins over the call's switch: a fork of the base, with the whole transcript.
		process.env[CODEX_P_REUSE_ENV] = "0";
		await models.completeSimple(astra(models), { messages: [...next.messages, msg, { role: "user" as const, content: "more", timestamp: 3 }] }, on);
		const third = of("turn/start")[2];
		expect(third.threadId).toBe("f2");
		expect(textOf(third.input)).toContain("<user>\nhi\n</user>");
	});

	it("drops a kept thread that fails before any output for a new one holding the whole transcript", async () => {
		const { serve, of } = fakeServer({}, ok("Hello"), { status: "failed", error: "thread is gone" }, ok("Again"));
		const models = serverModels(serve, { reuseSessions: true });
		const first = user("hi");
		const reply = await models.completeSimple(astra(models), first);
		const msg = await models.completeSimple(astra(models), { messages: [...first.messages, reply, { role: "user" as const, content: "next", timestamp: 2 }] });
		expect(msg.content).toEqual([{ type: "text", text: "Again" }]);
		const [, failed, rerun] = of("turn/start");
		expect(failed.threadId).toBe("t1");
		expect(rerun.threadId).toBe("f2");
		expect(textOf(rerun.input)).toMatch(/^<user>\nhi\n<\/user>[\s\S]*<user>\nnext\n<\/user>/);
	});

	it("passes images as localImage inputs in place, as files that exist during the turn", async () => {
		const seen: boolean[] = [];
		const onTurn = (p: { input: { type: string; path?: string }[] }) => {
			for (const i of p.input) if (i.type === "localImage") seen.push(existsSync(i.path!));
		};
		const { serve, of } = fakeServer({ onTurn }, ok("A dot."));
		const models = serverModels(serve);
		const content = [
			{ type: "text" as const, text: "look" },
			{ type: "image" as const, data: PNG, mimeType: "image/png" },
		];
		await models.completeSimple(astra(models), { messages: [{ role: "user", content, timestamp: 1 }] });
		const input = of("turn/start")[0].input;
		expect(input.map((i: { type: string }) => i.type)).toEqual(["text", "localImage"]);
		expect(input[1].path).toMatch(/image-1\.png$/);
		expect(seen).toEqual([true]);
		await tick();
		expect(existsSync(input[1].path)).toBe(false);
	});

	it("reports a failed turn as an error and keeps no thread", async () => {
		const denied: [string, object] = ["error", { error: { message: "Your access token could not be refreshed." }, willRetry: false }];
		const { serve, of } = fakeServer({}, { notices: [denied], status: "failed" });
		const models = serverModels(serve, { reuseSessions: true });
		const msg = await models.completeSimple(astra(models), user("x"));
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toBe("codex app-server failed: Your access token could not be refreshed.");
		expect(of("thread/unsubscribe").map((p) => p.threadId)).toEqual(["t1"]);
	});

	it("stops a turn that reaches a Codex tool of its own", async () => {
		const { serve, of } = fakeServer({}, { notices: [["item/started", { item: { type: "commandExecution", id: "c1" } }]], hang: true });
		const models = serverModels(serve);
		const msg = await models.completeSimple(astra(models), user("x"));
		expect(msg.errorMessage).toBe('codex app-server failed: stopped: native tool call "commandExecution" (codex-p offers no tools)');
		expect(of("turn/interrupt")).toEqual([{ threadId: "t1", turnId: "u1" }]);
	});

	it("interrupts the turn when the request is aborted", async () => {
		const ac = new AbortController();
		const { serve, of } = fakeServer({ onTurn: () => setTimeout(() => ac.abort(), 5) }, { hang: true });
		const models = serverModels(serve);
		const msg = await models.completeSimple(astra(models), user("x"), { signal: ac.signal });
		expect(msg.stopReason).toBe("aborted");
		expect(of("turn/interrupt")).toEqual([{ threadId: "t1", turnId: "u1" }]);
	});

	it("interrupts a turn that stays silent for NEXO_CODEX_P_IDLE_MS", async () => {
		process.env[CODEX_P_IDLE_ENV] = "30";
		const { serve, of } = fakeServer({}, { hang: true });
		const models = serverModels(serve);
		const msg = await models.completeSimple(astra(models), user("x"));
		expect(msg.errorMessage).toBe("codex app-server failed: no output for 0s");
		expect(of("turn/interrupt")).toHaveLength(1);
	});

	it("starts a new server when one dies under a turn, and runs the turn again once", async () => {
		const { serve, spawns } = fakeServer({}, { die: true }, ok("back"));
		const models = serverModels(serve);
		const msg = await models.completeSimple(astra(models), user("x"));
		expect(msg.content).toEqual([{ type: "text", text: "back" }]);
		expect(spawns).toHaveLength(2);
	});

	it("reports the server's last stderr line when it keeps dying", async () => {
		const { serve, spawns } = fakeServer({}, { die: true });
		const models = serverModels(serve);
		const msg = await models.completeSimple(astra(models), user("x"));
		expect(msg.errorMessage).toBe("codex app-server failed: fatal: boom");
		expect(spawns).toHaveLength(2);
	});

	it("fails without starting a thread when the model is not in Codex's catalog", async () => {
		const { serve, of } = fakeServer({}, ok("x"));
		const models = serverModels(serve, { catalog: async () => ({ models: [] }) });
		const msg = await models.completeSimple(astra(models), user("x"));
		expect(msg.errorMessage).toBe("codex app-server failed: model gpt-6-astra is not in the Codex CLI's model catalog (codex debug models)");
		expect(of("thread/start")).toHaveLength(0);
	});

	it("deletes the persisted threads that servers now gone left behind", async () => {
		const root = scratch("nexo-codex-threads-");
		// No such process; an earlier server of this process; pid 1, which is alive.
		const dead = join(root, "4194301.dead");
		const earlier = join(root, `${process.pid}.earlier`);
		const running = join(root, "1.running");
		for (const dir of [dead, earlier, running]) mkdirSync(dir);
		const { serve, of } = fakeServer({ listed: [{ id: "old" }] }, ok("x"));
		const models = serverModels(serve, { threadsRoot: root });
		await models.completeSimple(astra(models), user("x"));
		await tick();
		expect(of("thread/list").map((p) => p.cwd).sort()).toEqual([dead, earlier].sort());
		expect(of("thread/delete").map((p) => p.threadId)).toEqual(["old", "old"]);
		expect(existsSync(dead)).toBe(false);
		expect(existsSync(running)).toBe(true);
	});

	it("finds the MCP servers a config.toml defines, in every TOML form, and turns each off in a form -c accepts", () => {
		const toml = [
			'mcp_servers.rootdotted.command = "a"',
			"[mcp_servers.alpha]",
			'command = "a"',
			'mcp_servers.nested.command = "not a server"',
			"[mcp_servers.alpha.env]",
			'K = "v"',
			"[mcp_servers]",
			'beta = { command = "b" }',
			'gamma.command = "c"',
			'"@scope/srv" = { command = "s" }',
			'[mcp_servers."quoted name"]',
			"[mcp_servers.'lit.name'.env]",
			"[[profiles.list]]",
			'delta = { command = "d" }',
			"[other] # comment",
			'epsilon = { command = "e" }',
		].join("\n");
		expect(userMcpServers(toml)).toEqual(["rootdotted", "alpha", "beta", "gamma", "@scope/srv", "quoted name", "lit.name"]);
		expect(mcpServersOff([])).toBeUndefined();
		expect(mcpServersOff(["node_repl", "github.com/x", 'say "hi"'])).toBe('mcp_servers={"node_repl"={enabled=false},"github.com/x"={enabled=false},"say \\"hi\\""={enabled=false}}');
	});
});
