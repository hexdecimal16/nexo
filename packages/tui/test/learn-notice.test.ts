import { describe, expect, it } from "vitest";
import { learnFailureLine } from "../src/app.ts";

describe("learnFailureLine", () => {
	const error = { code: "BUDGET_EXCEEDED", message: "A learn job needs about $0.22, more than learning.perJobUsd ($0.15)", hint: "Set learning.perJobUsd to at least $0.22" };

	it("says one job failed, with the hint that fixes it", () => {
		const line = learnFailureLine(error);
		expect(line).toContain("learning from this turn failed");
		expect(line).toContain("learning.perJobUsd ($0.15)");
		expect(line).toContain("Set learning.perJobUsd to at least $0.22");
	});

	it("says learning is broken when the failures are a streak, and since when", () => {
		expect(learnFailureLine(error, { count: 496, since: "2026-11-13T06:10:00.000Z" })).toContain("its last 496 jobs failed (since 2026-11-13)");
	});

	it("escapes control characters from the error text", () => {
		expect(learnFailureLine({ code: "X", message: "bad\u001b[31m text" })).not.toContain("\u001b");
	});
});
