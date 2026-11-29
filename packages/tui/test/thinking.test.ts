import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { SubagentLine, ThinkingBlock, Ticker, ViewMode } from "../src/components.ts";
import { KEY, until } from "./fake-terminal.ts";
import { startHarness, submit } from "./helpers.ts";

const plain = (lines: string[]): string => lines.map((l) => stripTerminalSequences(l)).join("\n");

describe("thinking", () => {
	it("shows the latest thinking lines, and all of them in the verbose view", () => {
		const view = new ViewMode();
		const block = new ThinkingBlock(new Ticker(), view);
		block.setText(Array.from({ length: 8 }, (_, i) => `step ${i + 1}`).join("\n"));
		expect(plain(block.render(80))).toMatch(/thinking… \d/);
		block.finish();
		const collapsed = plain(block.render(80));
		expect(collapsed).toMatch(/✻ thought for \d/);
		expect(collapsed).toContain("4 earlier lines (ctrl+o to expand)");
		expect(collapsed).toContain("step 8");
		expect(collapsed).not.toContain("step 4");
		view.verbose = true;
		const expanded = plain(block.render(80));
		expect(expanded).toContain("step 1");
		expect(expanded).not.toContain("earlier line");
	});

	it("renders **step titles** bold without the asterisks", () => {
		const block = new ThinkingBlock(new Ticker(), new ViewMode());
		block.setText("**Reading the logs**\nThe error comes from the parser.");
		const lines = block.render(80);
		expect(plain(lines)).toContain("Reading the logs");
		expect(plain(lines)).not.toContain("**");
		expect(lines.join("\n")).toContain("\x1b[1mReading the logs");
	});

	it("shows a subagent's latest thinking line until its next tool call", () => {
		const line = new SubagentLine("research", 1, new Ticker(), "kid");
		line.thought("checking the release notes");
		expect(plain(line.render(80))).toContain("✻ checking the release notes");
		line.toolStarted("web_fetch(https://example.com)");
		expect(plain(line.render(80))).not.toContain("checking the release notes");
	});

	it("streams the model's thinking above its answer in the chat, redacted", async () => {
		const h = await startHarness();
		const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
		h.faux.setResponses([fauxAssistantMessage([fauxThinking(`Planning the reply around ${secret}.`), fauxText("Here is the answer.")])]);
		submit(h.terminal, "think first");
		await until(() => expect(h.terminal.output()).toContain("Here is the answer."));
		await until(() => !h.session().running);
		const out = h.terminal.output();
		expect(out).toContain("Planning the reply around");
		expect(out).toMatch(/thought for \d/);
		expect(out).not.toContain(secret);
		expect(out.indexOf("Planning the reply around")).toBeLessThan(out.indexOf("Here is the answer."));
		h.terminal.send(KEY.ctrlD);
		expect(await h.done).toBe(0);
	});
});
