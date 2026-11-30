import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type Effort,
	type EscalationBlock,
	ESCALATION_BLOCK_REASONS,
	type EscalationSignal,
	type EscalationTrigger,
	escalationBlock,
	isModelAllowed,
	type ResolvedModel,
	type RouterPolicy,
	TriggerMonitor,
} from "@nexo/router";
import type { Skill } from "@nexo/skills";
import type { Logger } from "@nexo/telemetry";
import type { RunBudget } from "../cost/budget.ts";
import { contentText } from "./messages.ts";
import type { Recorder } from "./recorder.ts";
import type { EngineEnv, EngineEvent } from "./run.ts";

/** The model a run's requests go to, and how it was chosen. */
export interface ActiveModel {
	model: Model<Api>;
	resolved: ResolvedModel;
}

export interface EscalationDeps {
	env: EngineEnv;
	recorder: Recorder;
	/** The run span; escalation spans hang under it. */
	rootSpan: string;
	runId: string;
	depth: number;
	logger: Logger;
	budget: RunBudget;
	policy: RouterPolicy;
	skill: Skill | undefined;
	/** The model the run starts on; its `source` and `effortSource` say whether the user chose them. */
	start: ActiveModel;
	/** The S2 model an escalation switches to. */
	target: Model<Api>;
	/** Estimated cost of one S2 request at the run's current context size; 0 when S2 is unpriced. */
	s2RequestUsd: () => number;
	emit: (event: EngineEvent) => void;
}

/**
 * System 1 -> System 2 escalation of one run (spec §7.2): watches the mid-run triggers, decides whether an escalation
 * may happen, and switches the run to S2. Every trigger is recorded as an `escalation` span, applied or suppressed.
 */
export class Escalation {
	private readonly deps: EscalationDeps;
	private readonly monitor: TriggerMonitor;
	/** Suppressed triggers already recorded, by trigger and reason, so a tool error that re-fires one is not recorded again. */
	private readonly blockedOnce = new Set<string>();
	private current: ActiveModel;
	private applied = 0;
	/** Every model that generated part of the run (S1, and S2 after an escalation), for the judge's same-family check. */
	private readonly used = new Map<string, { provider: string; id: string }>();

	constructor(deps: EscalationDeps) {
		this.deps = deps;
		this.monitor = new TriggerMonitor(deps.policy);
		this.current = deps.start;
		this.addUsed(deps.start.model);
	}

	get active(): ActiveModel {
		return this.current;
	}

	/** Escalations that took effect. */
	get count(): number {
		return this.applied;
	}

	generators(): { provider: string; id: string }[] {
		return [...this.used.values()];
	}

	/** pi's `prepareRequest`: the active model and effort when the request was built for another model, else nothing. */
	requestOverride(requestModel: Model<Api>): { model: Model<Api>; thinkingLevel: Effort } | undefined {
		const { model, resolved } = this.current;
		if (requestModel.provider === model.provider && requestModel.id === model.id) return undefined;
		return { model, thinkingLevel: resolved.effort };
	}

	/** Puts the run back on `active`: an S2 continuation that failed keeps the answer, and the model, from before it. */
	restore(active: ActiveModel): void {
		this.current = active;
	}

	/** Why an escalation for `trigger` may not happen now, or null when it may. Reserved budget counts as spent. */
	block(trigger?: EscalationTrigger): EscalationBlock | null {
		const { env, budget, skill, start, target } = this.deps;
		const { config } = env.deps;
		const perS2Request = this.deps.s2RequestUsd();
		return escalationBlock({
			escalations: this.applied,
			maxEscalations: config.router.maxEscalations,
			spentFraction: 1 - budget.remainingFraction(),
			cutoff: config.budgets.escalationCutoff,
			skillAllows: skill?.meta.escalate ?? true,
			modelAllowed: isModelAllowed("s2", skill?.meta.modelAllowed ?? ["s1", "s2"], { s1: config.models.s1, s2: config.models.s2 }),
			// judge_low only: when the escalation target is the model and effort the run already uses (S1 and S2 configured
			// the same, or the run is already on S2), the continuation would re-run the same model on the judge's opinion
			// alone. A failing deterministic scorer or self-check still gets its continuation.
			sameModel:
				trigger === "judge_low" &&
				this.current.model.provider === target.provider &&
				this.current.model.id === target.id &&
				this.current.resolved.effort === this.targetEffort(),
			userPinned: start.resolved.source === "user",
			// Unpriced S2 (estimate 0): the headroom check is skipped and the cutoff alone applies.
			...(perS2Request > 0 ? { s2CallsAffordable: budget.remainingUsd() / perS2Request } : {}),
		});
	}

