import type { TranscriptLine } from "@nexo/store";
import { describe, expect, it } from "vitest";
import { capOutput, homeLabel, TOOL_OUTPUT_BYTES, toolSummary, turnsPage } from "../src/render.ts";
import { redact } from "./fakes.ts";

const at = Date.parse("2026-12-11T10:00:00Z");

function turn(turnIndex: number, text: string): TranscriptLine[] {
	return [
		{ type: "message", turnIndex, message: { role: "user", content: text, timestamp: at } },
		{ type: "message", turnIndex, message: { role: "assistant", model: "m1", content: [{ type: "text", text: `answer ${turnIndex}` }] } },
	];
}

describe("recorded turns as render items", () => {
	it("shows the message, thinking, the tool call with its result and the answer, redacted", () => {
		const lines: TranscriptLine[] = [
			{ type: "message", turnIndex: 1, message: { role: "user", content: [{ type: "text", text: "show the key" }], timestamp: at } },
			{
				type: "message",
				turnIndex: 1,
				message: { role: "assistant", model: "m1", content: [{ type: "thinking", thinking: "it is hunter2" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat key" } }] },
			},
			{ type: "message", turnIndex: 1, message: { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: "hunter2" }] } },
			{ type: "message", turnIndex: 1, message: { role: "assistant", model: "m1", content: [{ type: "text", text: "The key is hunter2" }] } },
		];
		const page = turnsPage(lines, { redact });
		expect(page.items.map((item) => item.type)).toEqual(["turn_start", "block", "tool", "block", "turn_end"]);
		expect(page.items[0]).toMatchObject({ type: "turn_start", turnIndex: 1, text: "show the key", at: "2026-12-11T10:00:00.000Z" });
		expect(page.items[2]).toMatchObject({ type: "tool", name: "bash", summary: "cat key", args: "$ cat key", state: "ok", output: "[redacted]" });
		expect(page.items[4]).toMatchObject({ type: "turn_end", status: "succeeded", model: "m1" });
		expect(JSON.stringify(page)).not.toContain("hunter2");
	});

	it("shows a tool call with no recorded result as unfinished", () => {
		const lines: TranscriptLine[] = [
			{ type: "message", turnIndex: 1, message: { role: "user", content: "go" } },
			{ type: "message", turnIndex: 1, message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } }] } },
		];
		expect(turnsPage(lines, { redact }).items.find((item) => item.type === "tool")).toMatchObject({ state: "error", summary: "a.md" });
	});

	it("pages the newest turns and the ones before a turn", () => {
		const lines = [1, 2, 3, 4, 5].flatMap((i) => turn(i, `message ${i}`));
		const newest = turnsPage(lines, { redact, limit: 3 });
		expect(newest).toMatchObject({ firstTurn: 3, earlierTurns: 2, hasEarlier: true });
		const earlier = turnsPage(lines, { redact, limit: 3, beforeTurn: 3 });
		expect(earlier).toMatchObject({ firstTurn: 1, earlierTurns: 0, hasEarlier: false });
		expect(earlier.items.filter((item) => item.type === "turn_start").map((item) => (item.type === "turn_start" ? item.text : ""))).toEqual(["message 1", "message 2"]);
	});
});

describe("render helpers", () => {
	it("caps tool output and says how much stayed on the Mac", () => {
		const long = "x".repeat(TOOL_OUTPUT_BYTES * 2);
		const cut = capOutput(long);
		expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(TOOL_OUTPUT_BYTES);
		expect(cut).toMatch(/\[output cut: \d+ more characters are on the Mac\]$/);
		expect(capOutput("short")).toBe("short");
	});

	it("writes the home directory as ~ and summarizes a tool call in one line", () => {
		expect(homeLabel("/home/me/project", "/home/me")).toBe("~/project");
		expect(homeLabel("/home/me", "/home/me/")).toBe("~");
		expect(homeLabel("/home/meow", "/home/me")).toBe("/home/meow");
		expect(toolSummary("bash", { command: "ls\n  -la" })).toBe("ls -la");
		expect(toolSummary("read", { paths: [{ path: "a.md" }, { path: "b.md" }] })).toBe("a.md, b.md");
		expect(toolSummary("spawn", { tasks: [{}, {}] })).toBe("2 tasks");
	});
});
