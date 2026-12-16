import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changedProtected, commandScorer, parseScorerSpecs, type ScoreInput, snapshotProtected } from "../src/index.ts";

function workspace(): string {
	return mkdtempSync(join(tmpdir(), "nexo-protect-"));
}

describe("protected check files", () => {
	it("reports files a run changed, added or removed under the protected paths", () => {
		const root = workspace();
		mkdirSync(join(root, "tests"));
		writeFileSync(join(root, "tests", "a.test.ts"), "a");
		writeFileSync(join(root, "tests", "b.test.ts"), "b");
		writeFileSync(join(root, "check.sh"), "exit 0");
		const paths = ["tests", "check.sh", "later.txt"];
		const before = snapshotProtected(root, paths);
		expect(changedProtected(root, paths, before)).toEqual([]);
		writeFileSync(join(root, "tests", "a.test.ts"), "changed");
		rmSync(join(root, "tests", "b.test.ts"));
		writeFileSync(join(root, "tests", "c.test.ts"), "new");
		writeFileSync(join(root, "later.txt"), "x");
		expect(changedProtected(root, paths, before)).toEqual(["later.txt", "tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"]);
	});

	it("fails a command check without running it when the run changed a protected file", async () => {
		const root = workspace();
		writeFileSync(join(root, "check.sh"), "exit 1");
		const baseline = snapshotProtected(root, ["check.sh"]);
		writeFileSync(join(root, "check.sh"), "exit 0");
		let ran = false;
		const scorer = commandScorer({
			name: "check",
			command: "bash check.sh",
			timeoutMs: 1000,
			run: async () => {
				ran = true;
				return { output: "", exitCode: 0, ended: "exited" };
			},
			protect: { paths: ["check.sh"], baseline },
		});
		const result = await scorer.score({ workspace: root } as unknown as ScoreInput, new AbortController().signal);
		expect(result).toMatchObject({ passed: false, value: 0, details: { protectedChanged: ["check.sh"] } });
		expect(result.rationale).toContain("must not modify the check that judges it");
		expect(ran).toBe(false);
	});

	it("accepts protect on a command scorer spec", () => {
		expect(parseScorerSpecs([{ kind: "command", name: "ci", command: "bash scripts/check.sh", protect: ["scripts/check.sh", "tests/acceptance"] }], "test")).toHaveLength(1);
	});
});
