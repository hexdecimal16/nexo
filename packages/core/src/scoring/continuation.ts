import type { EscalationSignal } from "@nexo/router";
import { DATA_BLOCK_NOTE, dataBlock } from "@nexo/scorers";
import type { ScoreRow } from "@nexo/store";

/** Longest rationale quoted per failed check in the continuation prompt. */
const RATIONALE_CHARS = 1500;

/**
 * The instruction scorers judge the run against: the instruction it started from, then each message the user steered in
 * while it ran. Without the steered messages a judge scores an answer to a later request against the first one.
 */
export function scoredInstruction(instruction: string, steered: readonly string[]): string {
	if (steered.length === 0) return instruction;
	const notes = steered.map((text, i) => `[Message ${i + 2} from the user, sent while the agent was working; the final answer should address it]\n${text}`);
	return [instruction, ...notes].join("\n\n");
}

/** Each failed check with its score and the tail of its rationale as a data block, under the data-block note. */
function failedCheckLines(failed: readonly ScoreRow[]): string[] {
	// Rationales quote judge text and command output, which the agent's own work can influence.
	const lines = ["Failed checks:", DATA_BLOCK_NOTE];
	for (const s of failed) {
		const value = s.value === null ? "" : ` (score ${s.value.toFixed(2)})`;
		const rationale = s.rationale.length > RATIONALE_CHARS ? `…${s.rationale.slice(-RATIONALE_CHARS)}` : s.rationale;
		lines.push(`- ${s.scorerName} [${s.scorerType}]${value}:`, dataBlock("check", rationale));
	}
	return lines;
}

/** The message that starts an S2 continuation turn: why the answer was rejected and what to do next. */
export function continuationPrompt(signals: readonly EscalationSignal[], scores: readonly ScoreRow[]): string {
	const failed = scores.filter((s) => s.status === "ok" && s.passed === false);
	const lines = [
		"[nexo] Your previous answer did not pass the end-of-run checks, so you continue on a stronger model.",
		"",
		"Why:",
		...signals.map((s) => `- ${s.trigger}: ${s.reason}`),
	];
	if (failed.length > 0) lines.push("", ...failedCheckLines(failed));
	lines.push("", "Fix the problems, then give your complete final answer again.");
	return lines.join("\n");
}

/**
 * The message that sends failed deterministic checks back to the same model (`scoring.checkRetries`): what failed, and
 * not to weaken the checks. A stronger model is tried only once these retries run out.
 */
export function checkRetryPrompt(failed: readonly ScoreRow[], attempt: number, of: number): string {
	return [
		`[nexo] Your answer did not pass the project's checks (retry ${attempt} of ${of}). Fix the cause, then give your complete final answer again.`,
		"Do not edit, skip or weaken a check to make it pass. If a check is wrong, or needs something you cannot reach, say so in your answer instead of working around it.",
		"",
		...failedCheckLines(failed),
	].join("\n");
}
