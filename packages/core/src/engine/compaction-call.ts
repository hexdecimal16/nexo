import { type Api, type AssistantMessage, type Model, normalizeContext } from "@earendil-works/pi-ai";
import { NexoError, toErrorPayload } from "@nexo/telemetry";
import type { RunBudget } from "../cost/budget.ts";
import { estimateCallCostUsd, type PricedUsage } from "../cost/pricing.ts";
import { classifyProviderError } from "./errors.ts";
import { assistantText } from "./messages.ts";
import type { Recorder } from "./recorder.ts";
import type { EngineEnv, EngineEvent } from "./run.ts";

export interface CompactionCallDeps {
	env: EngineEnv;
	recorder: Recorder;
	/** The run span; the compaction span hangs under it. */
	rootSpan: string;
	runId: string;
	depth: number;
	budget: RunBudget;
	/** Charges the call to the run (its budget, cost and the spend ledgers). */
	charge: (model: Model<Api>, msg: AssistantMessage) => PricedUsage;
	/** The hint of the run's BUDGET_EXCEEDED error, for a call the budget cannot cover. */
	budgetHint: () => string | undefined;
	emit: (event: EngineEvent) => void;
	signal?: AbortSignal;
}

/**
 * One completion by the `s1` model for a `prepareHistory` hook (`HistoryContext.summarize`), recorded as a `compaction`
 * span and charged to the run. Throws BUDGET_EXCEEDED when the budget cannot cover the estimate, a classified error
 * on provider errors, and INTERNAL on abort.
 */
export async function compactionCall(deps: CompactionCallDeps, req: { system: string; text: string }): Promise<string> {
	const { env, recorder, runId, depth, budget, emit } = deps;
	const { config, redact } = env.deps;
	const role = config.models.s1;
	const model = env.registry.get(role.provider, role.id);
	const effort = env.registry.clampEffort(model, role.effort ?? "off");
	const estimate = estimateCallCostUsd(model, config.pricingOverrides, req.system.length + req.text.length, config.budgets.estimateOutputTokens);
	if (!budget.canAfford(estimate)) {
		throw new NexoError({
			code: "BUDGET_EXCEEDED",
			message: `The run budget cannot cover the compaction call (estimated $${estimate.toFixed(4)}, $${budget.remainingUsd().toFixed(4)} left)`,
			hint: deps.budgetHint(),
		});
	}
	const span = recorder.start({
		kind: "compaction",
		name: model.id,
		parentSpanId: deps.rootSpan,
		model: model.id,
		provider: model.provider,
		tier: "s1",
		effort,
		modelSource: "default",
	});
	emit({ type: "compaction_start", runId, depth });
	let costUsd = 0;
	let ok = false;
	try {
		const context = normalizeContext({ systemPrompt: req.system, messages: [{ role: "user", content: req.text, timestamp: env.now().getTime() }] });
		const stream = await env.streamFn(model, context, { reasoning: effort === "off" ? undefined : effort, signal: deps.signal });
		const msg = await stream.result();
		const priced = deps.charge(model, msg);
		costUsd = priced.costUsd;
		const summary = assistantText(msg);
		const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
		recorder.finish(span, {
			status: failed ? "error" : "ok",
			tokensIn: msg.usage.input,
			tokensOut: msg.usage.output,
			cacheRead: msg.usage.cacheRead,
			cacheWrite: msg.usage.cacheWrite,
			costUsd: priced.costUsd,
			costUnknown: priced.costUnknown,
			attrs: { stopReason: msg.stopReason, errorMessage: msg.errorMessage, summary: redact(summary) },
		});
		if (msg.stopReason === "aborted") throw new NexoError({ code: "INTERNAL", message: "The compaction call was aborted" });
		if (failed) throw classifyProviderError(msg.errorMessage ?? "Provider error");
		ok = true;
		return summary;
	} catch (caught) {
		if (recorder.get(span)?.status === "running") recorder.finish(span, { status: "error", attrs: { error: redact(toErrorPayload(caught)) } });
		throw caught;
	} finally {
		emit({ type: "compaction_end", runId, depth, ok, costUsd });
	}
}
