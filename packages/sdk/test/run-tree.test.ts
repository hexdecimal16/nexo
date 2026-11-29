import type { EngineEvent } from "@nexo/core";
import { describe, expect, it } from "vitest";
import { trackRunTree } from "../src/run-tree.ts";

const start = (runId: string, parentRunId: string | null, taskId?: string): EngineEvent => ({
	type: "run_start",
	runId,
	parentRunId,
	instruction: `do ${runId}`,
	depth: parentRunId ? 1 : 0,
	model: "faux/fast",
	effort: "low",
	...(taskId ? { taskId } : {}),
});

describe("trackRunTree", () => {
	it("nests subagents under their parent and tracks tools, cost and errors", () => {
		const tree = trackRunTree();
		for (const e of [
			start("root", null),
			start("kid", "root", "research"),
			{ type: "tool_start", runId: "kid", depth: 1, toolName: "web_fetch", toolCallId: "t1", args: {} } as EngineEvent,
			{ type: "llm_end", runId: "kid", depth: 1, costUsd: 0.01, costUnknown: false, tokensIn: 1, tokensOut: 1 } as EngineEvent,
		])
			tree.onEvent(e);
		const kid = tree.get("kid");
		expect(kid).toMatchObject({ taskId: "research", status: "running", toolCalls: 1, currentTool: "web_fetch" });
		tree.onEvent({ type: "run_end", runId: "kid", depth: 1, status: "failed", costUsd: 0.02, error: { code: "PROVIDER_UNAVAILABLE", message: "stalled" } });
		tree.onEvent({ type: "run_end", runId: "root", depth: 0, status: "succeeded", costUsd: 0.05 });
		expect(tree.roots()).toHaveLength(1);
		expect(tree.roots()[0]?.children).toEqual([kid]);
		expect(kid).toMatchObject({ status: "failed", currentTool: null, costUsd: 0.02, error: { code: "PROVIDER_UNAVAILABLE" } });
	});

	it("keeps the current thinking step until the model answers or calls a tool", () => {
		const changes: string[] = [];
		const tree = trackRunTree((n) => changes.push(n.runId));
		tree.onEvent(start("root", null));
		tree.onEvent({ type: "thinking_delta", runId: "root", depth: 0, delta: "check the " });
		tree.onEvent({ type: "thinking_delta", runId: "root", depth: 0, delta: "logs" });
		expect(tree.get("root")?.thinking).toBe("check the logs");
		tree.onEvent({ type: "tool_start", runId: "root", depth: 0, toolName: "bash", toolCallId: "t1", args: {} });
		expect(tree.get("root")?.thinking).toBeNull();
		tree.onEvent({ type: "thinking_delta", runId: "root", depth: 0, delta: "found it" });
		tree.onEvent({ type: "text_delta", runId: "root", depth: 0, delta: "Done" });
		expect(tree.get("root")?.thinking).toBeNull();
		const count = changes.length;
		tree.onEvent({ type: "text_delta", runId: "root", depth: 0, delta: " now" });
		expect(changes.length).toBe(count);
	});
});
