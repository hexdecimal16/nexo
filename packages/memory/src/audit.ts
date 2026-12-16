import { words } from "./similarity.ts";

/** A learned note the audit reads: a memory or a playbook item. */
export interface AuditNote {
	/** The memory id, or `<skill>/<key>` for a playbook item. */
	ref: string;
	kind: "memory" | "playbook";
	/** The memory scope, or `skill:<name>` for a playbook item. */
	scope: string;
	/** The memory type; absent for a playbook item. */
	type?: string;
	source: string;
	content: string;
}

export type AuditIssue = "delegation" | "enforceable" | "fixed_process" | "emphasis" | "overlap";

export interface AuditFinding {
	issue: AuditIssue;
	/** The notes it is about: one, or several for delegation and overlap. */
	refs: string[];
	detail: string;
	advice: string;
}

/** Share of content words two notes share at or above which they are reported as overlapping. */
export const AUDIT_OVERLAP = 0.4;
/** Words shorter than this (the, and, run) are left out of the overlap measure. */
const MIN_CONTENT_WORD = 4;

const EMPHASIS = /\b(IMPORTANT|MUST|CRITICAL|ALWAYS|NEVER)\b/g;
const FIXED_PROCESS = /\b(always|every (?:task|run|time|answer)|for (?:every|each|all) (?:tasks?|runs?|answers?)|before (?:every|each) (?:answer|reply|step))\b/i;
const DELEGATION = /\b(sub-?agents?|spawn(?:s|ing|ed)?|in parallel|parallel (?:tasks|runs|calls)|delegat(?:e|es|ed|ing|ion)|dispatch(?:es|ed|ing)?)\b/i;
const ENFORCEABLE = /\b(?:never|do not|don't|must not)\b[^.;]{0,60}?\b(push|delete|rm|commit|force|deploy|publish|install|drop|reset|send|email)\b/i;

function contentWords(text: string): Set<string> {
	return new Set([...words(text)].filter((w) => w.length >= MIN_CONTENT_WORD));
}

function overlap(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let shared = 0;
	for (const w of a) if (b.has(w)) shared++;
	return shared / (a.size + b.size - shared);
}

/** False only for notes of two different projects, which never load into the same run. */
function canMeet(a: string, b: string): boolean {
	return !(a.startsWith("project:") && b.startsWith("project:") && a !== b);
}

/**
 * Learned notes that need a look, without a model call: notes about splitting work (current models delegate on their
 * own, and a required split costs more without adding accuracy), hard rules a deny rule or check could enforce, lessons
 * that prescribe the same steps for every task, emphasis words in capitals, and pairs of notes that overlap enough to
 * duplicate or contradict each other. Facts and preferences are not checked for fixed processes: "the user always wants
 * X" describes the user, not a procedure.
 */
export function auditNotes(notes: readonly AuditNote[]): AuditFinding[] {
	const findings: AuditFinding[] = [];
	const delegation = notes.filter((n) => DELEGATION.test(n.content));
	if (delegation.length > 0) {
		findings.push({
			issue: "delegation",
			refs: delegation.map((n) => n.ref),
			detail: `${delegation.length} note${delegation.length === 1 ? " says" : "s say"} how to split work across subagents or parallel calls`,
			advice: "Current models choose when to delegate, and a required split costs more without adding accuracy. Keep a note only if it names when splitting pays off and why, and check these notes agree with each other.",
		});
	}
	for (const n of notes) {
		const hardRule = ENFORCEABLE.exec(n.content);
		if (hardRule) {
			findings.push({
				issue: "enforceable",
				refs: [n.ref],
				detail: `a hard rule about "${hardRule[1]?.toLowerCase()}"`,
				advice: "If it must never break, make it a deny rule in tools.rules or a check; a note is a request the model can miss, for example after compaction.",
			});
		}
		if ((n.type === undefined || n.type === "lesson" || n.type === "workflow") && FIXED_PROCESS.test(n.content)) {
			findings.push({ issue: "fixed_process", refs: [n.ref], detail: "prescribes the same steps for every task of a kind", advice: "Say when it applies and why, or retire it." });
		}
		const caps = [...new Set(n.content.match(EMPHASIS) ?? [])];
		if (caps.length > 0) {
			findings.push({
				issue: "emphasis",
				refs: [n.ref],
				detail: `emphasis words in capitals: ${caps.join(", ")}`,
				advice: "Write it as a plain sentence that says why; capitals make current models apply a rule too widely.",
			});
		}
	}
	const sets = notes.map((n) => contentWords(n.content));
	for (let i = 0; i < notes.length; i++) {
		for (let j = i + 1; j < notes.length; j++) {
			const a = notes[i];
			const b = notes[j];
			const wa = sets[i];
			const wb = sets[j];
			if (!a || !b || !wa || !wb || !canMeet(a.scope, b.scope)) continue;
			const shared = overlap(wa, wb);
			if (shared >= AUDIT_OVERLAP) {
				findings.push({ issue: "overlap", refs: [a.ref, b.ref], detail: `${Math.round(shared * 100)}% of content words shared`, advice: "Merge them, or check they do not contradict each other." });
			}
		}
	}
	return findings;
}
