/** JSON with object keys sorted at every level, so the same arguments in another key order compare equal. */
export function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
	);
}

/** `config.loop`: 0 turns a limit off. The last three are optional so a guard without them behaves as before they existed. */
export interface LoopLimits {
	maxToolCalls: number;
	repeatLimit: number;
	/** Tool calls one extension adds to the cap. */
	extendBy?: number;
	/** Extensions a run may get. */
	maxExtensions?: number;
	/** Tool calls a stopped run may still make to clean up after itself. */
	cleanupCalls?: number;
}

/**
 * The tool-call line for the agent's next request once `share` of the cap or less is left, else null (share 0, or no
 * cap). The cap is a hard stop the agent cannot see otherwise, so near it the agent learns to keep finished work saved
 * instead of being cut off mid-change. It names the limit without asking the agent to stop early.
 */
export function capNoticeLine(used: number, cap: number, canExtend: boolean, share: number): string | null {
	if (share <= 0 || cap <= 0 || cap - used > share * cap) return null;
	return `Tool calls: ${used} of ${cap} used. At ${cap} the run ${canExtend ? "stops unless it is extended" : "stops"}, so keep finished work saved and be ready to report what is done and what remains.`;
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
 * and stops the run at its tool-call cap.
 *
 * At the cap (`atCap`) the caller may `extend()` the run (the user or the decision model said the work is progressing)
 * or `stop()` it; a cap nobody decided on stops. A stopped run is told so on the reply that hit the cap, then gets
 * `cleanupCalls` more calls to undo what it left behind (test data, temporary resources) and one model reply to
 * report. A tool call from a reply after that ends the run, and `limitHit` turns true.
 */
export class LoopGuard {
	private readonly limits: LoopLimits;
	private calls = 0;
	private lastSignature = "";
	private repeats = 0;
	/** The cap in force: `maxToolCalls` plus the extensions granted. */
	private cap: number;
	private extensionsUsed = 0;
	private stopped = false;
	/** The completed model calls when the stop was announced; every tool call of that reply gets the announcement. */
	private stopNoticeAt: number | null = null;
	private cleanupLeft = 0;
	/** The completed model calls when the run was last told to report; tool calls from a later model reply end the run. */
	private capWarnedAt: number | null = null;
	private hit = false;

	constructor(limits: LoopLimits) {
		this.limits = limits;
		this.cap = limits.maxToolCalls;
	}

	/** True once the run kept calling tools after it was asked to report. */
	get limitHit(): boolean {
		return this.hit;
	}

	/** Tool calls checked so far, blocked ones included. */
	get callCount(): number {
		return this.calls;
	}

	/** The cap in force, extensions included; 0 when the cap is off. */
	get limit(): number {
		return this.cap;
	}

	/** Extensions granted so far. */
	get extensions(): number {
		return this.extensionsUsed;
	}

	/** True when the next tool call would pass the cap and the run has not been stopped: the moment to extend or stop. */
	get atCap(): boolean {
		return this.cap > 0 && !this.stopped && this.calls >= this.cap;
	}

	/** Whether the run may still be extended. */
	get canExtend(): boolean {
		return (this.limits.extendBy ?? 0) > 0 && this.extensionsUsed < (this.limits.maxExtensions ?? 0);
	}

	/** Raises the cap by `extendBy`. Returns the new cap. */
	extend(): number {
		if (this.canExtend && !this.stopped) {
			this.cap += this.limits.extendBy ?? 0;
			this.extensionsUsed++;
		}
		return this.cap;
	}

	/** Stops the run at its cap: the next tool calls are answered with the stop notice. */
	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.cleanupLeft = this.limits.cleanupCalls ?? 0;
	}

	/** Checks one tool call; `completedCalls` counts the run's model calls that ended without an error. Null lets it run. */
	check(toolName: string, args: unknown, completedCalls: number): LoopBlock | null {
		const { repeatLimit } = this.limits;
		const cleanup = this.limits.cleanupCalls ?? 0;
		this.calls++;
		if (this.cap > 0 && this.calls > this.cap) {
			this.stop();
			// The reply that reached the cap: each of its calls past the cap is answered with the stop notice.
			if (this.stopNoticeAt === null || completedCalls === this.stopNoticeAt) {
				const first = this.stopNoticeAt === null;
				this.stopNoticeAt = completedCalls;
				// Without a cleanup allowance this notice is the request to report: a tool call from a later reply ends the run.
				if (cleanup === 0) this.capWarnedAt ??= completedCalls;
				return {
					reason:
						cleanup > 0
							? `LOOP_LIMIT: this run made ${this.cap} tool calls (loop.maxToolCalls). Start no new work. You may make up to ${cleanup} more tool calls, only to clean up what this run left behind (test data, temporary resources, sessions it opened); then reply with what you have done, what you verified and what remains.`
							: `LOOP_LIMIT: this run made ${this.cap} tool calls (loop.maxToolCalls). Do not call more tools: reply now with what you have done, what you verified and what remains.`,
					terminate: false,
					...(first ? { event: { kind: "max_tool_calls" as const, count: this.calls - 1, limit: this.cap } } : {}),
				};
			}
			if (this.cleanupLeft > 0) {
				// A cleanup call: it runs, still subject to the repeat limit below.
				this.cleanupLeft--;
			} else {
				if (this.capWarnedAt !== null && completedCalls !== this.capWarnedAt) {
					this.hit = true;
					return { reason: `LOOP_LIMIT: the run kept calling tools after passing loop.maxToolCalls (${this.cap}); it ends here.`, terminate: true };
				}
				this.capWarnedAt = completedCalls;
				return {
					reason: `LOOP_LIMIT: the cleanup allowance is used up. Do not call more tools: reply now with what you have done, what you verified and what remains.`,
					terminate: false,
				};
			}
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
