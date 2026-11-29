import { describe, expect, it } from "vitest";
import { plainLine } from "../public/lib/format.ts";

describe("plainLine", () => {
	it("drops markdown heading markers and folds a multi-line instruction onto one line", () => {
		expect(plainLine("### Confirmed Failing Flows & Bugs\n\n#### High\n\n1. Invalid stuck_days_gte")).toBe("Confirmed Failing Flows & Bugs High 1. Invalid stuck_days_gte");
	});

	it("keeps hashes that are not heading markers and plain text unchanged", () => {
		expect(plainLine("fix #123 in issue #tags")).toBe("fix #123 in issue #tags");
		expect(plainLine("why is nexo slow")).toBe("why is nexo slow");
		expect(plainLine("  \n ")).toBe("");
	});
});
