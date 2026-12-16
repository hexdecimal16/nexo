import type { Db } from "./db.ts";

/** One side of a memory's holdout comparison. */
export interface HoldoutSide {
	runs: number;
	/** Mean first-round judge score of those runs; null without runs. */
	meanScore: number | null;
}

export interface MemoryHoldoutRow {
	memoryId: string;
	/** Runs whose retrieval chose the memory and showed it. */
	shown: HoldoutSide;
	/** Runs whose retrieval chose the memory and withheld it. */
	withheld: HoldoutSide;
	/** Shown minus withheld mean score; null unless both sides have runs. */
	diff: number | null;
}

const HOLDOUT_SQL = `
	WITH reads AS (
		SELECT run_id, attrs_json FROM spans
		WHERE kind = 'memory_read' AND status = 'ok' AND json_extract(attrs_json, '$.holdout') > 0
	),
	exposures AS (
		SELECT r.run_id, json_extract(j.value, '$.id') AS memory_id, 1 AS shown FROM reads r, json_each(r.attrs_json, '$.selected') j
		UNION ALL
		SELECT r.run_id, j.value AS memory_id, 0 AS shown FROM reads r, json_each(r.attrs_json, '$.withheld') j
	),
	judged AS (
		SELECT run_id, AVG(value) AS value FROM scores
		WHERE scorer_kind = 'judge' AND status = 'ok' AND round = 0 AND value IS NOT NULL
		GROUP BY run_id
	)
	SELECT e.memory_id AS memoryId, e.shown AS shown, COUNT(*) AS runs, AVG(j.value) AS meanScore
	FROM exposures e JOIN judged j ON j.run_id = e.run_id
	GROUP BY e.memory_id, e.shown`;

/**
 * Mean first-round judge score of the runs that saw each memory and of the runs that had it withheld, from `memory_read`
 * spans recorded while `memory.holdout` was above 0. Runs retrieved with the holdout off are left out, so both sides come
 * from the same period. Only round 0 counts, because later rounds score an escalated continuation. Lowest difference
 * first: those memories did worst when shown. Rows without both sides come last.
 */
export function memoryHoldoutStats(db: Db): MemoryHoldoutRow[] {
	const rows = db.prepare(HOLDOUT_SQL).all() as { memoryId: string; shown: number; runs: number; meanScore: number }[];
	const byId = new Map<string, MemoryHoldoutRow>();
	for (const r of rows) {
		let row = byId.get(r.memoryId);
		if (!row) {
			row = { memoryId: r.memoryId, shown: { runs: 0, meanScore: null }, withheld: { runs: 0, meanScore: null }, diff: null };
			byId.set(r.memoryId, row);
		}
		row[r.shown === 1 ? "shown" : "withheld"] = { runs: Number(r.runs), meanScore: r.meanScore };
	}
	const out = [...byId.values()];
	for (const row of out) {
		if (row.shown.meanScore !== null && row.withheld.meanScore !== null) row.diff = row.shown.meanScore - row.withheld.meanScore;
	}
	return out.sort((a, b) => {
		if (a.diff === null || b.diff === null) return a.diff === b.diff ? a.memoryId.localeCompare(b.memoryId) : a.diff === null ? 1 : -1;
		return a.diff - b.diff || a.memoryId.localeCompare(b.memoryId);
	});
}
