import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createEngine, type EngineEvent } from "../src/index.ts";
import { makeEnv } from "./helpers.ts";

describe("thinking events", () => {
	it("streams the model's thinking as thinking_delta events before its text", async () => {
		const env = makeEnv();
		const events: EngineEvent[] = [];
		env.deps.onEvent = (e) => events.push(e);
		env.faux.setResponses([fauxAssistantMessage([fauxThinking("First I check the notes."), fauxText("All done.")])]);
		const result = await createEngine(env.deps).run({ instruction: "think" });
		expect(result.status).toBe("succeeded");
		const thinking = events.flatMap((e) => (e.type === "thinking_delta" ? [e] : []));
		expect(thinking.map((e) => e.delta).join("")).toBe("First I check the notes.");
		expect(thinking.every((e) => e.depth === 0)).toBe(true);
		expect(events.findIndex((e) => e.type === "thinking_delta")).toBeLessThan(events.findIndex((e) => e.type === "text_delta"));
	});

	it("streams thinking again on the turn after a tool call", async () => {
		const env = makeEnv();
		const events: EngineEvent[] = [];
		env.deps.onEvent = (e) => events.push(e);
		env.faux.setResponses([
			fauxAssistantMessage([fauxThinking("Read the file first."), fauxToolCall("read", { path: "missing.txt" })]),
			fauxAssistantMessage([fauxThinking("It is missing."), fauxText("No file.")]),
		]);
		await createEngine(env.deps).run({ instruction: "read it" });
		const order = events.flatMap((e) => (e.type === "thinking_delta" ? ["thinking"] : e.type === "tool_start" ? ["tool"] : []));
		const firstTool = order.indexOf("tool");
		expect(firstTool).toBeGreaterThan(0);
		expect(order.slice(firstTool + 1)).toContain("thinking");
	});
});
