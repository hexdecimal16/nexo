import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { SubagentLine, ThinkingBlock, Ticker, ViewMode } from "../src/components.ts";
import { KEY, until } from "./fake-terminal.ts";
import { startHarness, submit } from "./helpers.ts";

const plain = (lines: string[]): string => lines.map((l) => stripTerminalSequences(l)).join("\n");

describe("thinking", () => {
	it("shows the latest thinking lines while it streams, one line once done, and all of them in the verbose view", () => {
		const view = new ViewMode();
		const block = new ThinkingBlock(new Ticker(), view);
		block.setText(Array.from({ length: 8 }, (_, i) => `step ${i + 1}`).join("\n\n"));
		const streaming = plain(block.render(80));
		expect(streaming).toMatch(/thinking… \d/);
		expect(streaming).toContain("4 earlier lines (ctrl+o to expand)");
		expect(streaming).toContain("step 8");
		expect(streaming).not.toContain("step 4");
		block.finish();
		const collapsed = block.render(80);
		expect(collapsed).toHaveLength(2);
		expect(plain(collapsed)).toMatch(/✻ thought for \d+ms · 8 lines$/);
		view.verbose = true;
		const expanded = plain(block.render(80));
		expect(expanded).toContain("step 1");
		expect(expanded).toContain("step 8");
		expect(expanded).not.toContain("earlier line");
	});

	it("replays a resumed block as one line without a duration", () => {
		const block = ThinkingBlock.replayed("one\ntwo", new Ticker(), new ViewMode());
		expect(plain(block.render(80))).toBe("\n✻ thought · 2 lines");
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

	it("collapses the model's thinking above its answer in the chat, and shows it redacted in the transcript", async () => {
		const h = await startHarness();
		const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
		h.faux.setResponses([fauxAssistantMessage([fauxThinking(`Planning the reply around ${secret}.`), fauxText("Here is the answer.")])]);
		submit(h.terminal, "think first");
		await until(() => expect(h.terminal.output()).toContain("Here is the answer."));
		await until(() => !h.session().running);
		const out = h.terminal.output();
		expect(out).toMatch(/✻ thought for \d\S* · 1 line/);
		expect(out.search(/✻ thought for/)).toBeLessThan(out.lastIndexOf("Here is the answer."));
		h.terminal.send(KEY.ctrlO);
		await until(() => {
			const raw = h.terminal.raw();
			expect(stripTerminalSequences(raw.slice(raw.lastIndexOf("\x1b[?1049h")))).toContain("Planning the reply around");
		});
		expect(h.terminal.output()).not.toContain(secret);
		h.terminal.send(KEY.escape);
		await until(() => expect(h.terminal.raw()).toContain("\x1b[?1049l"));
		h.terminal.send(KEY.ctrlD);
		expect(await h.done).toBe(0);
	});
});
