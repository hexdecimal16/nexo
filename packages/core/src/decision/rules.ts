/** The rule texts and evidence blocks of the engine's decisions. Constants, not versioned artifacts, so nothing tunes them. */

function cap(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)} […${text.length - max} characters cut]` : text;
}

export const ESCALATE_CHOICES = ["escalate", "continue"] as const;

export const ESCALATE_RULES = `Several tool calls of a run failed in a row. Decide whether the run moves to the stronger model.

Answer "escalate" only when the failures look like the agent's own mistakes that a more capable model would avoid: malformed arguments, the same flawed approach repeated, tool output misread, confusion about the task.

Answer "continue" when another model would hit the same wall: expired or missing credentials, permission denied, a blocked or denied action, network errors, timeouts, a service that is down, a file or command that does not exist and that the agent was probing for, or ordinary trial and error it is already correcting.

When unsure, answer "continue".`;

export interface ToolFailure {
	tool: string;
	/** The call's arguments as JSON, clipped. */
	args: string;
	error: string;
}

export function escalateEvidence(input: { instruction: string; from: string; to: string; failures: readonly ToolFailure[] }): string {
	return [
		`User request:\n${cap(input.instruction, 1500)}`,
		`Current model: ${input.from}\nStronger model: ${input.to}`,
		`Failed tool calls, oldest first:\n${input.failures.map((f) => `- ${f.tool} ${f.args}\n  error: ${cap(f.error.replace(/\s+/g, " "), 500)}`).join("\n") || "(none recorded)"}`,
	].join("\n\n");
}

/** The same decision for a classifier model: one line saying what is decided, and what each answer means. */
export const ESCALATE_QUESTION = {
	instructions: "Several tool calls of an AI agent's run failed in a row. Decide whether the run moves to the stronger model.",
	criteria: {
		escalate: "The failures look like the agent's own mistakes that a more capable model would avoid: malformed arguments, the same flawed approach repeated, tool output misread, confusion about the task.",
		continue:
			"Another model would hit the same wall (expired or missing credentials, permission denied, a blocked action, network errors, timeouts, a service that is down, a missing file or command it was probing for), or it is ordinary trial and error the agent is already correcting. Also the answer when unsure.",
	},
} as const;

export const TOOL_CAP_CHOICES = ["extend", "stop"] as const;

export const TOOL_CAP_RULES = `A run reached its tool-call cap, a guard against runs that loop. Decide whether it gets more tool calls.

Answer "extend" only when the recent calls show steady progress on the user's request: distinct steps through the work, new files or new information, few failures.

Answer "stop" when the recent calls repeat, keep failing the same way, wander away from the request, or when the work is essentially finished and only the report is left. A stopped run still gets a few calls to clean up and a reply to report.

When unsure, answer "stop".`;

export const TOOL_CAP_QUESTION = {
	instructions: "An AI agent's run reached its tool-call cap, a guard against runs that loop. Decide whether it gets more tool calls.",
	criteria: {
		extend: "The recent calls show steady progress on the user's request: distinct steps through the work, new files or new information, few failures.",
		stop: "The recent calls repeat, keep failing the same way, wander away from the request, or the work is essentially finished and only the report is left. Also the answer when unsure.",
	},
} as const;

export function toolCapEvidence(input: { instruction: string; calls: number; extensions: number; extendBy: number; recentSteps: string }): string {
	return [
		`User request:\n${cap(input.instruction, 1500)}`,
		`Tool calls made: ${input.calls}. Extensions already granted: ${input.extensions}. An extension adds ${input.extendBy} calls.`,
		`Most recent steps:\n${cap(input.recentSteps, 5000)}`,
	].join("\n\n");
}