	/**
	 * Applies or records one escalation and returns its span when it took effect, else null. An applied end-of-run
	 * escalation's span is left open for the caller, which finishes it once the continuation has run.
	 */
	escalate(signal: EscalationSignal, phase: "mid_run" | "end_of_run"): string | null {
		const { recorder, rootSpan, runId, depth, logger, start, target, emit } = this.deps;
		const { redact } = this.deps.env.deps;
		if (phase === "mid_run" && this.current.resolved.role === "s2") return null;
		const from = `${this.current.model.provider}/${this.current.model.id}`;
		const blockedBy = this.block(signal.trigger);
		if (blockedBy) {
			const key = `${signal.trigger}:${blockedBy}`;
			if (this.blockedOnce.has(key)) return null;
			this.blockedOnce.add(key);
		} else {
			const userEffort = start.resolved.effortSource === "user";
			this.current = {
				model: target,
				resolved: { provider: target.provider, id: target.id, role: "s2", effort: this.targetEffort(), source: "router", effortSource: userEffort ? "user" : "router" },
			};
			this.addUsed(target);
			this.applied++;
		}
		const { model, resolved } = this.current;
		const to = `${model.provider}/${model.id}`;
		const span = recorder.start({
			kind: "escalation",
			name: signal.trigger,
			parentSpanId: rootSpan,
			model: model.id,
			provider: model.provider,
			tier: resolved.role ?? "custom",
			effort: resolved.effort,
			modelSource: resolved.source,
			attrs: {
				trigger: signal.trigger,
				reason: signal.reason,
				phase,
				applied: blockedBy === null,
				blockedBy,
				blockedReason: blockedBy ? ESCALATION_BLOCK_REASONS[blockedBy] : null,
				from,
				to,
			},
		});
		if (blockedBy !== null || phase === "mid_run") recorder.finish(span, { status: "ok" });
		emit({
			type: "escalation",
			runId,
			depth,
			trigger: signal.trigger,
			reason: redact(signal.reason),
			phase,
			applied: blockedBy === null,
			blockedBy,
			model: to,
			effort: resolved.effort,
		});
		logger.info(blockedBy ? "escalation suppressed" : "escalated to s2", {
			trigger: signal.trigger,
			reason: signal.reason,
			blocked_by: blockedBy,
			...(blockedBy ? { blocked_reason: ESCALATION_BLOCK_REASONS[blockedBy] } : {}),
		});
		return blockedBy === null ? span : null;
	}

	/** `load_skill` loaded a skill; one that sets `nexo-model: s2` is a mid-run trigger. */
	onSkillLoaded(skill: Skill): void {
		const hint = this.monitor.skillLoaded(skill.name, skill.meta.model);
		if (hint) this.escalate(hint, "mid_run");
	}

	/** The mid-run triggers pi's events feed: consecutive tool errors and stagnant turns. */
	onAgentEvent(event: AgentEvent): void {
		if (event.type === "tool_execution_end") {
			const failures = this.monitor.toolResult(event.isError);
			if (failures) this.escalate(failures, "mid_run");
		} else if (event.type === "turn_end") {
			const calls = event.message.role === "assistant" ? (event.message as AssistantMessage).content : [];
			const argsOf = (id: string) => {
				const call = calls.find((b) => b.type === "toolCall" && b.id === id);
				return JSON.stringify(call?.type === "toolCall" ? call.arguments : null);
			};
			const stagnation = this.monitor.turnEnd(event.toolResults.map((r) => `${r.toolName}\u0000${argsOf(r.toolCallId)}\u0000${contentText(r.content)}`));
			if (stagnation) this.escalate(stagnation, "mid_run");
		}
	}

	/** The effort an escalation switches to: the user's, else the S2 role's, else the run's starting effort; clamped to S2. */
	private targetEffort(): Effort {
		const { env, start, target } = this.deps;
		const s2Effort = env.deps.config.models.s2.effort;
		return env.registry.clampEffort(target, start.resolved.effortSource === "user" ? start.resolved.effort : (s2Effort ?? start.resolved.effort));
	}

	private addUsed(model: Model<Api>): void {
		this.used.set(`${model.provider}/${model.id}`, { provider: model.provider, id: model.id });
	}
}
