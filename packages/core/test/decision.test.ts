import { type AssistantMessage, type ClassifierApi, type ClassifierContext, type ClassifierModel, type ClassifierResult, createProvider, type MutableModels, type FauxResponseFactory, type FauxResponseStep, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { insertRun, listSpans, RunDir } from "@nexo/store";
import type { Prompter, QuestionRequest } from "@nexo/tools";
import { runRow } from "../../store/test/fixtures.ts";
import { priceUsage } from "../src/cost/pricing.ts";
import { createDecider, deciderModel, decisionSystemPrompt, parseDecisionReply } from "../src/decision/decider.ts";
import { LoopGuard } from "../src/engine/loop-guard.ts";
import { Recorder } from "../src/engine/recorder.ts";
import { createEngine, createEngineEnv, type DeepPartial, type EngineEvent, type NexoConfig } from "../src/index.ts";
import { lastToolResultText, makeEnv, type TestEnv } from "./helpers.ts";

const bash = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command })]);
const verdict = (decision: string, reason = "because") => fauxAssistantMessage(JSON.stringify({ decision, reason }));
const DECIDER: DeepPartial<NexoConfig> = { models: { s1: { provider: "faux", id: "fast" }, s2: { provider: "faux", id: "slow" }, decider: { provider: "faux", id: "free" } } };

/** Routes each provider call to the script of the model it was made on, and records what each model was sent. */
function byModel(env: TestEnv, scripts: Record<string, FauxResponseStep[]>) {
	const counters = new Map<string, number>();
	const seen: { model: string; context: TranscriptContext }[] = [];
	const factory: FauxResponseFactory = async (context, opts, state, model) => {
		seen.push({ model: model.id, context });
		const index = counters.get(model.id) ?? 0;
		counters.set(model.id, index + 1);
		const step = scripts[model.id]?.[index];
		if (!step) throw new Error(`script ${model.id} exhausted at step ${index}`);
		return typeof step === "function" ? step(context, opts, state, model) : (step as AssistantMessage);
	};
	env.faux.setResponses(Array.from({ length: 60 }, () => factory));
	return { calls: (model: string) => seen.filter((s) => s.model === model) };
}

function deciderHarness(env: TestEnv) {
	const runId = "01DECISIONRUN";
	const runDir = RunDir.create(env.deps.paths.runs, runId, env.deps.redact);
	insertRun(env.deps.db, runRow({ id: runId, dirPath: runDir.root }));
	const recorder = new Recorder({ db: env.deps.db, runDir, runId, now: () => new Date(), redact: env.deps.redact });
	const parentSpanId = recorder.start({ kind: "run", name: "run", parentSpanId: null });
	const decide = createDecider({ env: createEngineEnv(env.deps), recorder, charge: (model, msg) => priceUsage(model, msg.usage, env.deps.config.pricingOverrides) });
	return { decide, runId, parentSpanId };
}

