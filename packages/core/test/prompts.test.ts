import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_PROMPT, renderSystemPrompt } from "../src/engine/prompts.ts";

describe("renderSystemPrompt", () => {
	it("names the workspace as the place for created files, including skill script output", () => {
		const text = renderSystemPrompt({ systemPrompt: DEFAULT_SYSTEM_PROMPT, plannerPrompt: null, workspace: "/w/run1/workspace", skillIndex: "" });
		expect(text).toContain("Your workspace directory is /w/run1/workspace.");
		expect(text).toContain("save files you create there unless the user names another location");
		expect(text).toContain("run them by absolute path from the workspace instead of changing into their folder");
		expect(text).not.toContain("{{workspace}}");
		expect(text).toContain("Make independent tool calls in the same turn");
		expect(text).toContain("Change source, config and text files with write and edit, not with heredocs");
		expect(text).toContain("what the finished result will be before your first tool call");
	});

	it("adds the base-rate rule only when web search is available", () => {
		const base = { systemPrompt: DEFAULT_SYSTEM_PROMPT, plannerPrompt: null, workspace: "/w", skillIndex: "" };
		expect(renderSystemPrompt({ ...base, webSearch: true })).toContain("rely on primary data and base rates");
		expect(renderSystemPrompt(base)).not.toContain("base rates");
	});

	it("puts project instructions before the memories, and adds nothing without them", () => {
		const base = { systemPrompt: DEFAULT_SYSTEM_PROMPT, plannerPrompt: null, workspace: "/w", skillIndex: "" };
		const text = renderSystemPrompt({ ...base, projectInstructions: "PROJECT-RULES", memories: "MEMORIES" });
		expect(text.indexOf("PROJECT-RULES")).toBeGreaterThan(0);
		expect(text.indexOf("PROJECT-RULES")).toBeLessThan(text.indexOf("MEMORIES"));
		expect(renderSystemPrompt({ ...base, projectInstructions: "" })).toBe(renderSystemPrompt(base));
	});
});
