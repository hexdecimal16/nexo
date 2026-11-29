import { NexoError } from "@nexo/telemetry";

const EPSILON = 1e-9;

function assertAmount(method: string, name: string, value: number): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new NexoError({
			code: "INTERNAL",
			message: `RunBudget.${method} received an invalid ${name}: ${value}`,
			context: { method, argument: name, value },
		});
	}
}

/** USD budget of one run. Amounts must be finite and >= 0, otherwise INTERNAL is thrown. Child runs reserve from it and settle their actual spend back into it. */
export class RunBudget {
	readonly limitUsd: number;
	private spent = 0;
	private reserved = 0;

	constructor(limitUsd: number) {
		if (!Number.isFinite(limitUsd) || limitUsd < 0) {
			throw new NexoError({
				code: "CONFIG_INVALID",
				message: `Run budget limit must be a finite number >= 0, got ${limitUsd}`,
				hint: "Set budgets.perRunUsd to a non-negative number in your nexo config",
				context: { limitUsd },
			});
		}
		this.limitUsd = limitUsd;
	}

	get spentUsd(): number {
		return this.spent;
	}

	get reservedUsd(): number {
		return this.reserved;
	}

	remainingUsd(): number {
		return Math.max(0, this.limitUsd - this.spent - this.reserved);
	}

	remainingFraction(): number {
		return this.limitUsd <= 0 ? 0 : this.remainingUsd() / this.limitUsd;
	}

	canAfford(usd: number): boolean {
		return !this.isExhausted() && usd <= this.remainingUsd() + EPSILON;
	}

	charge(usd: number): void {
		assertAmount("charge", "usd", usd);
		this.spent += usd;
	}

	tryReserve(usd: number): boolean {
		assertAmount("tryReserve", "usd", usd);
		if (usd <= 0 || !this.canAfford(usd)) return false;
		this.reserved += usd;
		return true;
	}

	settleReservation(reservedUsd: number, actualUsd: number): void {
		assertAmount("settleReservation", "reservedUsd", reservedUsd);
		// The reservation is freed before the actual amount is checked, so a bad actual never leaks reserved budget.
		this.reserved = Math.max(0, this.reserved - reservedUsd);
		assertAmount("settleReservation", "actualUsd", actualUsd);
		this.spent += actualUsd;
	}

	isExhausted(): boolean {
		return this.remainingUsd() <= EPSILON;
	}
}

export function budgetLine(budget: RunBudget): string {
	return `Budget: $${budget.remainingUsd().toFixed(4)} of $${budget.limitUsd.toFixed(2)} remaining`;
}

/** Share of a run's budget at or below which the agent's requests carry the budget line. */
export const LOW_BUDGET_SHARE = 0.25;

/**
 * The budget line for the agent's next request, or null while more than LOW_BUDGET_SHARE of the budget is left.
 * A line on every request made models plan around budget with nothing spent: kiro-p reports no cost, so its line
 * stayed at 100% for the whole run and models still called the $1.00 turn budget tight.
 */
export function lowBudgetLine(budget: RunBudget): string | null {
	return budget.remainingFraction() > LOW_BUDGET_SHARE ? null : budgetLine(budget);
}