describe("decider", () => {
	it("is off without models.decider and follows refs and full models at low effort", () => {
		const env = makeEnv();
		expect(deciderModel(env.deps.config)).toBeNull();
		expect(deciderHarness(env).decide).toBeNull();
		const models = env.deps.config.models;
		expect(deciderModel({ ...env.deps.config, models: { ...models, decider: { ref: "s2" } } })).toEqual({ provider: "faux", id: "slow", effort: "low" });
		expect(deciderModel({ ...env.deps.config, models: { ...models, decider: { provider: "faux", id: "free", effort: "high" } } })).toEqual({ provider: "faux", id: "free", effort: "high" });
	});

	it("reads only a listed choice with a reason", () => {
		const choices = ["extend", "stop"] as const;
		expect(parseDecisionReply('{"decision":"extend","reason":"progress"}', choices)).toEqual({ choice: "extend", reason: "progress" });
		expect(parseDecisionReply('```json\n{"decision":"stop","reason":"loops"}\n```', choices)).toEqual({ choice: "stop", reason: "loops" });
		for (const bad of ["", "extend", '{"decision":"maybe","reason":"x"}', '{"decision":"extend"}']) expect(parseDecisionReply(bad, choices), bad).toBeNull();
		expect(decisionSystemPrompt("RULES", choices)).toContain('{"decision":"extend"|"stop","reason"');
	});

	it("returns the model's choice and records a decision span with its call", async () => {
		const env = makeEnv({ config: DECIDER });
		const { decide, runId, parentSpanId } = deciderHarness(env);
		let sent = "";
		env.faux.setResponses([
			async (context) => {
				const user = context.messages.find((m) => m.role === "user");
				sent = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content);
				return verdict("extend", "steady progress");
			},
		]);
		const decision = await decide!({ name: "tool_cap", rules: "RULES", evidence: "a <b> c", choices: ["extend", "stop"], fallback: "stop", parentSpanId });
		expect(decision).toEqual({ choice: "extend", reason: "steady progress" });
		expect(sent).toContain("a &lt;b&gt; c");
		const spans = listSpans(env.deps.db, runId);
		expect(spans.find((s) => s.kind === "decision")).toMatchObject({ name: "tool_cap", status: "ok", attrs: { decision: "extend", reason: "steady progress", rule: "stop" } });
		expect(spans.find((s) => s.kind === "decision_call")).toMatchObject({ model: "free", tier: "decider" });
	});

	it("falls back to the fixed rule on an unreadable reply or a provider error, and never throws", async () => {
		const env = makeEnv({ config: DECIDER });
		const { decide, runId, parentSpanId } = deciderHarness(env);
		env.faux.setResponses([fauxAssistantMessage("I think so"), fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 Bad Request" })]);
		const request = { name: "escalate", rules: "RULES", evidence: "e", choices: ["escalate", "continue"] as const, fallback: "escalate" as const, parentSpanId };
		expect(await decide!(request)).toMatchObject({ choice: "escalate", fallback: "unreadable reply" });
		expect(await decide!(request)).toMatchObject({ choice: "escalate", fallback: "PROVIDER_UNAVAILABLE" });
		expect(listSpans(env.deps.db, runId).filter((s) => s.kind === "decision").map((s) => s.status)).toEqual(["error", "error"]);
	});
});

describe("loop guard extensions and cleanup", () => {
	it("extends the cap up to maxExtensions, then stops", () => {
		const guard = new LoopGuard({ maxToolCalls: 2, repeatLimit: 0, extendBy: 2, maxExtensions: 1, cleanupCalls: 0 });
		expect(guard.check("bash", { c: 1 }, 1)).toBeNull();
		expect(guard.atCap).toBe(false);
		expect(guard.check("bash", { c: 2 }, 2)).toBeNull();
		expect([guard.atCap, guard.canExtend]).toEqual([true, true]);
		expect(guard.extend()).toBe(4);
		expect(guard.check("bash", { c: 3 }, 3)).toBeNull();
		expect(guard.check("bash", { c: 4 }, 4)).toBeNull();
		expect([guard.atCap, guard.canExtend]).toEqual([true, false]);
		expect(guard.extend()).toBe(4);
		expect(guard.check("bash", { c: 5 }, 5)?.reason).toContain("this run made 4 tool calls");
	});

	it("gives a stopped run its cleanup calls, then one reply to report, then ends it", () => {
		const guard = new LoopGuard({ maxToolCalls: 1, repeatLimit: 0, cleanupCalls: 2 });
		expect(guard.check("bash", { c: 1 }, 1)).toBeNull();
		// The reply that hit the cap: both of its calls get the stop notice, reported once.
		const notice = guard.check("bash", { c: 2 }, 2);
		expect(notice).toMatchObject({ terminate: false, event: { kind: "max_tool_calls", limit: 1 } });
		expect(notice?.reason).toContain("up to 2 more tool calls, only to clean up");
		expect(guard.check("bash", { c: 3 }, 2)).toMatchObject({ terminate: false });
		expect(guard.check("bash", { c: 3 }, 2)?.event).toBeUndefined();
		// Two cleanup calls run.
		expect(guard.check("bash", { c: "rm a" }, 3)).toBeNull();
		expect(guard.check("bash", { c: "rm b" }, 4)).toBeNull();
		// The allowance is used: asked to report, and a tool call from a later reply ends the run.
		expect(guard.check("bash", { c: "rm c" }, 5)).toMatchObject({ terminate: false, reason: expect.stringContaining("cleanup allowance is used up") });
		expect(guard.limitHit).toBe(false);
		expect(guard.check("bash", { c: "rm d" }, 6)).toMatchObject({ terminate: true });
		expect(guard.limitHit).toBe(true);
	});
});

describe("tool-call cap decision", () => {
	const capped = (extra: DeepPartial<NexoConfig> = {}): DeepPartial<NexoConfig> => ({
		...extra,
		tools: { policy: { bash: "allow" } },
		loop: { repeatLimit: 0, maxToolCalls: 2, extendBy: 2, maxExtensions: 1, cleanupCalls: 1 },
	});

	it("lets a stopped run clean up before it reports", async () => {
		const env = makeEnv({ config: capped() });
		let afterNotice = "";
		let afterCleanup = "";
		env.faux.setResponses([
			bash("echo 1"),
			bash("echo 2"),
			bash("echo 3"),
			async (ctx) => {
				afterNotice = lastToolResultText(ctx);
				return bash("echo cleanup");
			},
			async (ctx) => {
				afterCleanup = lastToolResultText(ctx);
				return fauxAssistantMessage("cleaned up; 3 remains");
			},
		]);
		const result = await createEngine(env.deps).run({ instruction: "Many" });
		expect(result).toMatchObject({ status: "succeeded", output: "cleaned up; 3 remains" });
		expect(afterNotice).toContain("LOOP_LIMIT");
		expect(afterNotice).toContain("only to clean up");
		expect(afterCleanup).toContain("cleanup");
		expect(afterCleanup).not.toContain("LOOP_LIMIT");
	});

	it("extends the run when the decision model sees progress, and shows it the recent steps", async () => {
		const env = makeEnv({ config: capped(DECIDER) });
		const events: EngineEvent[] = [];
		env.deps.onEvent = (e) => events.push(e);
		const routed = byModel(env, {
			fast: [bash("echo 1"), bash("echo 2"), bash("echo 3"), bash("echo 4"), fauxAssistantMessage("all four ran")],
			free: [verdict("extend", "distinct steps")],
		});
		const result = await createEngine(env.deps).run({ instruction: "Run four commands" });
		expect(result).toMatchObject({ status: "succeeded", output: "all four ran" });
		expect(events.filter((e) => e.type === "loop_extended")).toEqual([expect.objectContaining({ by: "decider", calls: 2, limit: 4, reason: "distinct steps" })]);
		expect(events.some((e) => e.type === "loop_guard")).toBe(false);
		const asked = JSON.stringify(routed.calls("free")[0]?.context.messages);
		expect(asked).toContain("Run four commands");
		expect(asked).toContain("echo 2");
		expect(listSpans(env.deps.db, result.trajectoryId as string).find((s) => s.kind === "decision")).toMatchObject({ name: "tool_cap", attrs: { decision: "extend" } });
		// Decisions are audited like approvals: outside the run's cost.
		expect(result.approvalCostUsd).toBeGreaterThanOrEqual(0);
	});

	it("stops the run when the decision model says so or gives no usable answer", async () => {
		for (const reply of [verdict("stop", "repeats"), fauxAssistantMessage("hmm")]) {
			const env = makeEnv({ config: capped(DECIDER) });
			let seen = "";
			byModel(env, {
				fast: [
					bash("echo 1"),
					bash("echo 2"),
					bash("echo 3"),
					async (ctx) => {
						seen = lastToolResultText(ctx);
						return fauxAssistantMessage("stopped at two");
					},
				],
				free: [reply],
			});
			const result = await createEngine(env.deps).run({ instruction: "Many" });
			expect(result).toMatchObject({ status: "succeeded", output: "stopped at two" });
			expect(seen).toContain("LOOP_LIMIT");
		}
	});

	it("asks the user in an interactive session and extends when they choose to continue", async () => {
		const asked: QuestionRequest[] = [];
		const prompter = (pick: string): Prompter => ({
			interactive: true,
			approve: async () => "once",
			ask: async (request) => {
				asked.push(request);
				return { answers: [{ question: request.questions[0]?.question ?? "", selected: [pick] }] };
			},
		});
		const go = makeEnv({ config: capped(), prompter: prompter("Continue") });
		const events: EngineEvent[] = [];
		go.deps.onEvent = (e) => events.push(e);
		go.faux.setResponses([bash("echo 1"), bash("echo 2"), bash("echo 3"), fauxAssistantMessage("three ran")]);
		expect(await createEngine(go.deps).run({ instruction: "Many" })).toMatchObject({ status: "succeeded", output: "three ran" });
		expect(asked[0]?.questions[0]?.question).toContain("has made 2 tool calls");
		expect(events.filter((e) => e.type === "loop_extended")).toEqual([expect.objectContaining({ by: "user", limit: 4 })]);

		const halt = makeEnv({ config: capped(), prompter: prompter("Stop and report") });
		let seen = "";
		halt.faux.setResponses([
			bash("echo 1"),
			bash("echo 2"),
			bash("echo 3"),
			async (ctx) => {
				seen = lastToolResultText(ctx);
				return fauxAssistantMessage("stopped");
			},
		]);
		expect(await createEngine(halt.deps).run({ instruction: "Many" })).toMatchObject({ status: "succeeded", output: "stopped" });
		expect(seen).toContain("LOOP_LIMIT");
	});
});

describe("tool-failure escalation with a decider", () => {
	const failing: DeepPartial<NexoConfig> = { ...DECIDER, tools: { policy: { bash: "allow" } } };
	const fail = (n: number) => bash(`exit ${n}`);

	it("stays on S1 when the decision model says a stronger model would hit the same wall", async () => {
		const env = makeEnv({ config: failing });
		const routed = byModel(env, {
			fast: [fail(3), fail(4), fauxAssistantMessage("credentials expired; cannot continue")],
			free: [verdict("continue", "expired credentials")],
		});
		const result = await createEngine(env.deps).run({ instruction: "Check the logs" });
		expect(result).toMatchObject({ status: "succeeded", escalations: 0, model: { id: "fast" } });
		const spans = listSpans(env.deps.db, result.trajectoryId as string);
		expect(spans.find((s) => s.kind === "escalation")?.attrs).toMatchObject({ trigger: "tool_failures", applied: false, blockedBy: "decider", blockedReason: "expired credentials" });
		expect(JSON.stringify(routed.calls("free")[0]?.context.messages)).toContain("exit 4");
	});

	it("moves to S2 when the decision model agrees, and when it gives no usable answer", async () => {
		for (const reply of [verdict("escalate", "repeated flawed approach"), fauxAssistantMessage("not sure")]) {
			const env = makeEnv({ config: failing });
			byModel(env, { fast: [fail(3), fail(4)], slow: [fauxAssistantMessage("fixed on the stronger model")], free: [reply] });
			const result = await createEngine(env.deps).run({ instruction: "Check the logs" });
			expect(result).toMatchObject({ status: "succeeded", escalations: 1, model: { id: "slow" }, output: "fixed on the stronger model" });
		}
	});
});

describe("decider on a classifier model", () => {
	const CLASSIFIER: DeepPartial<NexoConfig> = { models: { s1: { provider: "faux", id: "fast" }, s2: { provider: "faux", id: "slow" }, decider: { provider: "sysone", id: "decision-1" } } };

	/** Adds a provider whose one classifier model answers with `answer`, and records what it was asked. */
	function withClassifier(env: TestEnv, answer: (context: ClassifierContext) => Partial<ClassifierResult>) {
		const asked: ClassifierContext[] = [];
		const model = { type: "classifier", id: "decision-1", name: "Decision 1", api: "typesafe-system-one", provider: "sysone", baseUrl: "http://localhost", input: ["text"], cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000 } as unknown as ClassifierModel<ClassifierApi>;
		(env.deps.models as MutableModels).setProvider(
			createProvider({
				id: "sysone",
				auth: { apiKey: { name: "test key", resolve: async () => ({ auth: { apiKey: "k" } }) as never } },
				models: [model as never],
				classifiers: {
					"typesafe-system-one": {
						classify: async (m, context) => {
							asked.push(context);
							return { api: m.api, provider: m.provider, model: m.id, answers: {}, stopReason: "stop", timestamp: 0, ...answer(context) };
						},
					},
				},
			}),
		);
		return asked;
	}
	const choice = (picked: string, confidence: number, other: string) => ({
		answers: { decision: { type: "choice" as const, choice: picked, probabilities: { [picked]: confidence, [other]: 1 - confidence }, confidence } },
	});

	it("sends the evidence as state and the choices as criteria, and takes a confident answer", async () => {
		const env = makeEnv({ config: CLASSIFIER });
		const asked = withClassifier(env, () => choice("extend", 0.93, "stop"));
		const { decide, runId, parentSpanId } = deciderHarness(env);
		const decision = await decide!({
			name: "tool_cap",
			rules: "RULES",
			question: { instructions: "Decide.", criteria: { extend: "progress", stop: "loops" } },
			evidence: "recent steps",
			choices: ["extend", "stop"],
			fallback: "stop",
			parentSpanId,
		});
		expect(decision).toEqual({ choice: "extend", reason: "the classifier chose extend (confidence 0.93)" });
		expect(asked[0]).toEqual({ state: { evidence: "recent steps" }, questions: { decision: { type: "choice", instructions: "Decide.", criteria: { extend: "progress", stop: "loops" } } } });
		const spans = listSpans(env.deps.db, runId);
		expect(spans.find((s) => s.kind === "decision")).toMatchObject({ status: "ok", attrs: { decision: "extend" } });
		expect(spans.find((s) => s.kind === "decision_call")).toMatchObject({ model: "decision-1", provider: "sysone", tier: "decider", attrs: { confidence: 0.93 } });
	});

	it("applies the fixed rule when the classifier is unsure, errors or answers outside the choices", async () => {
		const request = { name: "escalate", rules: "RULES", evidence: "e", choices: ["escalate", "continue"] as const, fallback: "escalate" as const };
		const cases: [(context: ClassifierContext) => Partial<ClassifierResult>, string][] = [
			[() => choice("continue", 0.55, "escalate"), "low confidence"],
			[() => ({ stopReason: "error", errorMessage: "System One API error (401): Invalid credential" }), "PROVIDER_AUTH"],
			[() => choice("maybe", 0.99, "escalate"), "unreadable reply"],
			[() => ({ answers: {} }), "unreadable reply"],
		];
		for (const [answer, cause] of cases) {
			const env = makeEnv({ config: CLASSIFIER });
			withClassifier(env, answer);
			const { decide, parentSpanId } = deciderHarness(env);
			expect(await decide!({ ...request, parentSpanId }), cause).toMatchObject({ choice: "escalate", fallback: cause });
		}
	});

	it("vetoes a tool-failure escalation in a run", async () => {
		const env = makeEnv({ config: { ...CLASSIFIER, tools: { policy: { bash: "allow" } } } });
		const asked = withClassifier(env, () => choice("continue", 0.9, "escalate"));
		env.faux.setResponses([bash("exit 3"), bash("exit 4"), fauxAssistantMessage("credentials expired")]);
		const result = await createEngine(env.deps).run({ instruction: "Check the logs" });
		expect(result).toMatchObject({ status: "succeeded", escalations: 0, model: { id: "fast" } });
		expect(asked[0]?.questions.decision).toMatchObject({ type: "choice", criteria: { escalate: expect.any(String), continue: expect.any(String) } });
		expect(JSON.stringify(asked[0]?.state)).toContain("exit 4");
	});
});
