import type { BeforeToolCallContext, BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { bashSegments, isReadOnlyCommand, matchesSessionRule } from "@nexo/tools";
import type { ApprovalVerdict, createApprovalClassifier } from "../approval/classifier.ts";
import { toolErrorText } from "./errors.ts";
import { stableJson } from "./loop-guard.ts";
import type { EngineEnv, RunApprovals } from "./run.ts";

/** Approver calls that may be started ahead of their tool call at once (one assistant message with many calls). */
const APPROVAL_PREFETCH_MAX = 6;

export type ApprovalClassify = ReturnType<typeof createApprovalClassifier>;

export interface ApprovalGateDeps {
	env: EngineEnv;
	/** Session rules and auto mode in force; null for a rollout. */
	approvals: RunApprovals | null;
	/** The approver, in auto mode only. */
	classify: ApprovalClassify | null;
	/** Names the run on approval prompts (subagents). */
	label?: string;
	/** Called for a call the approver or allow-all approved. */
	onAutoApproved: (call: { toolCallId: string; toolName: string; reason: string }) => void;
}

/**
 * Authorizes one run's tool calls through the tool policy, session rules, the approver and the user's prompt, and
 * remembers who approved each call.
 *
 * pi authorizes the tool calls of one assistant message one after another, so a message with several calls would wait
 * for one approver call per tool in sequence. While the first is being authorized, the approver is started for the
 * rest that will need it; each call's own authorization then picks its verdict up. A verdict nobody collects is only a
 * wasted approver call.
 */
export class ApprovalGate {
	private readonly deps: ApprovalGateDeps;
	/** Tool calls whose authorization has begun; no verdict is prefetched for them. */
	private readonly started = new Set<string>();
	/** Approver verdicts started ahead of their call, by tool call id, with the arguments they judged. */
	private readonly early = new Map<string, { signature: string; verdict: Promise<ApprovalVerdict> }>();
	private readonly by = new Map<string, string>();

	constructor(deps: ApprovalGateDeps) {
		this.deps = deps;
	}

	/** Marks a call as begun. Call it before any check that may block the call, so a blocked call gets no prefetched verdict. */
	noteStarted(toolCallId: string): void {
		this.started.add(toolCallId);
	}

	/** How an allowed call was approved (`config`, `session_rule`, `auto`, `user`, `allow_all`). */
	approvedBy(toolCallId: string): string | undefined {
		return this.by.get(toolCallId);
	}

	/** Undefined lets the call run; otherwise the call is blocked with the denial as its result. */
	async authorize(
		{ toolCall, args, assistantMessage }: Pick<BeforeToolCallContext, "toolCall" | "args" | "assistantMessage">,
		signal?: AbortSignal,
	): Promise<BeforeToolCallResult | undefined> {
		const { env, approvals, classify, label, onAutoApproved } = this.deps;
		this.prefetch(assistantMessage, signal);
		const auth = await env.policy.authorize(
			env.deps.prompter,
			toolCall.name,
			args,
			signal,
			label,
			approvals
				? {
						sessionRules: approvals.sessionRules,
						...(approvals.addSessionRule ? { addSessionRule: approvals.addSessionRule } : {}),
						...(classify
							? {
									classify: (name: string, a: unknown, s?: AbortSignal) => {
										const early = this.early.get(toolCall.id);
										this.early.delete(toolCall.id);
										// Only for the arguments it judged: validation may have changed them since.
										return early && early.signature === `${name}:${stableJson(a)}` ? early.verdict : classify(name, a, toolCall.id, s);
									},
								}
							: {}),
						allowAll: approvals.allowAll,
					}
				: undefined,
		);
		if (!auth.allowed) return { block: true, reason: toolErrorText(auth.error) };
		this.by.set(toolCall.id, auth.by);
		if (auth.by === "auto" || auth.by === "allow_all") onAutoApproved({ toolCallId: toolCall.id, toolName: toolCall.name, reason: auth.reason ?? "" });
		return undefined;
	}

	/** Starts the approver for the message's other calls that will ask; policy, session rules and read-only bash need none. */
	private prefetch(message: AssistantMessage, signal?: AbortSignal): void {
		const { env, approvals, classify } = this.deps;
		if (!classify || !approvals || approvals.allowAll) return;
		const rules = approvals.sessionRules();
		for (const block of message.content) {
			if (this.early.size >= APPROVAL_PREFETCH_MAX) return;
			if (block.type !== "toolCall" || this.started.has(block.id) || this.early.has(block.id)) continue;
			const args: unknown = block.arguments;
			if (env.policy.decide(block.name, args).action !== "ask") continue;
			if (rules.some((rule) => matchesSessionRule(rule, block.name, args))) continue;
			const command = block.name === "bash" && typeof block.arguments.command === "string" ? block.arguments.command : null;
			if (command !== null && isReadOnlyCommand(command)) continue;
			if (command !== null && bashSegments(env.policy.decide, command, rules, true)?.pending.length === 0) continue;
			this.early.set(block.id, { signature: `${block.name}:${stableJson(args)}`, verdict: classify(block.name, args, block.id, signal) });
		}
	}
}
