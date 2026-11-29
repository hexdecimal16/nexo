import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseStep, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { listSpans, openDb } from "@nexo/store";
import { checkSetup, createNexo, type EngineEvent, loadImageFile, SETTING_GROUPS } from "../src/index.ts";

/** A 2×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAEUlEQVR4nGP4z8DAwMDAAAAZ8AL+8V3m9wAAAABJRU5ErkJggg==", "base64");

const config = {
	models: { s1: { provider: "faux", id: "fast" }, s2: { provider: "faux", id: "fast" } },
	providers: { faux: { retryBaseDelayMs: 0, rateLimitBaseDelayMs: 0 } },
};

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(responses: FauxResponseStep[]) {
	const root = mkdtempSync(join(tmpdir(), "nexo-sdk-"));
	roots.push(root);
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify(config));
	const faux = fauxProvider({ models: [{ id: "fast", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] });
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	return { root, home, models, env: { PATH: process.env.PATH } as NodeJS.ProcessEnv };
}

describe("createNexo", () => {
	it("runs an instruction and delivers events to the run listener", async () => {
		const h = setup([fauxAssistantMessage("hello from the sdk")]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models });
		const events: EngineEvent[] = [];
		try {
			const result = await nexo.run({ instruction: "Say hello", budgetUsd: 0.5 }, { onEvent: (e) => events.push(e) });
			expect(result.status).toBe("succeeded");
			expect(result.output).toContain("hello from the sdk");
			expect(events.length).toBeGreaterThan(0);
		} finally {
			await nexo.close();
		}
	});

	it("runs a session turn", async () => {
		const h = setup([fauxAssistantMessage("turn one")]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models });
		try {
			const session = nexo.createSession({ cwd: h.root });
			const result = await session.turn("Hi");
			expect(result.output).toContain("turn one");
			expect(session.turns).toBe(1);
			session.close();
		} finally {
			await nexo.close();
		}
	});

	it("sends images with run requests and session turns, and keeps them in the session history", async () => {
		const seen: unknown[][] = [];
		const capture: FauxResponseStep = (context) => {
			const user = context.messages.filter((m) => m.role === "user").at(-1)!;
			seen.push(structuredClone(user.content as unknown[]));
			return fauxAssistantMessage("a red pixel");
		};
		const h = setup([capture, capture, capture]);
		writeFileSync(join(h.root, "dot.png"), PNG);
		// Background learn jobs would take the scripted replies meant for the turns.
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, config: { learning: { enabled: false } } });
		try {
			const image = loadImageFile(join(h.root, "dot.png")).image;
			const run = await nexo.run({ instruction: "What is this?", images: [image], budgetUsd: 0.5 });
			// The run folder keeps what the model saw, for the web UI.
			expect(readFileSync(join(run.runDir!, "inputs", "image-1.png"))).toEqual(PNG);
			expect(seen[0]!.slice(0, 2)).toEqual([{ type: "text", text: "What is this?" }, image]);

			const session = nexo.createSession({ cwd: h.root });
			await session.turn("And this?", { images: [image] });
			expect(seen[1]!.slice(0, 2)).toEqual([{ type: "text", text: "And this?" }, image]);
			// `@dot.png` attaches the file the same way.
			await session.turn("compare with @dot.png");
			expect((seen[2] as { type: string }[]).filter((b) => b.type === "image")).toHaveLength(1);
			// The saved history keeps the images, so a resumed session still has them.
			const users = session.transcript().flatMap((l) => (l.type === "message" && (l.message as { role: string }).role === "user" ? [l.message as { content: { type: string }[] }] : []));
			expect(users.map((m) => m.content.filter((b) => b.type === "image").length)).toEqual([1, 1]);
			session.close();
		} finally {
			await nexo.close();
		}
	});

	it("rejects use after close and allows closing twice", async () => {
		const h = setup([]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models });
		await nexo.close();
		await nexo.close();
		await expect(nexo.run({ instruction: "x" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
	});

	it("checkSetup reports a healthy setup and a missing one", () => {
		const h = setup([]);
		expect(checkSetup({ home: h.home, cwd: h.root, env: h.env, models: h.models }).ok).toBe(true);
		const empty = mkdtempSync(join(tmpdir(), "nexo-sdk-empty-"));
		roots.push(empty);
		mkdirSync(join(empty, "home"));
		expect(checkSetup({ home: join(empty, "home"), cwd: empty, env: h.env, models: h.models }).ok).toBe(false);
	});

	it("auto-approves tools with allowAll: true in createNexo and run", async () => {
		const h = setup([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo hello-allow-all" })]),
			fauxAssistantMessage("done"),
		]);
		const events: EngineEvent[] = [];
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, allowAll: true });
		try {
			const result = await nexo.run({ instruction: "run echo", budgetUsd: 0.5 }, { onEvent: (e) => events.push(e) });
			expect(result.status).toBe("succeeded");
			const approvalEvent = events.find((e) => e.type === "approval");
			expect(approvalEvent).toMatchObject({ toolName: "bash", reason: "allow-all" });
			const toolEnd = events.find((e) => e.type === "tool_end" && e.toolName === "bash");
			expect(toolEnd).toMatchObject({ isError: false });
		} finally {
			await nexo.close();
		}
	});

	it("auto-approves tools in session with allowAll: true", async () => {
		const h = setup([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo session-allow" })]),
			fauxAssistantMessage("session done"),
		]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models });
		try {
			const session = nexo.createSession({ cwd: h.root, allowAll: true });
			expect(session.allowAll).toBe(true);
			const result = await session.turn("run echo");
			expect(result.status).toBe("succeeded");
			session.close();
		} finally {
			await nexo.close();
		}
	});
});

describe("settings changes", () => {
	it("apply to runs started afterwards", async () => {
		const h = setup([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, config: { learning: { enabled: false } } });
		try {
			const one = await nexo.run({ instruction: "one" });
			nexo.setSetting("budgets.perRunUsd", 0.75);
			const two = await nexo.run({ instruction: "two" });
			// The budget each run got, from its run span (the agent only sees a budget line once the budget runs low).
			const db = openDb(join(h.home, "nexo.db"));
			try {
				const budgetOf = (id: string | null) => Number(listSpans(db, id as string).find((s) => s.kind === "run")?.attrs.budgetUsd);
				expect(budgetOf(one.trajectoryId)).toBeCloseTo(0.5, 6);
				expect(budgetOf(two.trajectoryId)).toBeCloseTo(0.75, 6);
			} finally {
				db.close();
			}
		} finally {
			await nexo.close();
		}
	});

	it("apply to sessions started afterwards, and to an open session after session.refreshConfig()", async () => {
		const h = setup([fauxAssistantMessage("one")]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, config: { learning: { enabled: false } } });
		try {
			const open = nexo.createSession({ cwd: h.root });
			nexo.setSetting("budgets.perSessionUsd", 9);
			await open.turn("Hi");
			expect(open.budgetUsd).toBe(5);
			const later = nexo.createSession({ cwd: h.root });
			expect(later.budgetUsd).toBe(9);
			later.close();
			open.refreshConfig();
			expect(open.budgetUsd).toBe(9);
			open.close();
		} finally {
			await nexo.close();
		}
	});
});

describe("web search", () => {
	const BRAVE_KEY = "brave-sdk-key-0123456789";
	const braveFetch = (calls: string[] = []) =>
		(async (input: string | URL | Request) => {
			calls.push(String(input));
			return new Response(JSON.stringify({ web: { results: [{ title: "Node 22", url: "https://nodejs.org/en/blog/node-22", description: "Node.js <b>22</b> released" }] } }), {
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

	it("gives an unattended run the web_search tool, allowed without a prompt, when a key is passed in code", async () => {
		let systemPrompt = "";
		const h = setup([
			(context) => {
				systemPrompt = context.messages.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : [])).join("\n");
				return fauxAssistantMessage([fauxToolCall("web_search", { query: "node 22" })]);
			},
			fauxAssistantMessage("found it"),
		]);
		const calls: string[] = [];
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, apiKeys: { brave: BRAVE_KEY }, fetch: braveFetch(calls) });
		const events: EngineEvent[] = [];
		try {
			const result = await nexo.run({ instruction: "When was node 22 released?", budgetUsd: 0.5 }, { onEvent: (e) => events.push(e) });
			expect(result.status).toBe("succeeded");
			const end = events.find((e) => e.type === "tool_end" && e.toolName === "web_search");
			expect(end).toMatchObject({ isError: false });
			expect(end && "output" in end ? end.output : "").toContain("1. [Node 22](https://nodejs.org/en/blog/node-22)");
			expect(calls).toHaveLength(1);
			// The prompt tells the agent when to search.
			expect(systemPrompt).toContain("use web_search for anything that may have changed");
		} finally {
			await nexo.close();
		}
	});

	it("leaves web_search out of a run without a search key", async () => {
		let systemPrompt = "";
		const h = setup([
			(context) => {
				systemPrompt = context.messages.flatMap((m) => (m.role === "system" ? [getSystemMessageText(m)] : [])).join("\n");
				return fauxAssistantMessage([fauxToolCall("web_search", { query: "x" })]);
			},
			fauxAssistantMessage("done"),
		]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, fetch: braveFetch() });
		const events: EngineEvent[] = [];
		try {
			await nexo.run({ instruction: "search", budgetUsd: 0.5 }, { onEvent: (e) => events.push(e) });
			const end = events.find((e) => e.type === "tool_end" && e.toolName === "web_search");
			expect(end).toMatchObject({ isError: true });
			expect(systemPrompt).not.toContain("web_search");
		} finally {
			await nexo.close();
		}
	});

	it("searches directly, reports key status and stores keys", async () => {
		const h = setup([]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models, fetch: braveFetch() });
		try {
			await expect(nexo.webSearch("node")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
			expect(nexo.keys().filter((k) => k.purpose === "search").map((k) => `${k.provider}:${k.state}`)).toEqual(["brave:unset", "tavily:unset"]);
			expect(nexo.setKey("brave", BRAVE_KEY)).toMatchObject({ state: "file", last4: "6789" });
			const outcome = await nexo.webSearch("node", { count: 3 });
			expect(outcome.answered).toEqual(["brave"]);
			expect(outcome.results[0]).toMatchObject({ title: "Node 22", snippet: "Node.js 22 released", providers: ["brave"] });
			expect(JSON.stringify(nexo.keys())).not.toContain(BRAVE_KEY);
			expect(nexo.removeKey("brave")).toMatchObject({ state: "unset" });
		} finally {
			await nexo.close();
		}
	});

	it("lists, sets and resets settings with the same groups as the TUI and CLI", async () => {
		const h = setup([]);
		const nexo = createNexo({ home: h.home, cwd: h.root, env: h.env, models: h.models });
		try {
			const views = nexo.settings();
			const order = SETTING_GROUPS.map((g) => g.id);
			const positions = views.map((v) => order.indexOf(v.group));
			expect(positions.every((p) => p >= 0)).toBe(true);
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
			expect(nexo.setSetting("budgets.perRunUsd", 0.75)).toMatchObject({ value: 0.75, source: "user", group: "budgets" });
			expect(nexo.getSetting("budgets.perRunUsd").value).toBe(0.75);
			expect(nexo.resetSetting("budgets.perRunUsd").source).toBe("default");
			expect(() => nexo.setSetting("budgets.nope", 1)).toThrow();
		} finally {
			await nexo.close();
		}
	});
});
