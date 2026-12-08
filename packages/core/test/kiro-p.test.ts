import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createModels, type Context } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLEARED_TOOL_OUTPUT } from "../src/engine/context-trim.ts";
import { KIRO_P_IDLE_ENV, KIRO_P_PROVIDER, KIRO_P_REUSE_ENV, KIRO_P_REUSE_META, kiroPProvider, type KiroPRequest, type KiroPRunner, nexoModels, parseReply, usageCredits } from "../src/index.ts";

/** What the fake agent does for one `session/prompt`. */
interface Script {
	updates?: object[];
	stopReason?: string;
	/** JSON-RPC error message instead of a result. */
	error?: string;
	/** Never answers, except to a `session/cancel`. */
	hang?: boolean;
	/** The server process dies when this prompt arrives. */
	die?: boolean;
}

interface FakeOptions {
	/** Mode the server reports instead of the requested one. */
	mode?: string;
	/** Number of leading session/new calls that report the default mode (agent file not noticed yet). */
	lateAgentFor?: number;
	/** Advertise `session/delete` (Kiro CLI 3.7.0+) and record each delete. */
	canDelete?: boolean;
	/** Advertise `session/fork`; a fork is named `<parent>.f<n>` and starts on the model `auto`, as Kiro's does. */
	canFork?: boolean;
}

/** A scripted ACP server: answers initialize and session/new, and plays one script per prompt (across all spawns). */
function fakeAcp(options: FakeOptions, ...scripts: Script[]) {
	const spawns: KiroPRequest[] = [];
	const sessions: { cwd: string; meta: { modeId?: string; modelId?: string; effortLevel?: string }; agent: { tools?: unknown; permissions?: unknown } }[] = [];
	const prompts: string[] = [];
	const promptBlocks: { type: string; text?: string; data?: string; mimeType?: string }[][] = [];
	const cancels: string[] = [];
	const deletes: string[] = [];
	const forks: string[] = [];
	const promptSessions: string[] = [];
	const config = new Map<string, Record<string, string>>();
	const configOptions = (id: string) => Object.entries(config.get(id) ?? {}).map(([key, currentValue]) => ({ id: key, currentValue }));

	const run: KiroPRunner = (request) => {
		spawns.push(request);
		const out: string[] = [];
		let notify: (() => void) | undefined;
		let done = false;
		let hungPrompt: number | string | undefined;
		let resolveExit!: (r: { code: number | null; stderr: string }) => void;
		const exit = new Promise<{ code: number | null; stderr: string }>((r) => {
			resolveExit = r;
		});
		const emit = (m: object) => {
			out.push(JSON.stringify({ jsonrpc: "2.0", ...m }));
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

		const write = (line: string) => {
			const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, any> };
			if (msg.method === "initialize") emit({ id: msg.id, result: { protocolVersion: 1, ...(options.canDelete ? { agentCapabilities: { sessionCapabilities: { delete: {}, ...(options.canFork ? { fork: {} } : {}) } } } : {}) } });
			else if (msg.method === "session/fork") {
				const id = `${msg.params!.sessionId}.f${forks.length + 1}`;
				forks.push(id);
				config.set(id, { mode: config.get(msg.params!.sessionId)?.mode ?? "vibe", model: "auto" });
				emit({ id: msg.id, result: { sessionId: id, configOptions: configOptions(id) } });
			} else if (msg.method === "session/set_config_option") {
				config.get(msg.params!.sessionId)![msg.params!.configId] = msg.params!.value;
				emit({ id: msg.id, result: { configOptions: configOptions(msg.params!.sessionId) } });
			}
			else if (msg.method === "session/delete") {
				deletes.push(msg.params!.sessionId);
				emit({ id: msg.id, result: {} });
			}
			else if (msg.method === "session/new") {
				const meta = msg.params?._meta?.kiro ?? {};
				const agent = JSON.parse(readFileSync(join(msg.params!.cwd, ".kiro", "agents", `${meta.modeId}.json`), "utf8"));
				sessions.push({ cwd: msg.params!.cwd, meta, agent });
				const late = sessions.length <= (options.lateAgentFor ?? 0);
				config.set(`s${sessions.length}`, { mode: meta.modeId, model: meta.modelId, ...(meta.effortLevel ? { effortLevel: meta.effortLevel } : {}) });
				emit({ id: msg.id, result: { sessionId: `s${sessions.length}`, modes: { currentModeId: late ? "vibe" : (options.mode ?? meta.modeId) } } });
			} else if (msg.method === "session/prompt") {
				prompts.push(msg.params!.prompt[0].text);
				promptSessions.push(msg.params!.sessionId);
				promptBlocks.push(msg.params!.prompt);
				const script = scripts[prompts.length - 1] ?? scripts.at(-1) ?? {};
				if (script.die) return stop(1, "boom");
				if (script.hang) {
					hungPrompt = msg.id;
					return;
				}
				queueMicrotask(() => {
					for (const update of script.updates ?? []) emit({ method: "session/update", params: { sessionId: msg.params!.sessionId, update } });
					if (script.error) emit({ id: msg.id, error: { code: -32000, message: script.error } });
					else emit({ id: msg.id, result: { stopReason: script.stopReason ?? "end_turn" } });
				});
			} else if (msg.method === "session/cancel") {
				cancels.push(msg.params!.sessionId);
				if (hungPrompt !== undefined) emit({ id: hungPrompt, result: { stopReason: "cancelled" } });
				hungPrompt = undefined;
			}
		};
		return { write, lines, exit, kill: () => stop(null) };
	};
	return { run, spawns, sessions, prompts, promptBlocks, cancels, deletes, forks, promptSessions, config };
}

