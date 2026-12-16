import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { RunBudget } from "../src/cost/budget.ts";
import { ContextShaper } from "../src/engine/context-shaper.ts";
import { CLEARED_TOOL_OUTPUT } from "../src/engine/context-trim.ts";
import { capNoticeLine, LoopGuard, stableJson } from "../src/engine/loop-guard.ts";
import { RunCost } from "../src/engine/run-cost.ts";
import { Steering } from "../src/engine/steering.ts";

const model = {
	id: "m",
	name: "m",
	api: "openai-completions",
	provider: "p",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
} as unknown as Model<Api>;

function reply(input: number, output: number, cacheRead = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	} as AssistantMessage;
}

const toolResult = (text: string): AgentMessage =>
	({ role: "toolResult", toolCallId: text.slice(0, 8), toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: 0 }) as AgentMessage;

describe("LoopGuard", () => {
	it("blocks the call after repeatLimit identical calls in a row, whatever the key order", () => {
		const guard = new LoopGuard({ maxToolCalls: 0, repeatLimit: 2 });
		expect(guard.check("bash", { command: "x", timeoutMs: 1 }, 0)).toBeNull();
		expect(guard.check("bash", { timeoutMs: 1, command: "x" }, 1)).toBeNull();
		const block = guard.check("bash", { command: "x", timeoutMs: 1 }, 2);
		expect(block).toMatchObject({ terminate: false, event: { kind: "repeat", count: 3, limit: 2 } });
		expect(block?.reason).toContain("LOOP_REPEAT");
		expect(guard.check("read", { command: "x", timeoutMs: 1 }, 3)).toBeNull();
	});

	it("warns once past the cap, then ends the run on a tool call from a later reply", () => {
		const guard = new LoopGuard({ maxToolCalls: 1, repeatLimit: 0 });
		expect(guard.check("bash", { command: "1" }, 0)).toBeNull();
		const warned = guard.check("bash", { command: "2" }, 1);
		expect(warned).toMatchObject({ terminate: false, event: { kind: "max_tool_calls", count: 1, limit: 1 } });
		// Another call in the same reply: blocked again, not reported again.
		const sameReply = guard.check("bash", { command: "3" }, 1);
		expect(sameReply?.terminate).toBe(false);
		expect(sameReply?.event).toBeUndefined();
		expect(guard.limitHit).toBe(false);
		const laterReply = guard.check("bash", { command: "4" }, 2);
		expect(laterReply).toMatchObject({ terminate: true });
		expect(guard.limitHit).toBe(true);
	});

	it("is off when both limits are 0", () => {
		const guard = new LoopGuard({ maxToolCalls: 0, repeatLimit: 0 });
		for (let i = 0; i < 10; i++) expect(guard.check("bash", { command: "same" }, i)).toBeNull();
	});

	it("stableJson sorts keys at every level", () => {
		expect(stableJson({ b: { y: 1, x: 2 }, a: [3, { d: 1, c: 2 }] })).toBe('{"a":[3,{"c":2,"d":1}],"b":{"x":2,"y":1}}');
	});
});

describe("RunCost", () => {
	it("charges a model call to the budget, the ledger and the totals, and reports it", () => {
		const budget = new RunBudget(1);
		const ledger = vi.fn();
		const onCharged = vi.fn();
		const cost = new RunCost({ budget, overrides: {}, ledger, onCharged });
		const priced = cost.chargeCall(model, reply(1000, 500, 100));
		expect(priced.costUsd).toBeCloseTo(0.002, 9);
		expect(budget.spentUsd).toBeCloseTo(0.002, 9);
		expect(ledger).toHaveBeenCalledWith(priced.costUsd);
		expect(onCharged).toHaveBeenCalledWith({ costUsd: priced.costUsd, costUnknown: false, tokensIn: 1100, tokensOut: 500 });
		expect(cost).toMatchObject({ tokensIn: 1100, tokensOut: 500, costUnknown: false });
		expect(cost.totalUsd).toBeCloseTo(0.002, 9);
	});

	it("keeps approver spend out of the budget, the ledger and the run's cost", () => {
		const budget = new RunBudget(1);
		const ledger = vi.fn();
		const cost = new RunCost({ budget, overrides: {}, ledger });
		cost.chargeApproval(model, reply(1000, 0));
		expect(cost.approvalUsd).toBeCloseTo(0.001, 9);
		expect(cost.totalUsd).toBe(0);
		expect(budget.spentUsd).toBe(0);
		expect(ledger).not.toHaveBeenCalled();
	});

	it("adds subagent totals without charging the ledger again, and settled spend without charging the budget", () => {
		const budget = new RunBudget(1);
		const ledger = vi.fn();
		const cost = new RunCost({ budget, overrides: {}, ledger });
		cost.addChild(0.5, false, 0.1);
		expect(ledger).not.toHaveBeenCalled();
		cost.chargeSettled(0.25, true);
		expect(ledger).toHaveBeenCalledWith(0.25);
		expect(budget.spentUsd).toBe(0);
		expect(cost).toMatchObject({ totalUsd: 0.75, approvalUsd: 0.1, costUnknown: true });
	});
});

