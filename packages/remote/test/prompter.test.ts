import { describe, expect, it } from "vitest";
import type { PendingPrompt } from "../public/lib/types.ts";
import { createRemotePrompter, type PromptDone } from "../src/prompter.ts";
import { tick } from "./fakes.ts";

const redact = (text: string): string => text.replaceAll("hunter2", "[redacted]");

function setup() {
	const requests: PendingPrompt[] = [];
	const done: PromptDone[] = [];
	let n = 0;
	const rp = createRemotePrompter({ redact, onRequest: (p) => requests.push(p), onDone: (d) => done.push(d), newId: () => `R${++n}` });
	return { rp, requests, done };
}

function codeOf(fn: () => unknown): string | null {
	try {
		fn();
	} catch (error) {
		return (error as { code?: string }).code ?? "thrown";
	}
	return null;
}

describe("remote prompter", () => {
	it("waits for the phone, shows redacted text and resolves with its answer", async () => {
		const { rp, requests, done } = setup();
		const answer = rp.prompter.approve({ question: "Allow bash: echo hunter2?", alwaysLabel: "Always allow `echo …` this session" });
		await tick();
		expect(requests).toEqual([{ requestId: "R1", kind: "approval", question: "Allow bash: echo [redacted]?", note: null, alwaysLabel: "Always allow `echo …` this session" }]);
		expect(rp.pending()?.requestId).toBe("R1");
		expect(rp.answer({ requestId: "R1", approval: "always" })).toEqual({ stop: false });
		await expect(answer).resolves.toBe("always");
		expect(done[0]).toMatchObject({ outcome: "allowed", summary: "Always allowed: `echo …` this session · from this phone" });
		expect(rp.pending()).toBeNull();
	});

	it("refuses an answer to a request that is not waiting and a choice it does not offer", async () => {
		const { rp } = setup();
		expect(codeOf(() => rp.answer({ requestId: "R9", approval: "once" }))).toBe("CONFLICT");
		void rp.prompter.approve({ question: "Allow?" });
		await tick();
		expect(codeOf(() => rp.answer({ requestId: "R1", approval: "always" }))).toBe("INVALID_REQUEST");
		expect(codeOf(() => rp.answer({ requestId: "R1", approval: "maybe" }))).toBe("INVALID_REQUEST");
		expect(codeOf(() => rp.answer({ approval: "once" }))).toBe("INVALID_REQUEST");
		expect(rp.answer({ requestId: "R1", approval: "deny_stop" })).toEqual({ stop: true });
	});

	it("allows a request already settled when it is asked, and denies when the turn stops", async () => {
		const { rp, requests, done } = setup();
		await expect(rp.prompter.approve({ question: "a", settled: () => true })).resolves.toBe("once");
		expect(requests).toHaveLength(0);
		const ac = new AbortController();
		const answer = rp.prompter.approve({ question: "b" }, ac.signal);
		await tick();
		ac.abort();
		await expect(answer).resolves.toBe("deny");
		expect(done.at(-1)).toMatchObject({ outcome: "cancelled", summary: "Not answered · the turn stopped" });
		expect(rp.pending()).toBeNull();
	});

	it("shows one request at a time, in order", async () => {
		const { rp, requests } = setup();
		const first = rp.prompter.approve({ question: "first" });
		const second = rp.prompter.approve({ question: "second" });
		await tick();
		expect(requests).toHaveLength(1);
		rp.answer({ requestId: "R1", approval: "once" });
		await first;
		await tick();
		expect(rp.pending()).toMatchObject({ requestId: "R2", question: "second" });
		rp.answer({ requestId: "R2", approval: "deny" });
		await expect(second).resolves.toBe("deny");
	});

	it("answers questions by option, matching a redacted label by position, with a typed answer", async () => {
		const { rp, requests } = setup();
		const answer = rp.prompter.ask?.({
			questions: [
				{ question: "Which key?", header: "Key", options: [{ label: "hunter2" }, { label: "other" }] },
				{ question: "Why?", options: [{ label: "a" }, { label: "b" }], multiSelect: true },
			],
		});
		await tick();
		const shown = requests[0];
		expect(shown?.kind === "question" ? shown.questions[0]?.options[0]?.label : null).toBe("[redacted]");
		rp.answer({ requestId: "R1", answers: [{ selected: ["[redacted]"] }, { selected: ["b", "a"], text: "  because  " }] });
		await expect(answer).resolves.toEqual({
			answers: [
				{ question: "Which key?", selected: ["hunter2"] },
				{ question: "Why?", selected: ["a", "b"], text: "because" },
			],
		});
	});

	it("skips questions with null and refuses malformed answers", async () => {
		const { rp, done } = setup();
		const answer = rp.prompter.ask?.({ questions: [{ question: "Pick one", options: [{ label: "x" }, { label: "y" }] }] });
		await tick();
		expect(codeOf(() => rp.answer({ requestId: "R1", answers: [] }))).toBe("INVALID_REQUEST");
		expect(codeOf(() => rp.answer({ requestId: "R1", answers: [{ selected: ["z"] }] }))).toBe("INVALID_REQUEST");
		expect(codeOf(() => rp.answer({ requestId: "R1", answers: [{ selected: ["x", "y"] }] }))).toBe("INVALID_REQUEST");
		rp.answer({ requestId: "R1", answers: null });
		await expect(answer).resolves.toBeNull();
		expect(done.at(-1)).toMatchObject({ kind: "question", outcome: "skipped" });
	});
});