const chunk = (text: string, kind = "agent_message_chunk") => ({ sessionUpdate: kind, content: { type: "text", text } });

function modelsWith(run: KiroPRunner, reuseSessions = false) {
	const models = createModels();
	models.setProvider(kiroPProvider({ run, reuseSessions }));
	return models;
}

const plain = (text = "hi"): Context => ({ messages: [{ role: "user", content: text, timestamp: 1 }] });

const toolContext = (): Context => ({
	systemPrompt: "Agent.",
	tools: [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) }],
	messages: [{ role: "user", content: "open a.ts", timestamp: 1 }],
});

afterEach(() => {
	delete process.env[KIRO_P_REUSE_ENV];
	delete process.env[KIRO_P_IDLE_ENV];
});

describe("kiro-p provider", () => {
	it("registers Kiro's model ids under kiro-p in nexoModels", () => {
		const models = nexoModels();
		expect(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")).toMatchObject({ provider: "kiro-p", api: "kiro-p", contextWindow: 1_000_000, reasoning: true });
		expect(models.getModel(KIRO_P_PROVIDER, "auto")).toBeDefined();
		expect(models.getModel(KIRO_P_PROVIDER, "glm-5")?.cost.input).toBe(0);
	});

	it("deletes sessions it does not keep when the server supports session/delete", async () => {
		const fake = fakeAcp({ canDelete: true, lateAgentFor: 1 }, { updates: [chunk("hi")] });
		const models = modelsWith(fake.run);
		await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!, plain());
		// s1 ran Kiro's default agent and was replaced; s2 answered and was not kept (reuse is off).
		expect(fake.deletes).toEqual(["s1", "s2"]);
	});

	it("sends no session/delete to a server that does not advertise it", async () => {
		const fake = fakeAcp({}, { updates: [chunk("hi")] });
		const models = modelsWith(fake.run);
		await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!, plain());
		expect(fake.deletes).toEqual([]);
	});

	it("stops keeping a session once Kiro's context nears its compaction threshold", async () => {
		const usage = (usagePercentage: number) => ({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage, summarizationThreshold: 80 } } });
		const fake = fakeAcp({ canDelete: true }, { updates: [usage(75), chunk("a")] }, { updates: [usage(20), chunk("b")] }, { updates: [chunk("c")] });
		const models = modelsWith(fake.run, true);
		const model = models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!;
		const first = plain("alpha");
		const r1 = await models.completeSimple(model, first);
		const second: Context = { messages: [...first.messages, r1, { role: "user", content: "bravo", timestamp: 2 }] };
		const r2 = await models.completeSimple(model, second);
		const third: Context = { messages: [...second.messages, r2, { role: "user", content: "charlie", timestamp: 3 }] };
		await models.completeSimple(model, third);
		// s1 neared the threshold, so turn two started s2 with the whole transcript; s2 was kept and reused for turn three.
		expect(fake.sessions).toHaveLength(2);
		expect(fake.deletes).toEqual(["s1"]);
		expect(fake.prompts[1]).toContain("alpha");
		expect(fake.prompts[2]).toContain("charlie");
		expect(fake.prompts[2]).not.toContain("alpha");
	});

	it("reports the credits Kiro billed and estimates input tokens from the context fill", async () => {
		const info = (kiro: object) => ({ sessionUpdate: "session_info_update", _meta: { kiro } });
		const fake = fakeAcp(
			{},
			{
				updates: [
					chunk("hi"),
					info({ kind: "context_usage", usagePercentage: 10, summarizationThreshold: 80 }),
					info({ kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", unitPlural: "credits", usage: 0.25 }] }),
					// The running session total repeats the turn's amount and must not be counted twice.
					info({ kind: "session_usage", credits: [{ usage: 0.25, unit: "credit" }] }),
				],
			},
		);
		const models = modelsWith(fake.run);
		const model = models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!;
		const reply = await models.completeSimple(model, plain());
		expect(usageCredits(reply.usage)).toBeCloseTo(0.25);
		expect(reply.usage.input).toBe(Math.round(model.contextWindow * 0.1));
		expect(reply.usage.cost.total).toBe(0);
	});

	it("reports no credits when Kiro sends none", async () => {
		const fake = fakeAcp({}, { updates: [chunk("hi")] });
		const models = modelsWith(fake.run);
		const reply = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!, plain());
		expect(usageCredits(reply.usage)).toBe(0);
		expect(reply.usage.input).toBe(0);
	});

	it("streams text and thinking through an ACP session with a no-tools agent", async () => {
		const fake = fakeAcp({}, { updates: [chunk("hmm", "agent_thought_chunk"), chunk("Hel"), chunk("lo")] });
		const models = modelsWith(fake.run);
		const model = models.getModel(KIRO_P_PROVIDER, "claude-haiku-4.5")!;
		const s = models.streamSimple(model, { systemPrompt: "Be terse.", messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { reasoning: "minimal" });
		const deltas: string[] = [];
		for await (const e of s) if (e.type === "text_delta") deltas.push(e.delta);
		const msg = await s.result();

		expect(deltas).toEqual(["Hel", "lo"]);
		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "Hello" },
		]);
		expect(fake.spawns[0]!.args).toEqual(["acp", "--agent-engine=v3"]);
		expect(fake.sessions[0]!.meta).toEqual({ modeId: expect.stringMatching(/^nexo-[0-9a-f]{12}$/), modelId: "claude-haiku-4.5", effortLevel: "low" });
		expect(fake.prompts[0]).toBe("hi");
	});

	it("sends images as ACP image blocks in place, and declares image input", async () => {
		const fake = fakeAcp({}, { updates: [chunk("Red.")] });
		const models = modelsWith(fake.run);
		const model = models.getModel(KIRO_P_PROVIDER, "claude-haiku-4.5")!;
		expect(model.input).toContain("image");
		await models.completeSimple(model, {
			messages: [{ role: "user", content: [{ type: "text", text: "What color?" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "One word." }], timestamp: 1 }],
		});
		expect(fake.promptBlocks[0]).toEqual([
			{ type: "text", text: "What color?\n" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "text", text: "\nOne word." },
		]);
	});

	it("turns the JSON reply into tool calls when tools are passed", async () => {
		const fake = fakeAcp({}, { updates: [chunk('```json\n{"text":"Reading it.","tool_calls":[{"name":"read","arguments":{"path":"a.ts"}}]}\n```')] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!, toolContext());

		expect(msg.stopReason).toBe("toolUse");
		expect(msg.content[0]).toEqual({ type: "text", text: "Reading it." });
		expect(msg.content[1]).toMatchObject({ type: "toolCall", name: "read", arguments: { path: "a.ts" } });
		expect(msg.content).toHaveLength(2);
	});

	it("streams thinking and the reply's text field while a tools reply is still being written", async () => {
		const fake = fakeAcp({}, { updates: [chunk("plan", "agent_thought_chunk"), chunk('{"text":"Read'), chunk('ing \\"it\\".","tool_'), chunk('calls":[{"name":"read","arguments":{"path":"a.ts"}}]}')] });
		const models = modelsWith(fake.run);
		const s = models.streamSimple(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!, toolContext());
		const seen: string[] = [];
		for await (const e of s) if (e.type === "text_delta" || e.type === "thinking_delta") seen.push(`${e.type}:${e.delta}`);
		const msg = await s.result();

		expect(seen).toEqual(["thinking_delta:plan", "text_delta:Read", 'text_delta:ing "it".']);
		expect(msg.stopReason).toBe("toolUse");
		expect(msg.content).toHaveLength(3);
		expect(msg.content[1]).toEqual({ type: "text", text: 'Reading "it".' });
		expect(msg.content[2]).toMatchObject({ type: "toolCall", name: "read" });
	});

	it("keeps the parsed text when the model writes the reply twice", async () => {
		const fake = fakeAcp({}, { updates: [chunk('{"text":"first","tool_calls":[]}\nNo fence:\n{"text":"second","tool_calls":[]}')] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, toolContext());
		expect(msg.content).toEqual([{ type: "text", text: "second" }]);
	});

	it("fails with a retryable format error when the reply is still a botched JSON object after the correction", async () => {
		const bad = { updates: [chunk('{"text":"x","tool_calls":[{"name":"nope","arguments":{}}]}')] };
		const fake = fakeAcp({}, bad, bad);
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, toolContext());

		expect(fake.prompts).toHaveLength(2);
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toBe("kiro-cli failed: reply was not a JSON object in the required format");
	});

	it("with session reuse on, sends only the new entries to the session that wrote the previous turn", async () => {
		const fake = fakeAcp(
			{},
			{ updates: [chunk('{"text":"Reading.","tool_calls":[{"name":"read","arguments":{"path":"a.ts"}}]}')] },
			{ updates: [chunk('{"text":"It is empty.","tool_calls":[]}')] },
			{ updates: [chunk('{"text":"Fresh.","tool_calls":[]}')] },
		);
		const models = modelsWith(fake.run, true);
		const model = models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!;
		const context = toolContext();
		const first = await models.completeSimple(model, context);
		const call = first.content.find((b) => b.type === "toolCall")!;
		const next: Context = { ...context, messages: [...context.messages, first, { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "(empty file)" }], isError: false, timestamp: 2 }] };
		const second = await models.completeSimple(model, next);

		expect(second.content).toEqual([{ type: "text", text: "It is empty." }]);
		expect(fake.sessions).toHaveLength(1);
		expect(fake.prompts[1]).toContain("(empty file)");
		expect(fake.prompts[1]).not.toContain("open a.ts");
		expect(fake.prompts[1]).toContain("Write the assistant's next turn");

		// A conversation whose earlier entries changed (compaction, trimming) gets a fresh session and the whole transcript.
		const rewritten: Context = { ...next, messages: [{ role: "user", content: "summary of earlier turns", timestamp: 1 }, ...next.messages.slice(1)] };
		await models.completeSimple(model, rewritten);
		expect(fake.sessions).toHaveLength(2);
		expect(fake.prompts[2]).toContain("summary of earlier turns");
	});

	it("keeps using the session when the engine has cleared an earlier tool output it already holds", async () => {
		const fake = fakeAcp(
			{},
			{ updates: [chunk('{"text":"Reading.","tool_calls":[{"name":"read","arguments":{"path":"a.ts"}}]}')] },
			{ updates: [chunk('{"text":"Again.","tool_calls":[{"name":"read","arguments":{"path":"b.ts"}}]}')] },
			{ updates: [chunk('{"text":"Done.","tool_calls":[]}')] },
		);
		const models = modelsWith(fake.run, true);
		const model = models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!;
		const context = toolContext();
		const result = (id: string, text: string) => ({ role: "toolResult" as const, toolCallId: id, toolName: "read", content: [{ type: "text" as const, text }], isError: false, timestamp: 2 });
		const first = await models.completeSimple(model, context);
		const firstCall = first.content.find((b) => b.type === "toolCall")!;
		const two: Context = { ...context, messages: [...context.messages, first, result(firstCall.id, "contents of a")] };
		const second = await models.completeSimple(model, two);
		const secondCall = second.content.find((b) => b.type === "toolCall")!;
		const three: Context = { ...context, messages: [...context.messages, first, result(firstCall.id, CLEARED_TOOL_OUTPUT), second, result(secondCall.id, "contents of b")] };
		const third = await models.completeSimple(model, three);

		expect(third.content).toEqual([{ type: "text", text: "Done." }]);
		expect(fake.sessions).toHaveLength(1);
		expect(fake.prompts[2]).toContain("contents of b");
		expect(fake.prompts[2]).not.toContain(CLEARED_TOOL_OUTPUT);
	});

	describe("with a server that can fork", () => {
		const READ = '{"text":"Reading.","tool_calls":[{"name":"read","arguments":{"path":"a.ts"}}]}';
		const DONE = '{"text":"It is empty.","tool_calls":[]}';
		const setup = (...scripts: Script[]) => {
			const fake = fakeAcp({ canDelete: true, canFork: true }, ...scripts);
			const models = modelsWith(fake.run, true);
			return { fake, models, model: models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")! };
		};
		const afterFirst = async (models: ReturnType<typeof modelsWith>, model: Parameters<ReturnType<typeof modelsWith>["completeSimple"]>[0]): Promise<Context> => {
			const context = toolContext();
			const first = await models.completeSimple(model, context, { reasoning: "high" });
			const call = first.content.find((b) => b.type === "toolCall")!;
			return { ...context, messages: [...context.messages, first, { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "(empty file)" }], isError: false, timestamp: 2 }] };
		};

		it("runs the next call on a fork with the model and effort set again, and the fork replaces the kept session", async () => {
			const { fake, models, model } = setup({ updates: [chunk(READ)] }, { updates: [chunk(DONE)] });
			const next = await afterFirst(models, model);
			const second = await models.completeSimple(model, next, { reasoning: "high" });

			expect(second.content).toEqual([{ type: "text", text: "It is empty." }]);
			expect(fake.sessions).toHaveLength(1);
			expect(fake.promptSessions).toEqual(["s1", "s1.f1"]);
			expect(fake.prompts[1]).not.toContain("open a.ts");
			expect(fake.config.get("s1.f1")).toMatchObject({ model: "claude-sonnet-5.5", effortLevel: fake.sessions[0]!.meta.effortLevel });
			expect(fake.deletes).toEqual(["s1"]);
		});

		it("retries a call that failed before any output on a second fork, sending only the new entries again", async () => {
			const { fake, models, model } = setup({ updates: [chunk(READ)] }, { error: "upstream timeout" }, { updates: [chunk(DONE)] });
			const second = await models.completeSimple(model, await afterFirst(models, model), { reasoning: "high" });

			expect(second.content).toEqual([{ type: "text", text: "It is empty." }]);
			expect(fake.sessions).toHaveLength(1);
			expect(fake.promptSessions).toEqual(["s1", "s1.f1", "s1.f2"]);
			expect(fake.prompts[2]).toBe(fake.prompts[1]);
			expect(fake.deletes).toEqual(["s1.f1", "s1"]);
		});

		it("keeps the session through a failed call, so the engine's retry is short too, and gives it up after two failed calls", async () => {
			const fail = { error: "upstream timeout" };
			const { fake, models, model } = setup({ updates: [chunk(READ)] }, fail, fail, fail, { updates: [chunk(DONE)] });
			const next = await afterFirst(models, model);
			const failed = await models.completeSimple(model, next, { reasoning: "high" });
			expect(failed.stopReason).toBe("error");
			// Both attempts ran on forks; the kept session was not prompted and is still there.
			expect(fake.promptSessions).toEqual(["s1", "s1.f1", "s1.f2"]);
			expect(fake.deletes).toEqual(["s1.f1", "s1.f2"]);

			// The retry forks once more; when that fails too, the session is given up for a fresh one with the whole transcript.
			const retried = await models.completeSimple(model, next, { reasoning: "high" });
			expect(retried.content).toEqual([{ type: "text", text: "It is empty." }]);
			expect(fake.promptSessions).toEqual(["s1", "s1.f1", "s1.f2", "s1.f3", "s2"]);
			expect(fake.prompts[4]).toContain("open a.ts");
			expect(fake.deletes).toEqual(["s1.f1", "s1.f2", "s1.f3", "s1"]);
		});

		it("keeps the session when a call on its fork is aborted", async () => {
			const { fake, models, model } = setup({ updates: [chunk(READ)] }, { hang: true }, { updates: [chunk(DONE)] });
			const next = await afterFirst(models, model);
			const controller = new AbortController();
			const pending = models.completeSimple(model, next, { reasoning: "high", signal: controller.signal });
			await vi.waitFor(() => expect(fake.promptSessions).toHaveLength(2));
			controller.abort();
			expect((await pending).stopReason).toBe("aborted");

			const second = await models.completeSimple(model, next, { reasoning: "high" });
			expect(second.content).toEqual([{ type: "text", text: "It is empty." }]);
			expect(fake.sessions).toHaveLength(1);
			expect(fake.promptSessions).toEqual(["s1", "s1.f1", "s1.f2"]);
		});

		it("keeps the session after a format correction", async () => {
			const { fake, models, model } = setup({ updates: [chunk("Sure, reading it.")] }, { updates: [chunk(READ)] }, { updates: [chunk(DONE)] });
			await models.completeSimple(model, await afterFirst(models, model), { reasoning: "high" });
			expect(fake.prompts[1]).toContain("not a single valid JSON object");
			expect(fake.sessions).toHaveLength(1);
			expect(fake.promptSessions).toEqual(["s1", "s1", "s1.f1"]);
		});
	});

	it("takes the session reuse switch per call from the request metadata, and the environment variable overrides it", async () => {
		const reply = (text: string) => ({ updates: [chunk(`{"text":"${text}","tool_calls":[]}`)] });
		const fake = fakeAcp({}, reply("one"), reply("two"), reply("three"), reply("four"));
		const models = modelsWith(fake.run);
		const model = models.getModel(KIRO_P_PROVIDER, "auto")!;
		const context = toolContext();
		const follow = (previous: Awaited<ReturnType<typeof models.completeSimple>>, base: Context): Context => ({ ...base, messages: [...base.messages, previous, { role: "user", content: "and then?", timestamp: 2 }] });
		const on = { metadata: { [KIRO_P_REUSE_META]: true } };

		const first = await models.completeSimple(model, context, on);
		const second = follow(first, context);
		const secondReply = await models.completeSimple(model, second, on);
		expect(fake.sessions).toHaveLength(1);

		// Switched off for the call (the setting changed): a fresh session with the whole transcript.
		const third = follow(secondReply, second);
		const thirdReply = await models.completeSimple(model, third, { metadata: { [KIRO_P_REUSE_META]: false } });
		expect(fake.sessions).toHaveLength(2);
		expect(fake.prompts[2]).toContain("open a.ts");

		process.env[KIRO_P_REUSE_ENV] = "0";
		await models.completeSimple(model, follow(thirdReply, third), on);
		expect(fake.sessions).toHaveLength(3);
	});

	it("corrects once on the same session when the tools reply is not JSON, then keeps the text", async () => {
		const fake = fakeAcp({}, { updates: [chunk("Sure, let me read it.")] }, { updates: [chunk("Still prose.")] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, toolContext());

		expect(fake.prompts).toHaveLength(2);
		expect(fake.sessions).toHaveLength(1);
		expect(fake.prompts[1]).toContain("not a single valid JSON object");
		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([{ type: "text", text: "Still prose." }]);
	});

	it("shares one server across calls and gives each call its own session", async () => {
		const fake = fakeAcp({}, { updates: [chunk("a")] });
		const models = modelsWith(fake.run);
		const model = models.getModel(KIRO_P_PROVIDER, "auto")!;
		await Promise.all([models.completeSimple(model, plain("one")), models.completeSimple(model, plain("two"))]);
		await models.completeSimple(model, plain("three"));

		expect(fake.spawns).toHaveLength(1);
		expect(fake.sessions).toHaveLength(3);
	});

	it("refuses to run when Kiro is not on the nexo agent", async () => {
		const fake = fakeAcp({ mode: "vibe" }, { updates: [chunk("hi")] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain());

		expect(fake.prompts).toHaveLength(0);
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toMatch(/^kiro-cli failed: stopped: agent "nexo-[0-9a-f]{12}" not applied \(mode vibe\)$/);
	});

	it("retries session creation while Kiro has not noticed the new agent file yet", async () => {
		const fake = fakeAcp({ lateAgentFor: 2 }, { updates: [chunk("hi")] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain());

		expect(fake.sessions).toHaveLength(3);
		expect(fake.prompts).toHaveLength(1);
		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([{ type: "text", text: "hi" }]);
	});

	it("writes a no-tools agent that denies every Kiro capability, so the model is offered no tools at all", async () => {
		const fake = fakeAcp({}, { updates: [chunk("hi")] });
		const models = modelsWith(fake.run);
		await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain("x"));

		expect(fake.sessions[0]!.agent.tools).toEqual([]);
		expect(fake.sessions[0]!.agent.permissions).toEqual({ rules: [{ capability: "all", effect: "deny" }] });
	});

	it("cancels the turn when the model calls a tool natively instead of listing it in tool_calls", async () => {
		const fake = fakeAcp({}, { updates: [{ sessionUpdate: "tool_call", toolCallId: "toolu_1", title: "bash", status: "in_progress" }, chunk('{"text":"done","tool_calls":[]}')] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "claude-sonnet-5.5")!, toolContext());

		expect(fake.cancels).toHaveLength(1);
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toBe('kiro-cli failed: stopped: native tool call "bash" (the nexo agent offers no tools)');
	});

	it("reports a prompt error", async () => {
		const fake = fakeAcp({}, { error: "The model 'x' is not available." });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain("x"));
		expect(msg.errorMessage).toBe("kiro-cli failed: The model 'x' is not available.");
	});

	it("replaces a server that died mid-turn and re-runs the turn once", async () => {
		const fake = fakeAcp({}, { die: true }, { updates: [chunk("back")] });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain("x"));

		expect(fake.spawns).toHaveLength(2);
		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([{ type: "text", text: "back" }]);
	});

	it("reports the server's last stderr line when it keeps dying", async () => {
		const fake = fakeAcp({}, { die: true });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain("x"));

		expect(fake.spawns).toHaveLength(2);
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toBe("kiro-cli failed: boom");
	});

	it("cancels a turn that stays silent past the idle limit", async () => {
		process.env[KIRO_P_IDLE_ENV] = "50";
		const fake = fakeAcp({}, { hang: true });
		const models = modelsWith(fake.run);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain("x"));

		expect(fake.cancels).toHaveLength(1);
		expect(msg.stopReason).toBe("error");
		expect(msg.errorMessage).toMatch(/no output/);
	});

	it("sends session/cancel and ends as aborted when the caller aborts", async () => {
		const fake = fakeAcp({}, { hang: true });
		const models = modelsWith(fake.run);
		const ctrl = new AbortController();
		setTimeout(() => ctrl.abort(), 30);
		const msg = await models.completeSimple(models.getModel(KIRO_P_PROVIDER, "auto")!, plain("x"), { signal: ctrl.signal });

		expect(fake.cancels).toHaveLength(1);
		expect(msg.stopReason).toBe("aborted");
	});
});

describe("parseReply", () => {
	const tools = toolContext().tools!;
	it("rejects unknown tool names and non-JSON", () => {
		expect(parseReply('{"text":"","tool_calls":[{"name":"rm","arguments":{}}]}', tools)).toBeUndefined();
		expect(parseReply("no json here", tools)).toBeUndefined();
		expect(parseReply('{"other":1}', tools)).toBeUndefined();
	});
	it("takes the last complete object when the reply repeats it after a self-correction", () => {
		const first = '{"text":"first try","tool_calls":[{"name":"read","arguments":{"path":"a.ts"}}]}';
		const second = '{"text":"second try","tool_calls":[{"name":"read","arguments":{"path":"b.ts"}}]}';
		const raw = `Starting now.\n\n\`\`\`json\n${first}\n\`\`\`\n\nWait, the reply must be a single JSON object with no code fence.\n\n${second}`;
		expect(parseReply(raw, tools)).toMatchObject({ text: "second try", calls: [{ name: "read", arguments: { path: "b.ts" } }] });
	});
	it("accepts a plain final answer", () => {
		expect(parseReply('{"text":"done","tool_calls":[]}', tools)).toEqual({ text: "done", calls: [] });
	});
});
