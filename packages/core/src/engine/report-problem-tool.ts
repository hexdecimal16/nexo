import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { Recorder } from "./recorder.ts";

/** Kinds of problem the agent can report. */
export const PROBLEM_KINDS = ["missing_file", "credential", "tool_failure", "environment", "instructions", "other"] as const;

const ReportProblemParams = Type.Object(
	{
		kind: Type.Union(
			PROBLEM_KINDS.map((k) => Type.Literal(k)),
			{
				description:
					"missing_file; credential (missing or rejected); tool_failure (a tool that errors, or returns wrong output without saying so); environment (a missing program, network access or permission); instructions (unclear or conflicting); other",
			},
		),
		description: Type.String({ minLength: 1, maxLength: 1000, description: "What went wrong, where (path, tool, command or URL), and what you did instead" }),
	},
	{ additionalProperties: false },
);

export interface ReportProblemToolDeps {
	recorder: Recorder;
	/** The span of the tool call, so the report hangs under it. */
	parentSpanId: (toolCallId: string) => string | null;
}

/**
 * `report_problem`: the agent records a problem with its task or environment as a `problem_report` span. Offered where
 * nobody can answer `ask_user` (headless runs, subagents, remote and background work), so a missing file, a rejected
 * credential or a tool that fails silently reaches the user as data instead of being buried in the final answer.
 * Recording does not end the run.
 */
export function createReportProblemTool(deps: ReportProblemToolDeps): AgentTool<typeof ReportProblemParams> {
	return {
		name: "report_problem",
		label: "Report problem",
		description:
			"Report a problem with the task or its environment that someone should fix: a missing file, a credential that is missing or rejected, a tool that fails or returns wrong output without an error, a missing program or permission, or instructions that conflict. The report is kept for the user and does not stop the run: carry on as far as you can, and say in your final answer what you could not do.",
		parameters: ReportProblemParams,
		execute: async (toolCallId, params) => {
			const spanId = deps.recorder.start({ kind: "problem_report", name: params.kind, parentSpanId: deps.parentSpanId(toolCallId), attrs: { kind: params.kind, description: params.description } });
			deps.recorder.finish(spanId, { status: "ok" });
			return { content: [{ type: "text", text: "Recorded for the user. Continue the task as far as you can, and mention the problem in your final answer." }], details: undefined };
		},
	};
}
