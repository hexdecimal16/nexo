import { describe, expect, it } from "vitest";
import { type AuditNote, auditNotes } from "../src/index.ts";

function note(ref: string, content: string, extra: Partial<AuditNote> = {}): AuditNote {
	return { ref, kind: "memory", scope: "user", type: "lesson", source: "ace", content, ...extra };
}

describe("auditNotes", () => {
	it("groups every note about splitting work into one delegation finding", () => {
		const findings = auditNotes([
			note("m1", "When a task combines codebase exploration with web research, split them into parallel subagents."),
			note("m2", "When subagents time out on research tasks, do the work serially in the main context.", { type: "preference", source: "user" }),
			note("m3", "The user's deploy target is Fly.io.", { type: "fact" }),
		]);
		const delegation = findings.filter((f) => f.issue === "delegation");
		expect(delegation).toHaveLength(1);
		expect(delegation[0]?.refs).toEqual(["m1", "m2"]);
	});

	it("flags emphasis words, fixed processes and hard rules a deny rule could enforce", () => {
		const findings = auditNotes([
			note("m1", "IMPORTANT: re-read the file after each edit."),
			note("m2", "Always run the full test suite twice before answering."),
			note("m3", "Never force push to main in this repository.", { type: "workflow" }),
		]);
		expect(findings.filter((f) => f.issue === "emphasis").map((f) => f.refs)).toEqual([["m1"]]);
		expect(findings.filter((f) => f.issue === "fixed_process").map((f) => f.refs)).toEqual([["m2"]]);
		const hardRules = findings.filter((f) => f.issue === "enforceable");
		expect(hardRules.map((f) => f.refs)).toEqual([["m3"]]);
		expect(hardRules[0]?.detail).toContain("force");
	});

	it("leaves a preference that says always alone", () => {
		expect(auditNotes([note("m1", "The user always wants answers in British English.", { type: "preference" })])).toEqual([]);
	});

	it("reports overlapping notes that can load into the same run, but not notes of two different projects", () => {
		const a = "Pin the approver model to haiku so tool approvals stay cheap and quick";
		const b = "Pin the approver model to haiku because tool approvals on opus cost too much";
		const findings = auditNotes([
			note("m1", a),
			note("m2", b),
			note("p1", a, { scope: "project:aaaaaaaaaaaa" }),
			note("p2", b, { scope: "project:bbbbbbbbbbbb" }),
		]);
		const pairs = findings.filter((f) => f.issue === "overlap").map((f) => f.refs.join("+"));
		expect(pairs).toContain("m1+m2");
		expect(pairs).not.toContain("p1+p2");
	});
});
