import { describe, expect, it } from "vitest";
import { insertRun, insertScore, insertSpan, memoryHoldoutStats, openDb } from "../src/index.ts";
import { runRow, scoreRow, spanRow } from "./fixtures.ts";

describe("memoryHoldoutStats", () => {
	it("compares first-round judge scores of runs that saw a memory with runs that had it withheld", () => {
		const db = openDb(":memory:");
		const run = (shown: string[], withheld: string[], score: number, holdout = 0.5) => {
			const r = runRow({ status: "succeeded" });
			insertRun(db, r);
			const attrs = { selected: shown.map((id) => ({ id, score: 1, relevance: 1 })), ...(holdout > 0 ? { holdout, withheld } : {}) };
			insertSpan(db, spanRow(r.id, { kind: "memory_read", name: "retrieve", status: "ok", attrs }));
			insertScore(db, scoreRow(r.id, { value: score }));
			// A later round scores an escalated continuation, not the run the memory shaped.
			insertScore(db, scoreRow(r.id, { round: 1, value: 1 }));
		};
		run(["a"], ["b"], 1);
		run(["a", "b"], [], 0.5);
		run(["b"], ["a"], 0.5);
		run(["a", "b"], [], 0.2, 0);
		expect(memoryHoldoutStats(db)).toEqual([
			{ memoryId: "b", shown: { runs: 2, meanScore: 0.5 }, withheld: { runs: 1, meanScore: 1 }, diff: -0.5 },
			{ memoryId: "a", shown: { runs: 2, meanScore: 0.75 }, withheld: { runs: 1, meanScore: 0.5 }, diff: 0.25 },
		]);
	});

	it("returns nothing before any run used the holdout", () => {
		expect(memoryHoldoutStats(openDb(":memory:"))).toEqual([]);
	});
});
