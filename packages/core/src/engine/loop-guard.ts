/** JSON with object keys sorted at every level, so the same arguments in another key order compare equal. */
export function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
	);
}

/** `config.loop`: 0 turns a limit off. */
export interface LoopLimits {
	maxToolCalls: number;
	repeatLimit: number;
}

/** A tool call the guard blocked. */
export interface LoopBlock {
	/** What the model sees as the call's result. */
	reason: string;
	/** True when the run ends after this tool batch. */
	terminate: boolean;
	/** The `loop_guard` event to emit; absent when this block was already reported. */
	event?: { kind: "repeat" | "max_tool_calls"; count: number; limit: number };
}

/**
 * The loop guard of one run. It blocks a call repeated with identical arguments more than `repeatLimit` times in a row,
 * and every call past `maxToolCalls`. Past the cap the agent gets one model reply to report; a tool call from a later
 * reply ends the run, and `limitHit` turns true.
 */
export class LoopGuard {
	private readonly limits: LoopLimits;
	private calls = 0;
	private lastSignature = "";
	private repeats = 0;
	/** The completed model calls when the cap was first passed; tool calls from a later model reply end the run. */
	private capWarnedAt: number | null = null;
	private hit = false;

	constructor(limits: LoopLimits) {
		this.limits = limits;
	}

	/** True once the run kept calling tools after it was asked to report. */
	get limitHit(): boolean {
		return this.hit;
	}

	/** Checks one tool call; `completedCalls` counts the run's model calls that ended without an error. Null lets it run. */
	check(toolName: string, args: unknown, completedCalls: number): LoopBlock | null {
		const { maxToolCalls, repeatLimit } = this.limits;
		this.calls++;
		if (maxToolCalls > 0 && this.calls > maxToolCalls) {
			if (this.capWarnedAt !== null && completedCalls !== this.capWarnedAt) {
				this.hit = true;
				return { reason: `LOOP_LIMIT: the run kept calling tools after passing loop.maxToolCalls (${maxToolCalls}); it ends here.`, terminate: true };
			}
			const firstWarning = this.capWarnedAt === null;
			if (firstWarning) this.capWarnedAt = completedCalls;
			return {
				reason: `LOOP_LIMIT: this run made ${maxToolCalls} tool calls (loop.maxToolCalls). Do not call more tools: reply now with what you have done, what you verified and what remains.`,
				terminate: false,
				...(firstWarning ? { event: { kind: "max_tool_calls" as const, count: this.calls - 1, limit: maxToolCalls } } : {}),
			};
		}
		const signature = `${toolName}:${stableJson(args)}`;
		this.repeats = signature === this.lastSignature ? this.repeats + 1 : 1;
		this.lastSignature = signature;
		if (repeatLimit > 0 && this.repeats > repeatLimit) {
			return {
				reason: `LOOP_REPEAT: ${toolName} was called ${this.repeats} times in a row with identical arguments (loop.repeatLimit ${repeatLimit}). Change your approach or report the blocker.`,
				terminate: false,
				event: { kind: "repeat", count: this.repeats, limit: repeatLimit },
			};
		}
		return null;
	}
}
