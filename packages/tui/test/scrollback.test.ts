import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { type Component, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { ChatScreen, holdScrolledOff } from "../src/chat-screen.ts";
import { ChatLog, holdOpenTable, SafeMarkdown, StreamingMarkdown } from "../src/components.ts";
import { markdownTheme } from "../src/theme.ts";
import { FakeTerminal, KEY, until } from "./fake-terminal.ts";
import { startHarness, submit } from "./helpers.ts";

/** pi-tui clears the screen and the scrollback with this before it prints the whole session again. */
const CLEAR_SCROLLBACK = "\x1b[3J";
const clears = (terminal: FakeTerminal): number => terminal.raw().split(CLEAR_SCROLLBACK).length - 1;

/** An answer whose table is taller than a 20-row screen and whose last row widens its first column. */
const TABLE_ANSWER = [
	"Here is the list:",
	"",
	"| name | value |",
	"|---|---|",
	...Array.from({ length: 30 }, (_, i) => `| item ${i + 1} | ${i + 1} |`),
	"| a much longer final name than all the others | 31 |",
	"",
	"That is all.",
].join("\n");

/** Streams `text` into `component` 8 characters a frame on a 80×20 screen and returns the terminal. */
function stream(screen: TuiMainScreen, terminal: FakeTerminal, component: Component & { setText(text: string): void }, text: string): FakeTerminal {
	screen.start();
	for (let end = 8; end < text.length + 8; end += 8) {
		component.setText(text.slice(0, end));
		screen.renderNow();
	}
	screen.stop();
	return terminal;
}

describe("holdOpenTable", () => {
	it("holds back a table the text ends with, and lets it through once a blank line or a block follows", () => {
		const open = "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 |";
		expect(holdOpenTable(open)).toEqual({ text: "Intro.\n\n", rows: 2 });
		expect(holdOpenTable(`${open} 4 |\n\n`).rows).toBeNull();
		expect(holdOpenTable(`${open} 4 |\n\nAfter.`).rows).toBeNull();
		expect(holdOpenTable("No table | here")).toEqual({ text: "No table | here", rows: null });
		expect(holdOpenTable("```\n| a | b |\n|---|---|\n```").rows).toBeNull();
	});

	it("shows a held table as one line counting its rows, and draws it when the answer ends", () => {
		const text = new StreamingMarkdown(markdownTheme);
		text.setText("| a | b |\n|---|---|\n| 1 | 2 |\n");
		const held = stripTerminalSequences(text.render(80).join("\n"));
		expect(held).toContain("writing a table · 1 row so far…");
		expect(held).not.toContain("│");
		text.finish();
		const drawn = stripTerminalSequences(text.render(80).join("\n"));
		expect(drawn).toContain("│ 1");
		expect(drawn).not.toContain("writing a table");
	});
});

describe("holdScrolledOff", () => {
	const shown = ["a", "b", "live 1", "live 2", "live 3", "editor"];

	it("keeps scrolled-off lines of the live part as shown and takes the rest from the new frame", () => {
		const next = ["a", "b", "LIVE 1", "LIVE 2", "live 3+", "more", "editor"];
		expect(holdScrolledOff(shown, next, 4, 2)).toEqual(["a", "b", "live 1", "live 2", "live 3+", "more", "editor"]);
	});

	it("leaves a frame alone when nothing above the screen changed, nothing is live, or the change is before the live part", () => {
		const below = ["a", "b", "live 1", "live 2", "LIVE 3", "editor"];
		expect(holdScrolledOff(shown, below, 4, 2)).toBe(below);
		const changed = ["A", "b", "LIVE 1", "live 2", "live 3", "editor"];
		expect(holdScrolledOff(shown, changed, 4, null)).toBe(changed);
		expect(holdScrolledOff(shown, changed, 4, 2)).toBe(changed);
	});
});

describe("the chat screen", () => {
	it("draws a streamed table taller than the screen without clearing the scrollback", () => {
		// The control: the same answer as plain markdown makes pi-tui clear the scrollback when the last row widens a column.
		const plainTerminal = new FakeTerminal(80, 20);
		const plainScreen = new TuiMainScreen(plainTerminal);
		const plainText = new SafeMarkdown("", 0, 1, markdownTheme);
		plainScreen.addChild(plainText);
		expect(clears(stream(plainScreen, plainTerminal, plainText, TABLE_ANSWER))).toBeGreaterThan(0);

		const terminal = new FakeTerminal(80, 20);
		const screen = new ChatScreen(terminal);
		const chat = new ChatLog();
		const text = new StreamingMarkdown(markdownTheme);
		chat.addChild(text);
		chat.setLive(text, true);
		screen.liveStart = () => chat.liveStart;
		screen.addChild(chat);
		stream(screen, terminal, text, TABLE_ANSWER);
		expect(clears(terminal)).toBe(0);
		const out = terminal.output();
		expect(out).toContain("writing a table · 29 rows so far…");
		expect(out).toContain("a much longer final name than all the others");
		expect(out).toContain("That is all.");
	});

	it("keeps scrolled-off lines of a live block that rewraps, instead of clearing the scrollback", () => {
		const terminal = new FakeTerminal(40, 10);
		const screen = new ChatScreen(terminal);
		const chat = new ChatLog();
		const text = new SafeMarkdown("", 0, 0, markdownTheme);
		chat.addChild(text);
		chat.setLive(text, true);
		screen.liveStart = () => chat.liveStart;
		screen.addChild(chat);
		screen.start();
		// An unclosed `**` shows literally; once closed, the paragraph's first line changes after it has scrolled off.
		const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
		text.setText(`**start ${words}`);
		screen.renderNow();
		text.setText(`**start** ${words}`);
		screen.renderNow();
		screen.stop();
		expect(clears(terminal)).toBe(0);
		expect(screen.heldFrames).toBe(1);
	});
});

describe("a turn in a short terminal", () => {
	it("streams a long table answer without clearing the scrollback", async () => {
		const h = await startHarness({ columns: 80, rows: 20, streaming: { tokensPerSecond: 400, tokenSize: { min: 2, max: 2 } } });
		h.faux.setResponses([fauxAssistantMessage([fauxThinking(Array.from({ length: 12 }, (_, i) => `step ${i + 1}`).join("\n")), fauxText(TABLE_ANSWER)])]);
		submit(h.terminal, "list them");
		await until(() => !h.session().running && h.session().turns === 1, 15_000);
		const out = h.terminal.output();
		expect(out).toContain("writing a table");
		expect(out).toContain("a much longer final name than all the others");
		expect(out).toMatch(/✻ thought for \S+ · 12 lines/);
		expect(clears(h.terminal)).toBe(0);
		h.terminal.send(KEY.ctrlD);
		await h.done;
	}, 20_000);

	it("runs parallel tool calls in the live panel and moves them into the chat in call order", async () => {
		const h = await startHarness({ workspace: ".", columns: 80, rows: 16 });
		h.session().setAllowAll(true);
		const calls = Array.from({ length: 8 }, (_, i) => fauxToolCall("bash", { command: `sleep 0.${3 + (7 - i)}; printf 'out ${i}\\nsecond\\nthird\\nfourth'` }));
		h.faux.setResponses([fauxAssistantMessage(calls), fauxAssistantMessage("all done")]);
		submit(h.terminal, "run them");
		await until(() => !h.session().running && h.session().turns === 1, 15_000);
		await until(() => expect(h.terminal.output()).toContain("all done"));
		expect(clears(h.terminal)).toBe(0);
		// Short on rows, the panel showed one line per running call; the previews reach the chat when the step is done, in
		// the order the model made the calls, though the last call finished first.
		const out = h.terminal.output();
		// bash output starts with `exit code: 0`, so `out N` is the second preview line, under `⎿`.
		const at = Array.from({ length: 8 }, (_, i) => out.search(new RegExp(`⎿ exit code: 0\\r?\\n +out ${i}`)));
		expect(at.every((index) => index >= 0)).toBe(true);
		expect([...at].sort((a, b) => a - b)).toEqual(at);
		h.terminal.send(KEY.ctrlO);
		await until(() => expect(h.terminal.raw()).toContain("\x1b[?1049h"));
		h.terminal.send(KEY.ctrlO);
		await until(() => expect(h.terminal.raw()).toContain("\x1b[?1049l"));
		expect(clears(h.terminal)).toBe(0);
		h.terminal.send(KEY.ctrlD);
		await h.done;
	}, 20_000);

	it("replays a resumed session with collapsed thinking and real tool rows", async () => {
		const first = await startHarness({ workspace: "." });
		const { writeFileSync } = await import("node:fs");
		writeFileSync(`${first.cwd}/notes.txt`, "line one\nline two\n");
		first.faux.setResponses([
			fauxAssistantMessage([fauxThinking("First I read the notes.\nThen I answer."), fauxToolCall("read", { path: "notes.txt" })]),
			fauxAssistantMessage("The notes have two lines."),
		]);
		submit(first.terminal, "what is in the notes");
		await until(() => !first.session().running && first.session().turns === 1);
		first.terminal.send(KEY.ctrlD);
		await first.done;

		const h = await startHarness({ reuse: first, resume: first.session().id });
		await until(() => expect(h.terminal.output()).toContain("resumed after 1 turn"));
		const out = h.terminal.output();
		expect(out).toContain("✻ thought · 2 lines");
		expect(out).not.toContain("First I read the notes.");
		// No duration: the transcript keeps no timing.
		expect(out).toMatch(/✓ read\(notes\.txt\)\r?\n/);
		expect(out).toContain("⎿ line one");
		expect(out.indexOf("✓ read(notes.txt)")).toBeLessThan(out.indexOf("The notes have two lines."));
		h.terminal.send(KEY.ctrlD);
		await h.done;
	});
});
