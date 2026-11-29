import type { SpanRow } from "@nexo/store";
import { wikiPagesTouched } from "../src/learn/areas.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getLearnJob, getRun, RunDir, type ScoreRow } from "@nexo/store";
import { LearnWorker } from "../src/index.ts";
import { type AreaRegistry, approveArea, assignRun, emptyRegistry, readRegistry, recordUnsorted, writeRegistry } from "../src/learn/areas.ts";
import { RunBudget } from "../src/cost/budget.ts";
import { Recorder } from "../src/engine/recorder.ts";
import { finishedRun, makeEnv, queueJob, script } from "./learn-helpers.ts";

const software = { id: "software", name: "Software", scope: "Code and tools I build", examples: [], aliases: ["dev"], wikis: ["nexo"], status: "active" as const, createdAt: "2026-11-11" };
const item = (label: string, n: number) => ({ runId: `r${n}`, label, reason: `task ${n}`, at: "2026-11-11T00:00:00.000Z" });

describe("area registry", () => {
	it("proposes a new area only after three unsorted tasks share a label", () => {
		let reg: AreaRegistry = { ...emptyRegistry(), areas: [software] };
		for (const n of [1, 2]) {
			const r = recordUnsorted(reg, item(n === 1 ? "Travel" : "travel", n));
			expect(r.proposed).toBeNull();
			reg = r.registry;
		}
		const third = recordUnsorted(reg, item("travel!", 3));
		expect(third.proposed?.id).toBe("travel");
		expect(third.proposed?.status).toBe("proposed");
		const fourth = recordUnsorted(third.registry, item("travel", 4));
		expect(fourth.proposed).toBeNull();
		expect(fourth.registry.areas.filter((a) => a.id.startsWith("travel"))).toHaveLength(1);
	});

	it("never proposes a label an existing area covers by alias", () => {
		let reg: AreaRegistry = { ...emptyRegistry(), areas: [software] };
		for (const n of [1, 2, 3, 4]) reg = recordUnsorted(reg, item("Dev", n)).registry;
		expect(reg.areas).toHaveLength(1);
	});

	it("activates a proposed area only through approveArea", () => {
		const reg: AreaRegistry = { ...emptyRegistry(), areas: [software, { ...software, id: "travel", name: "Travel", status: "proposed" }] };
		expect(approveArea(reg, "travel").areas.find((a) => a.id === "travel")?.status).toBe("active");
		expect(() => approveArea(reg, "software")).toThrow();
		expect(() => approveArea(reg, "missing")).toThrow();
	});
});

async function setup(reply: object) {
	const baseEnv = makeEnv();
	const wikisDir = mkdtempSync(join(tmpdir(), "nexo-areas-"));
	mkdirSync(join(wikisDir, "builds", "nexo"), { recursive: true });
	baseEnv.deps.paths = { ...baseEnv.deps.paths, homeRoot: wikisDir };
	writeRegistry(wikisDir, { ...emptyRegistry(), areas: [software] });
	script(baseEnv, ["Fixed the nexo build: the failing import in the tools package now resolves and the tests pass.", JSON.stringify(reply)]);
	const { result, learnEnv } = await finishedRun(baseEnv, { instruction: "Fix the nexo build" });
	const run = getRun(baseEnv.deps.db, result.trajectoryId as string)!;
	const deps = {
		env: learnEnv,
		recorder: new Recorder({ db: baseEnv.deps.db, runDir: new RunDir(run.dirPath, run.id, baseEnv.deps.redact), runId: run.id, now: learnEnv.now, redact: baseEnv.deps.redact }),
		parentSpanId: "span-1",
		budget: new RunBudget(1),
		charge: () => {},
		signal: new AbortController().signal,
	};
	return { wikisDir, deps, run, output: result.output as string };
}

