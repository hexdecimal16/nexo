import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { listSpans } from "@nexo/store";
import { createEngine, RunBudget } from "../src/index.ts";
import { isQuotaNotice } from "../src/engine/errors.ts";
import { RunCost } from "../src/engine/run-cost.ts";
import { makeEnv } from "./helpers.ts";

const stall = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "kiro-cli failed: no output for 120s" });
const auth = () =>
	fauxAssistantMessage("", { stopReason: "error", errorMessage: "kiro-cli failed: Authentication required. Could not load your login: dispatch failure. Try again." });
const llmCalls = (env: ReturnType<typeof makeEnv>, runId: string) => listSpans(env.deps.db, runId).filter((s) => s.kind === "llm_call").length;

describe("retry streak limits", () => {
	it("gives up on a streak of idle stalls after three retries", async () => {
		const env = makeEnv();
		env.faux.setResponses([stall(), stall(), stall(), stall(), fauxAssistantMessage("never reached")]);
		const result = await createEngine(env.deps).run({ instruction: "stall forever" });
		expect(result.status).toBe("failed");
		expect(result.error?.message).toContain("no output for 120s");
		expect(llmCalls(env, result.trajectoryId as string)).toBe(4);
	});

	it("recovers when a stall clears within the allowance", async () => {
		const env = makeEnv();
		env.faux.setResponses([stall(), stall(), fauxAssistantMessage("Recovered.")]);
		expect(await createEngine(env.deps).run({ instruction: "stall twice" })).toMatchObject({ status: "succeeded", output: "Recovered." });
	});

	it("retries a login failure three times, then fails with PROVIDER_AUTH", async () => {
		const env = makeEnv();
		env.faux.setResponses([auth(), auth(), auth(), auth(), fauxAssistantMessage("never reached")]);
		const result = await createEngine(env.deps).run({ instruction: "logged out" });
		expect(result).toMatchObject({ status: "failed", error: { code: "PROVIDER_AUTH" } });
		expect(llmCalls(env, result.trajectoryId as string)).toBe(4);
	});

	it("counts the time failing calls took against the retry window, not only the backoff", async () => {
		const env = makeEnv({ config: { providers: { faux: { retryWindowMs: 20 * 60_000 } } } });
		// Each model call takes 15 minutes of wall time before it fails; the backoff itself is zero.
		let clock = Date.parse("2026-12-01T00:00:00Z");
		env.deps.now = () => new Date(clock);
		const slow = () => () => {
			clock += 15 * 60_000;
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
		};
		env.faux.setResponses([slow(), slow(), slow(), slow(), fauxAssistantMessage("never reached")]);
		const result = await createEngine(env.deps).run({ instruction: "slow failures" });
		expect(result.status).toBe("failed");
		// First failure starts the streak; one retry fits (15 min), a second would pass the 20-minute window.
		expect(llmCalls(env, result.trajectoryId as string)).toBe(3);
	});
});

describe("plan credits", () => {
	it("sums the credits model calls and subagents report, and passes each call's credits to onCharged", () => {
		const charged: (number | undefined)[] = [];
		const cost = new RunCost({ budget: new RunBudget(1), overrides: {}, ledger: () => undefined, onCharged: (call) => charged.push(call.credits) });
		const model = { provider: "kiro-p", id: "m", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never;
		const billed = (credits?: number) => {
			const message = fauxAssistantMessage("x");
			message.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
			if (credits !== undefined) (message.usage as { credits?: number }).credits = credits;
			return message;
		};
		cost.chargeCall(model, billed(0.4));
		cost.chargeCall(model, billed());
		cost.addChild(0, false, 0, 0.1);
		expect(cost.credits).toBeCloseTo(0.5);
		expect(charged).toEqual([0.4, undefined]);
	});
});

describe("provider quota notices", () => {
	it("recognises a CLI's quota notice and nothing that merely mentions quota", () => {
		expect(isQuotaNotice("\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 52h37m31s.\n")).toBe(true);
		expect(isQuotaNotice("Usage limit reached for your plan. Resets in 3h.")).toBe(true);
		expect(isQuotaNotice("")).toBe(false);
		expect(isQuotaNotice("The API quota reached 80% yesterday; I raised the alert threshold as you asked.")).toBe(false);
		expect(isQuotaNotice(`Quota reached, upgrade your plan. ${"x".repeat(500)}`)).toBe(false);
	});

	it("fails the run without retrying when the provider reports its quota is used up", async () => {
		const env = makeEnv();
		const quota = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "agy failed: ⚠ Individual quota reached. Please upgrade your subscription. Resets in 52h." });
		env.faux.setResponses([quota(), fauxAssistantMessage("never reached")]);
		const result = await createEngine(env.deps).run({ instruction: "out of quota" });
		expect(result).toMatchObject({ status: "failed", error: { code: "PROVIDER_RATE_LIMIT" } });
		expect(result.error?.hint).toContain("quota");
		expect(llmCalls(env, result.trajectoryId as string)).toBe(1);
	});
});
