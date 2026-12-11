import type { Db } from "@nexo/store";
import type { TurnStatus } from "../public/lib/types.ts";
import type { TurnRunInfo } from "./render.ts";

const ENDED: ReadonlySet<string> = new Set(["succeeded", "failed", "aborted", "budget_exceeded"]);

/** The model id without its provider: `claude-p/claude-opus-5-5` becomes `claude-opus-5-5`. */
function modelId(value: unknown): string | null {
	if (typeof value !== "string" || !value) return null;
	const slash = value.indexOf("/");
	return slash >= 0 ? value.slice(slash + 1) : value;
}

/** The message of a recorded error payload; the stored text itself when it is not one. */
function errorMessage(value: unknown): string | null {
	if (typeof value !== "string" || !value) return null;
	try {
		const parsed: unknown = JSON.parse(value);
		if (typeof parsed === "object" && parsed !== null && typeof (parsed as { message?: unknown }).message === "string") return (parsed as { message: string }).message;
	} catch {
		// Not JSON: shown as recorded.
	}
	return value;
}

/**
 * The root run of each recorded turn of a session, from the run index, for the turn footers on the phone (model, time,
 * cost, how it ended). When a turn has more than one root run, the latest one wins.
 */
export function sessionTurnRuns(db: Db, sessionId: string): TurnRunInfo[] {
	const rows = db
		.prepare(
			`SELECT turn_index, status, cost_usd, started_at, ended_at, model_final, error_json FROM runs
WHERE session_id = ? AND parent_run_id IS NULL AND turn_index IS NOT NULL ORDER BY turn_index, started_at`,
		)
		.all(sessionId);
	const byTurn = new Map<number, TurnRunInfo>();
	for (const row of rows) {
		const turnIndex = Number(row.turn_index);
		if (!Number.isInteger(turnIndex)) continue;
		const status = String(row.status);
		byTurn.set(turnIndex, {
			turnIndex,
			status: status === "running" ? "running" : ENDED.has(status) ? (status as TurnStatus) : "failed",
			costUsd: Number(row.cost_usd) || 0,
			startedAt: String(row.started_at),
			endedAt: row.ended_at === null || row.ended_at === undefined ? null : String(row.ended_at),
			model: modelId(row.model_final),
			error: errorMessage(row.error_json),
		});
	}
	return [...byTurn.values()];
}
