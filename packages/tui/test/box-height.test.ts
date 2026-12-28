import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { KEY, until } from "./fake-terminal.ts";
import { type Harness, startHarness, submit } from "./helpers.ts";

/** pi-tui clears the screen and the scrollback with this before it prints the whole session again. */
const CLEAR_SCROLLBACK = "\x1b[3J";
const clears = (h: Harness): number => h.terminal.raw().split(CLEAR_SCROLLBACK).length - 1;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Long enough for several 80 ms animation ticks. */
const TICKS_MS = 500;

/** Waits for the drawing to stop for 200 ms; gives up after 3 s, so a chat that keeps drawing fails the test's own check. */
async function settled(h: Harness): Promise<void> {
	const end = Date.now() + 3000;
	for (let writes = -1; writes !== h.terminal.writes.length && Date.now() < end; await wait(200)) writes = h.terminal.writes.length;
}

const LONG_COMMAND = ["cat > /dev/null <<'EOF'", ...Array.from({ length: 60 }, (_, i) => `step ${i + 1} of the migration`), "EOF"].join("\n");
const QUESTIONS = {
	questions: [
		{
			question: `Which environment should this run in? ${"It changes stored data, so choose with care. ".repeat(8)}`,
			header: "Target",
			options: ["staging", "uat", "preview", "local"].map((label) => ({ label, description: `${label}: ${"what this choice means for the data. ".repeat(5)}`.trim() })),
		},
	],
};

async function openBox(rows: number, tool: "bash" | "ask_user"): Promise<Harness> {
	const h = await startHarness({ workspace: ".", columns: 80, rows });
	h.faux.setResponses([fauxAssistantMessage([tool === "bash" ? fauxToolCall("bash", { command: LONG_COMMAND }) : fauxToolCall("ask_user", QUESTIONS)]), fauxAssistantMessage("all done")]);
	submit(h.terminal, "go");
	// The footer no longer says so once the box is up, so wait for a mark every size of the box has.
	await until(() => expect(h.terminal.output()).toMatch(/→ Deny|→ staging|waiting: enlarge/), 10_000);
	await settled(h);
	return h;
}

async function stop(h: Harness): Promise<void> {
	h.terminal.send(KEY.ctrlC);
	await until(() => !h.session().running, 10_000);
	await wait(50);
	h.terminal.send(KEY.ctrlD);
	await h.done;
}

describe.each(["bash", "ask_user"] as const)("a %s box taller than the terminal", (tool) => {
	it.each([40, 20, 10, 4, 3])("never reprints the session or animates while it waits in %i rows", async (rows) => {
		const h = await openBox(rows, tool);
		const before = { clears: clears(h), writes: h.terminal.writes.length };
		await wait(TICKS_MS);
		expect(clears(h) - before.clears).toBe(0);
		expect(h.terminal.writes.length).toBe(before.writes);
		await stop(h);
	}, 20_000);
});

describe("a waiting box", () => {
	it("opens and closes without clearing the scrollback, and the spinner runs again once it is answered", async () => {
		const h = await startHarness({ workspace: ".", columns: 80, rows: 20 });
		h.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: `sleep 1\n${LONG_COMMAND}` })]), fauxAssistantMessage("all done")]);
		submit(h.terminal, "go");
		await until(() => expect(h.terminal.output()).toContain("→ Deny"), 10_000);
		await wait(TICKS_MS);
		expect(clears(h)).toBe(0);
		const waiting = h.terminal.writes.length;
		h.terminal.send(KEY.up);
		await until(() => expect(h.terminal.writes.slice(waiting).join("")).toContain("→ Allow once"));
		h.terminal.send(KEY.enter);
		await wait(TICKS_MS);
		expect(h.terminal.writes.length - waiting).toBeGreaterThan(4);
		expect(h.terminal.writes.slice(waiting).join("")).toContain("working…");
		await until(() => expect(h.terminal.output()).toContain("all done"), 10_000);
		expect(clears(h)).toBe(0);
		h.terminal.send(KEY.ctrlD);
		await h.done;
	}, 20_000);

	it("fits again after each resize, from tall to too small and back", async () => {
		const h = await openBox(40, "bash");
		for (const rows of [12, 3, 24]) {
			h.terminal.resize(80, rows);
			await settled(h);
			const at = { clears: clears(h), writes: h.terminal.writes.length };
			await wait(300);
			expect(clears(h)).toBe(at.clears);
			expect(h.terminal.writes.length).toBe(at.writes);
			if (rows === 3) {
				expect(h.terminal.screen()).toContain("Approval waiting: enlarge the terminal");
				h.terminal.send(KEY.up);
				h.terminal.send(KEY.enter);
				await wait(100);
				expect(h.session().running).toBe(true);
			}
		}
		// The keys sent while it was too small moved nothing: Deny is still selected.
		expect(h.terminal.screen()).toContain("→ Deny");
		await stop(h);
	}, 20_000);
});
