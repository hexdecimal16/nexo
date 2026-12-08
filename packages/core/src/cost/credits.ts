import type { Usage } from "@earendil-works/pi-ai";

/**
 * Providers that bill in plan credits instead of tokens (Kiro) report them here: pi's `Usage` has no field for them, so
 * the provider sets `credits` on the usage object and the engine reads it back with `usageCredits`.
 */
export type CreditUsage = Usage & { credits?: number };

/** The plan credits a model call reported; 0 when the provider reports none. */
export function usageCredits(usage: Usage): number {
	const credits = (usage as CreditUsage).credits;
	return typeof credits === "number" && Number.isFinite(credits) && credits > 0 ? credits : 0;
}
