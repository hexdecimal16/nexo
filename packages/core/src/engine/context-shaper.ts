import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { lowBudgetLine, type RunBudget } from "../cost/budget.ts";
import { clearFirstToolResults, countToolResults, limitImages } from "./context-trim.ts";
import { capNoticeLine } from "./loop-guard.ts";
import { foreignToolCallsAsText, withBudgetLine } from "./messages.ts";

/** Tool results that stay in full when a request near the context window clears older ones. */
const KEEP_RECENT_TOOL_RESULTS = 4;
/**
 * Once outputs were cleared, more are cleared only after this many new ones have built up. Between two clears the
 * request's earlier messages stay byte-identical, which a prompt cache and a kept CLI session both need.
 */
const CLEAR_BATCH = 8;

export interface ContextTrim {
	cleared: number;
	tokensBefore: number;
	tokensAfter: number;
}

export interface ContextShaperDeps {
	/** Estimated input tokens of a request with these messages (system prompt and tool definitions included). */
	estimateTokens: (messages: readonly AgentMessage[]) => number;
	/** Share of the target's context window above which old tool outputs are cleared (`session.compactAt`). */
	compactAt: number;
	/** The model the next request goes to (S2 after an escalation). */
	target: () => Model<Api>;
	budget: RunBudget;
	/** Called when a request clears more tool outputs than any earlier one. */
	onTrim: (trim: ContextTrim) => void;
	/** The run's tool calls so far against its cap (the loop guard), for the cap notice. */
	toolCalls?: () => { used: number; cap: number; canExtend: boolean };
	/** `loop.capNoticeShare`: share of the cap left at which the notice is shown; 0 or absent never shows it. */
	capNoticeShare?: number;
}

/**
 * Rewrites the messages of each request in a run (pi's `transformContext`); the agent's own history is left as it is.
 * In order: clears old tool outputs once the request nears the context window (compaction runs only before a turn's
 * first request, so this is the mid-turn relief), drops old images, sends other models' tool calls as text to a Google
 * target, adds the budget line once the budget runs low, and the tool-call count once the cap is near (`loop.capNoticeShare`).
 */
export class ContextShaper {
	private readonly deps: ContextShaperDeps;
	/** How many of the run's first tool results are cleared in every request from now on. */
	private clearedThrough = 0;
	private lastCleared = 0;

	constructor(deps: ContextShaperDeps) {
		this.deps = deps;
	}

	shape(messages: AgentMessage[]): AgentMessage[] {
		const { estimateTokens, compactAt, target, budget, onTrim } = this.deps;
		// What was cleared stays cleared, and the line moves in steps: a line that moved with every new tool result would
		// change an old message in every request.
		let trimmed = clearFirstToolResults(messages, this.clearedThrough);
		const window = target().contextWindow;
		const tokens = estimateTokens(trimmed.messages);
		if (tokens > compactAt * window) {
			const through = countToolResults(messages) - KEEP_RECENT_TOOL_RESULTS;
			const urgent = tokens > ((compactAt + 1) / 2) * window;
			if (through > this.clearedThrough && (this.clearedThrough === 0 || urgent || through - this.clearedThrough >= CLEAR_BATCH)) {
				this.clearedThrough = through;
				trimmed = clearFirstToolResults(messages, through);
				if (trimmed.cleared > this.lastCleared) {
					onTrim({ cleared: trimmed.cleared, tokensBefore: estimateTokens(messages), tokensAfter: estimateTokens(trimmed.messages) });
					this.lastCleared = trimmed.cleared;
				}
			}
		}
		let current = trimmed.messages;
		current = limitImages(current).messages;
		current = foreignToolCallsAsText(current, target());
		const note = lowBudgetLine(budget);
		if (note) current = withBudgetLine(current, note);
		const calls = this.deps.toolCalls?.();
		const capNote = calls ? capNoticeLine(calls.used, calls.cap, calls.canExtend, this.deps.capNoticeShare ?? 0) : null;
		return capNote ? withBudgetLine(current, capNote) : current;
	}
}