describe("ContextShaper", () => {
	const big = (n: number) => `${n}`.padEnd(500, "x");

	it("shows the tool-call count on the latest message once the cap is near, and never with a share of 0", () => {
		expect(capNoticeLine(150, 200, true, 0.2)).toBeNull();
		expect(capNoticeLine(160, 200, true, 0.2)).toContain("Tool calls: 160 of 200 used. At 200 the run stops unless it is extended");
		expect(capNoticeLine(390, 400, false, 0.2)).toContain("At 400 the run stops, so");
		expect(capNoticeLine(199, 200, true, 0)).toBeNull();
		expect(capNoticeLine(5, 0, false, 0.2)).toBeNull();
		const calls = { used: 170, cap: 200, canExtend: true };
		const shaper = new ContextShaper({ estimateTokens: () => 0, compactAt: 0.5, target: () => model, budget: new RunBudget(1), onTrim: () => {}, toolCalls: () => calls, capNoticeShare: 0.2 });
		const shaped = shaper.shape([toolResult("a"), toolResult("b")]);
		expect(JSON.stringify(shaped[1])).toContain("[nexo] Tool calls: 170 of 200 used.");
		expect(JSON.stringify(shaped[0])).not.toContain("Tool calls");
		calls.used = 100;
		expect(JSON.stringify(shaper.shape([toolResult("a")]))).not.toContain("Tool calls");
	});

	it("clears all but the newest tool outputs near the context window and reports each new trim once", () => {
		const onTrim = vi.fn();
		const shaper = new ContextShaper({ estimateTokens: (m) => m.length * 1000, compactAt: 0.5, target: () => model, budget: new RunBudget(1), onTrim });
		const messages = [1, 2, 3, 4, 5, 6].map((n) => toolResult(big(n)));
		const shaped = shaper.shape(messages);
		const texts = shaped.map((m) => JSON.stringify((m as { content: unknown }).content));
		expect(texts.filter((t) => t.includes(CLEARED_TOOL_OUTPUT))).toHaveLength(2);
		expect(texts.slice(-4).every((t) => !t.includes(CLEARED_TOOL_OUTPUT))).toBe(true);
		expect(onTrim).toHaveBeenCalledTimes(1);
		expect(onTrim).toHaveBeenCalledWith(expect.objectContaining({ cleared: 2 }));
		shaper.shape(messages);
		expect(onTrim).toHaveBeenCalledTimes(1);
		// The agent's own history is not mutated.
		expect(JSON.stringify(messages[0])).not.toContain(CLEARED_TOOL_OUTPUT);
	});

	it("keeps earlier messages unchanged between clears and clears again only after a batch has built up", () => {
		const onTrim = vi.fn();
		// Each full tool output counts 1000 tokens and a cleared one nothing: the window is 10,000 and clearing starts above 5,000.
		const estimateTokens = (m: readonly AgentMessage[]) => m.filter((x) => !JSON.stringify(x).includes(CLEARED_TOOL_OUTPUT)).length * 1000;
		const shaper = new ContextShaper({ estimateTokens, compactAt: 0.5, target: () => ({ ...model, contextWindow: 10_000 }), budget: new RunBudget(1), onTrim });
		const messages = [1, 2, 3, 4, 5, 6].map((n) => toolResult(big(n)));
		const clearedIn = (shaped: AgentMessage[]) => shaped.filter((m) => JSON.stringify(m).includes(CLEARED_TOOL_OUTPUT)).length;
		expect(clearedIn(shaper.shape(messages))).toBe(2);
		// Two more outputs put the request over the line again (6 full), but fewer than a batch are new: nothing moves.
		for (const n of [7, 8]) messages.push(toolResult(big(n)));
		const before = shaper.shape(messages);
		expect(clearedIn(before)).toBe(2);
		expect(JSON.stringify(before.slice(0, 6))).toBe(JSON.stringify(shaper.shape(messages.slice(0, 6))));
		// Past halfway between the line and the full window the batch is not waited for.
		for (const n of [9, 10]) messages.push(toolResult(big(n)));
		expect(clearedIn(shaper.shape(messages))).toBe(6);
		expect(onTrim).toHaveBeenCalledTimes(2);
		// A batch of new outputs moves the line without the urgency.
		const calm = new ContextShaper({ estimateTokens: (m) => m.length * 1000, compactAt: 0.5, target: () => ({ ...model, contextWindow: 1_000_000 }), budget: new RunBudget(1), onTrim: () => {} });
		const long = Array.from({ length: 600 }, (_, i) => toolResult(big(i)));
		expect(clearedIn(calm.shape(long))).toBe(596);
		for (let i = 0; i < 7; i++) long.push(toolResult(big(i)));
		expect(clearedIn(calm.shape(long))).toBe(596);
		long.push(toolResult(big(0)));
		expect(clearedIn(calm.shape(long))).toBe(604);
	});

	it("adds the budget line only once the budget runs low", () => {
		const budget = new RunBudget(1);
		const shaper = new ContextShaper({ estimateTokens: () => 0, compactAt: 0.5, target: () => model, budget, onTrim: () => {} });
		const messages = [toolResult("short")];
		expect(shaper.shape(messages)).toBe(messages);
		budget.charge(0.9);
		expect(JSON.stringify(shaper.shape(messages))).toContain("Budget: $0.1000 of $1.00 remaining");
	});
});

describe("Steering", () => {
	const userStart = (text: string) => ({ type: "message_start", message: { role: "user", content: text, timestamp: 0 } }) as unknown as AgentEvent;

	it("records steered messages in the order the model takes them, skipping the instruction", () => {
		const agent = { steer: vi.fn(), clearSteeringQueue: vi.fn() };
		const onInjected = vi.fn();
		const steering = new Steering(onInjected);
		const control = steering.control(agent as unknown as Agent);
		control.steer("first");
		control.steer("second");
		expect(agent.steer).toHaveBeenCalledTimes(2);
		steering.onAgentEvent(userStart("the instruction"));
		expect(steering.injected).toEqual([]);
		steering.onAgentEvent(userStart("first"));
		expect(steering.injected).toEqual(["first"]);
		expect(onInjected).toHaveBeenCalledWith("first");
		control.clear();
		expect(agent.clearSteeringQueue).toHaveBeenCalled();
		steering.onAgentEvent(userStart("anything"));
		expect(steering.injected).toEqual(["first"]);
	});
});
