import { type Component, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { ApprovalAnswer, QuestionAnswer } from "@nexo/tools";
import { describe, expect, it } from "vitest";
import { createApprovalPrompter } from "../src/approvals.ts";
import { BelowChat, type FittedBox } from "../src/box-fit.ts";
import { Block, DynamicLine, LivePanel, QueuedList, SubagentLine, Ticker } from "../src/components.ts";
import { KEY } from "./fake-terminal.ts";

type Box = FittedBox & { handleInput(data: string): void };
/** Wide enough that each takes a line of its own at 80 columns. */
const COMMAND_LINES = Array.from({ length: 60 }, (_, i) => `step-${String(i + 1).padStart(2, "0")}-${"x".repeat(40)}`);
const OPTIONS = ["staging", "uat", "preview", "local"].map((label) => ({ label, description: `${label} means ${"this for the data, ".repeat(6)}end-${label}` }));
const QUESTION_WORDS = Array.from({ length: 60 }, (_, i) => `word${i + 1}.`);

function host() {
	const shown: Box[] = [];
	return { shown, show: (box: FittedBox) => (shown.push(box as Box), () => void shown.splice(shown.indexOf(box as Box), 1)) };
}
async function approval(question = `Allow bash: ${COMMAND_LINES.join(" ")}?`): Promise<{ box: Box; answer: Promise<ApprovalAnswer> }> {
	const h = host();
	const answer = createApprovalPrompter(h, { guardMs: 0 }).approve({ question, note: "auto: writes to a database", alwaysLabel: "Always allow this session" });
	await Promise.resolve();
	return { box: h.shown[0] as Box, answer };
}
async function question(multiSelect = false): Promise<{ box: Box; answer: Promise<QuestionAnswer | null> }> {
	const h = host();
	const prompter = createApprovalPrompter(h, { guardMs: 0 });
	const answer = prompter.ask?.({ questions: [{ question: QUESTION_WORDS.join(" "), header: "Target", options: OPTIONS, multiSelect }] }) as Promise<QuestionAnswer | null>;
	await Promise.resolve();
	return { box: h.shown[0] as Box, answer };
}
const text = (box: Box, rows: number, width = 80) => stripTerminalSequences(box.renderWithin(width, rows).join("\n"));
/** Everything seen while paging down from the top. */
function readAll(box: Box, rows: number, key: string, width = 80): string {
	let seen = "";
	for (let i = 0; i < 200; i++) {
		seen += `${text(box, rows, width)}\n`;
		box.handleInput(key);
	}
	return seen;
}

describe("a box within a height", () => {
	it("never takes more rows or columns than it is given, whatever its state", async () => {
		const typing = (await question()).box;
		typing.handleInput(KEY.up);
		typing.handleInput(KEY.enter);
		for (const ch of "my own answer") typing.handleInput(ch);
		const boxes = [(await approval()).box, (await approval("Allow bash: ls?")).box, (await question()).box, (await question(true)).box, typing];
		for (const box of boxes) {
			for (const width of [24, 40, 80, 200]) {
				for (let rows = 1; rows <= 60; rows++) {
					for (let step = 0; step < 3; step++) {
						const lines = box.renderWithin(width, rows);
						expect(lines.length).toBeLessThanOrEqual(rows);
						expect(lines.length).toBeGreaterThan(0);
						expect(Math.max(...lines.map((line) => visibleWidth(line)))).toBeLessThanOrEqual(width);
						if (box !== typing) box.handleInput(KEY.down);
					}
				}
			}
		}
	});

	it("draws the whole box, without a scroll mark, when there is room", async () => {
		const { box } = await approval();
		const all = text(box, 200);
		for (const line of COMMAND_LINES) expect(all).toContain(line);
		expect(all).not.toMatch(/lines \d+/);
		expect(all).toBe(stripTerminalSequences(box.render(80).join("\n")));
		expect((await approval("Allow bash: ls?")).box.renderWithin(80, 200).length).toBeLessThan(12);
	});

	it.each([30, 20, 12, 8, 5, 3])("lets every line of a long command be read in %i rows, with the choice still visible", async (rows) => {
		const { box } = await approval();
		expect(text(box, rows)).toContain("→ Deny");
		for (const key of [KEY.pageDown, KEY.right]) {
			const seen = readAll(box, rows, key);
			for (const line of COMMAND_LINES) expect(seen).toContain(line);
			expect(seen).toContain("auto: writes to a database");
			for (let i = 0; i < 200; i++) box.handleInput(key === KEY.right ? KEY.left : KEY.pageUp);
			expect(text(box, rows)).toContain("Allow bash:");
			expect(text(box, rows)).toContain(COMMAND_LINES[0]);
		}
	});

	it.each([[24, 24], [40, 3], [24, 3]])("does not cut a long command off at %i columns and %i rows", async (width, rows) => {
		const { box } = await approval(`Allow bash: ${QUESTION_WORDS.join(" ")}?`);
		const seen = readAll(box, rows, KEY.pageDown, width);
		for (const word of QUESTION_WORDS) expect(seen).toContain(word);
	});

	it("says which lines are shown and keeps its place, within range, when the height changes", async () => {
		const { box } = await approval();
		expect(text(box, 20)).toMatch(/lines 1–\d+ of 61/);
		for (let i = 0; i < 200; i++) box.handleInput(KEY.pageDown);
		expect(text(box, 20)).toMatch(/lines \d+–61 of 61/);
		expect(text(box, 40)).toMatch(/lines \d+–61 of 61/);
		expect(text(box, 40)).toContain("step-60");
	});

	it("drops the descriptions of the other options before it scrolls the question", async () => {
		const { box } = await question();
		expect(text(box, 60)).toContain("end-local");
		const short = text(box, 20);
		expect(short).toContain("end-staging");
		expect(short).not.toContain("end-local");
		expect(short).toContain("word60.");
		expect(short).toMatch(/→ staging[\s\S]*uat[\s\S]*preview[\s\S]*local[\s\S]*Type your own answer/);
		box.handleInput(KEY.down);
		expect(text(box, 20)).toContain("end-uat");
	});

	it("drops the border before it drops the highlighted option's description", async () => {
		const h = host();
		const options = ["staging", "uat", "preview"].map((label) => ({ label, description: `what ${label} means` }));
		void createApprovalPrompter(h, { guardMs: 0 }).ask?.({ questions: [{ question: "Which one?", options }] });
		await Promise.resolve();
		const box = h.shown[0] as Box;
		// From seven rows up there is room for the question, four choices, the keys and the description.
		for (let rows = 7; rows <= 30; rows++) expect(text(box, rows), `${rows} rows`).toContain("what staging means");
		expect(text(box, 30)).toContain("╭");
	});

	it("keeps the highlighted option in view when the options scroll", async () => {
		const { box } = await question();
		for (const label of ["staging", "uat", "preview", "local", "Type your own answer"]) {
			expect(text(box, 3)).toContain(`→ ${label}`);
			expect(text(box, 5)).toContain(`→ ${label}`);
			box.handleInput(KEY.down);
		}
		expect(text(box, 3)).toMatch(/Question · Target/);
		expect(text(box, 3)).toContain("esc skip");
	});
});

describe("a box without room", () => {
	it("becomes one line that ignores enter, and an approval still denies on esc", async () => {
		const { box, answer } = await approval();
		text(box, 20);
		box.handleInput(KEY.up);
		box.handleInput(KEY.up);
		expect(text(box, 20)).toContain("→ Allow once");
		expect(text(box, 2)).toBe("Approval waiting: enlarge the terminal to answer · esc deny");
		let settled = false;
		void answer.then(() => (settled = true));
		box.handleInput(KEY.enter);
		box.handleInput(KEY.down);
		await new Promise((r) => setTimeout(r, 5));
		expect(settled).toBe(false);
		// Back at a usable size, the selection is where it was.
		expect(text(box, 20)).toContain("→ Allow once");
		text(box, 1);
		box.handleInput(KEY.escape);
		expect(await answer).toBe("deny");
	});

	it("keeps a question's selection and typed answer", async () => {
		const { box, answer } = await question();
		box.handleInput(KEY.up);
		box.handleInput(KEY.enter);
		for (const ch of "eu-west") box.handleInput(ch);
		expect(text(box, 2)).toBe("Question waiting: enlarge the terminal to answer · esc skip");
		box.handleInput("x");
		box.handleInput(KEY.enter);
		expect(text(box, 3)).toContain("› eu-west▏");
		box.handleInput(KEY.enter);
		expect(await answer).toEqual({ answers: [{ question: QUESTION_WORDS.join(" "), selected: [], text: "eu-west" }] });
	});
});

describe("the rows below the chat", () => {
	const setup = async (rows: number, box: Component | null) => {
		const panel = new LivePanel(() => Math.floor(rows / 2));
		const ticker = new Ticker();
		for (let i = 0; i < 4; i++) panel.add(new SubagentLine(`task ${i}`, 1, ticker, `t${i}`));
		const slot = new Block("editor");
		const below = new BelowChat({
			rows: () => rows,
			panel,
			status: new Block("waiting for your answer"),
			queue: new QueuedList(() => ["queued one", "queued two"]),
			slot: { render: (width) => (box ?? slot).render(width), invalidate: () => {} },
			footer: new DynamicLine(() => "the footer"),
			box: () => box as FittedBox | null,
		});
		return stripTerminalSequences(below.render(80).join("\n")).split("\n");
	};

	it("fit on the screen at any height while a box is open", async () => {
		for (const { box } of [await approval(), await question()]) {
			for (let rows = 2; rows <= 60; rows++) {
				const lines = await setup(rows, box);
				expect(lines.length).toBeLessThanOrEqual(rows);
				expect(lines[lines.length - 1]).toContain("the footer");
			}
		}
	});

	it("give up the live rows and queued messages first, for the box", async () => {
		const small = (await approval("Allow bash: ls?")).box;
		const roomy = (await setup(40, small)).join("\n");
		expect(roomy).toContain("task 3");
		expect(roomy).toContain("queued one");
		expect(roomy).toContain("waiting for your answer");
		const short = (await setup(20, (await approval()).box)).join("\n");
		expect(short).toContain("4 running");
		expect(short).not.toContain("task 3");
		expect(short).not.toContain("queued one");
		expect(short).toContain("→ Deny");
	});

	it("are unchanged without a box", async () => {
		const lines = (await setup(40, null)).join("\n");
		for (const part of ["task 3", "waiting for your answer", "queued two", "editor", "the footer"]) expect(lines).toContain(part);
	});
});
