import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { NexoConfig } from "../config/schema.ts";
import type { RunBudget } from "../cost/budget.ts";
import { usageCredits } from "../cost/credits.ts";
import { type PricedUsage, priceUsage } from "../cost/pricing.ts";

/** One priced model call, as reported in the `llm_end` event. */
export interface ChargedCall {
	costUsd: number;
	costUnknown: boolean;
	tokensIn: number;
	tokensOut: number;
	/** Plan credits the call was billed (Kiro); absent when the provider reports none. */
	credits?: number;
}

export interface RunCostDeps {
	budget: RunBudget;
	overrides: NexoConfig["pricingOverrides"];
	/** Writes spend to the spend ledgers (the root run, its session, the day and the month). */
	ledger: (usd: number) => void;
	/** Called after each model call `chargeCall` charged. */
	onCharged?: (call: ChargedCall) => void;
}

/**
 * The cost and token totals of one run. Its own model calls go to the budget and the ledgers; subagents report their
 * totals with `addChild` (they charged the ledgers themselves); approver spend is audited apart and never budgeted.
 */
export class RunCost {
	private readonly deps: RunCostDeps;
	private own = 0;
	private child = 0;
	private approval = 0;
	private unknown = false;
	private inTokens = 0;
	private outTokens = 0;
	private creditTotal = 0;

	constructor(deps: RunCostDeps) {
		this.deps = deps;
	}

	/** Own and subagent spend; the run's `costUsd`. */
	get totalUsd(): number {
		return this.own + this.child;
	}

	/** Approver spend of this run and its subagents. */
	get approvalUsd(): number {
		return this.approval;
	}

	/** True when any charged call had no price. */
	get costUnknown(): boolean {
		return this.unknown;
	}

	/** Input tokens of the run's own model calls, cache reads and writes included. */
	get tokensIn(): number {
		return this.inTokens;
	}

	get tokensOut(): number {
		return this.outTokens;
	}

	/** Plan credits billed for this run's model calls and its subagents' (providers that bill in credits, such as Kiro). */
	get credits(): number {
		return this.creditTotal;
	}

	/** Charges one model call of this run to its budget, its own cost, its token totals and the spend ledgers. */
	chargeCall(model: Model<Api>, msg: AssistantMessage): PricedUsage {
		const priced = priceUsage(model, msg.usage, this.deps.overrides);
		this.deps.budget.charge(priced.costUsd);
		this.deps.ledger(priced.costUsd);
		this.own += priced.costUsd;
		this.unknown ||= priced.costUnknown;
		const tokensIn = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
		this.inTokens += tokensIn;
		this.outTokens += msg.usage.output;
		const credits = usageCredits(msg.usage);
		this.creditTotal += credits;
		this.deps.onCharged?.({ costUsd: priced.costUsd, costUnknown: priced.costUnknown, tokensIn, tokensOut: msg.usage.output, ...(credits > 0 ? { credits } : {}) });
		return priced;
	}

	/** Spend a call settled against the budget itself (the memory query embedding): own cost and the ledgers only. */
	chargeSettled(usd: number, unknown: boolean): void {
		this.deps.ledger(usd);
		this.own += usd;
		this.unknown ||= unknown;
	}

	/** A subagent's totals: `usd` was already charged to the ledgers by the subagent. */
	addChild(usd: number, unknown: boolean, approvalUsd = 0, credits = 0): void {
		this.child += usd;
		this.creditTotal += credits;
		this.approval += approvalUsd;
		this.unknown ||= unknown;
	}

	/** Prices one approver call; recorded for audit, never part of the budget, the run's cost or the ledgers. */
	chargeApproval(model: Model<Api>, msg: AssistantMessage): PricedUsage {
		const priced = priceUsage(model, msg.usage, this.deps.overrides);
		this.approval += priced.costUsd;
		return priced;
	}
}
