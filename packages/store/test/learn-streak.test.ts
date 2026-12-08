import { describe, expect, it } from "vitest";
import type { ErrorPayload } from "@nexo/telemetry";
import { claimLearnJob, completeLearnJob, enqueueLearnJob, failLearnJob, learnFailureStreak, openDb } from "../src/index.ts";

const at = (minute: number) => `2026-12-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
const budget: ErrorPayload = { code: "BUDGET_EXCEEDED", message: "needs $0.22, more than learning.perJobUsd ($0.15)", retryable: false, hint: "Set learning.perJobUsd to at least $0.22" };

/** Runs one learn job for `runId` to an end at `minute`: a success, or a failure with `error`. */
function finish(db: ReturnType<typeof openDb>, runId: string, minute: number, error?: ErrorPayload) {
	enqueueLearnJob(db, { runId, trigger: "run_end" }, at(minute));
	const job = claimLearnJob(db, "w", at(minute));
	if (!job) throw new Error("no job to claim");
	if (error) failLearnJob(db, job.id, "w", error, at(minute));
	else completeLearnJob(db, job.id, "w", at(minute));
}

describe("learnFailureStreak", () => {
	it("is null when nothing finished or the latest job succeeded", () => {
		const db = openDb(":memory:");
		expect(learnFailureStreak(db)).toBeNull();
		finish(db, "r1", 1, budget);
		finish(db, "r2", 2);
		expect(learnFailureStreak(db)).toBeNull();
	});

	it("counts the newest same-coded failures back to the last success or a different error", () => {
		const db = openDb(":memory:");
		finish(db, "r1", 1, budget);
		finish(db, "r2", 2);
		finish(db, "r3", 3, { ...budget, code: "PROVIDER_TIMEOUT" });
		finish(db, "r4", 4, budget);
		finish(db, "r5", 5, budget);
		finish(db, "r6", 6, budget);
		expect(learnFailureStreak(db)).toEqual({ count: 3, error: budget, since: at(4) });
	});

	it("ignores jobs that are still pending or running", () => {
		const db = openDb(":memory:");
		finish(db, "r1", 1, budget);
		enqueueLearnJob(db, { runId: "r2", trigger: "run_end" }, at(2));
		expect(learnFailureStreak(db)).toMatchObject({ count: 1 });
	});
});