describe("assignRun", () => {
	it("files a verified run into an approved area with its feed line and decisions", async () => {
		const { wikisDir, deps, run, output } = await setup({ areaId: "software", wiki: "nexo", feed: "Fixed the nexo build", decisions: [{ choice: "Keep markdown readers", reason: "less breakage" }] });
		const res = await assignRun(deps, { run, output, spans: [], scores: [{ round: 0, value: 0.9 } as ScoreRow] });
		expect(res).toMatchObject({ areaId: "software", feed: true, decisions: 1, verified: true });
		const feed = JSON.parse(readFileSync(join(wikisDir, "feed.jsonl"), "utf8").trim());
		expect(feed).toMatchObject({ areaId: "software", wiki: "nexo", text: "Fixed the nexo build", verified: true });
		expect(readFileSync(join(wikisDir, "decisions.jsonl"), "utf8")).toContain("Keep markdown readers");
	});

	it("queues an invented area as unsorted and files no decisions from an unscored run", async () => {
		const { wikisDir, deps, run, output } = await setup({ areaId: "travel", feed: "Planned a trip", decisions: [{ choice: "Go in May", reason: "weather" }] });
		const res = await assignRun(deps, { run, output, spans: [], scores: [] });
		expect(res).toMatchObject({ areaId: null, feed: true, decisions: 0, verified: false });
		expect(readRegistry(wikisDir).unsorted.map((u) => u.label)).toEqual(["travel"]);
		expect(readRegistry(wikisDir).areas.map((a) => a.id)).toEqual(["software"]);
		expect(existsSync(join(wikisDir, "decisions.jsonl"))).toBe(false);
	});

	it("files a run only once when a later job for the same run assigns it again", async () => {
		const { wikisDir, deps, run, output } = await setup({ areaId: "software", wiki: "nexo", feed: "Fixed the nexo build", decisions: [] });
		expect((await assignRun(deps, { run, output, spans: [], scores: [] })).feed).toBe(true);
		// The script has no reply left, so a second model call would throw.
		expect(await assignRun(deps, { run, output, spans: [], scores: [] })).toMatchObject({ areaId: null, feed: false });
		expect(readFileSync(join(wikisDir, "feed.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
	});
});

describe("learn job area filing", () => {
	it("files the run on Home even when the reflector and curator calls do not fit learning.perJobUsd", async () => {
		// One "slow" call reserves about $0.021, so the assignment call fits $0.03 but reflector plus curator do not.
		const env = makeEnv({ config: { models: { s1: { provider: "faux", id: "fast" }, s2: { provider: "faux", id: "slow" }, reflector: { provider: "faux", id: "slow" } }, learning: { perJobUsd: 0.03 } } });
		const wikisDir = mkdtempSync(join(tmpdir(), "nexo-areas-"));
		mkdirSync(join(wikisDir, "builds", "nexo"), { recursive: true });
		env.deps.paths = { ...env.deps.paths, homeRoot: wikisDir };
		writeRegistry(wikisDir, { ...emptyRegistry(), areas: [software] });
		const s = script(env, ["Fixed the nexo build: the failing import in the tools package now resolves and the tests pass.", JSON.stringify({ areaId: "software", wiki: "nexo", feed: "Fixed the nexo build", decisions: [] })]);
		const { result, learnEnv } = await finishedRun(env, { instruction: "Fix the nexo build" });
		const job = queueJob(env, result.trajectoryId as string, "run_end");
		await new LearnWorker(learnEnv).drain();
		expect(getLearnJob(env.deps.db, job.id)).toMatchObject({ status: "failed", lastError: { code: "BUDGET_EXCEEDED", retryable: false } });
		expect(s.calls()).toBe(2);
		const feed = JSON.parse(readFileSync(join(wikisDir, "feed.jsonl"), "utf8").trim());
		expect(feed).toMatchObject({ runId: result.trajectoryId, areaId: "software", wiki: "nexo", text: "Fixed the nexo build" });
	});
});

describe("wikiPagesTouched", () => {
	it("keeps only successful write and edit calls on HTML pages inside the wikis dir", () => {
		const span = (name: string, path: string, status = "ok") => ({ kind: "tool_call", name, status, attrs: { args: { path } } }) as unknown as SpanRow;
		const spans = [span("write", "/w/nexo/concepts/a.html"), span("edit", "/w/nexo/log.md"), span("write", "/other/x.html"), span("read", "/w/ai/b.html"), span("write", "/w/ai/c.html", "error")];
		expect(wikiPagesTouched(spans, "/w")).toEqual(["nexo/concepts/a.html"]);
	});
});
