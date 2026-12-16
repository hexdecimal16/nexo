import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { type Api, type ImageContent, isContextOverflow, type Message, type Model, type Models } from "@earendil-works/pi-ai";
import {
	createModelRegistry,
	type Effort,
	type EscalationBlock,
	type EscalationSignal,
	type EscalationTrigger,
	endOfRunSignals,
	type ModelRegistry,
	type ResolvedModel,
} from "@nexo/router";
import type { McpHub } from "@nexo/mcp";
import { renderTrajectory } from "@nexo/scorers";
import { formatSkillIndex, type SkillCatalog } from "@nexo/skills";
import {
	type Db,
	enqueueLearnJob,
	getActiveArtifact,
	insertRun,
	isPidAlive,
	listPlaybookItems,
	listSpans,
	newId,
	type NexoPaths,
	recoverCrashedRuns,
	RunDir,
	type RunJson,
	type RunStatus,
	type ScoreRow,
	type ScorerKind,
	type ScoreStatus,
	type TaskGraphRecord,
	updateRun,
} from "@nexo/store";
import { type ErrorPayload, type Logger, NexoError, type Redactor, toErrorPayload } from "@nexo/telemetry";
import { type ChangeTracker, createChangeTracker, createPolicy, FileLeases, type Prompter, type SessionRule, type ToolPolicy } from "@nexo/tools";
import { createApprovalClassifier } from "../approval/classifier.ts";
import type { NexoConfig } from "../config/schema.ts";
import { createDecider } from "../decision/decider.ts";
import { TOOL_CAP_CHOICES, TOOL_CAP_QUESTION, TOOL_CAP_RULES, toolCapEvidence } from "../decision/rules.ts";
import { type BudgetLimit, budgetExhaustedError, checkAdmission, recordSpend, runBudgetLimit } from "../cost/admission.ts";
import { RunBudget } from "../cost/budget.ts";
import { estimateCallCostUsd } from "../cost/pricing.ts";
import { answerPathProblems, answerPathsPrompt } from "./answer-paths.ts";
import { type ApprovalClassify, ApprovalGate } from "./approval-gate.ts";
import { compactionCall } from "./compaction-call.ts";
import { ContextShaper } from "./context-shaper.ts";
import {
	classifyProviderError,
	contextOverflowError,
	AUTH_RETRIES,
	FORMAT_RETRIES,
	isAuthFailure,
	isFormatFailure,
	isRetryableProviderMessage,
	isStallFailure,
	STALL_RETRIES,
	providerRetryDelayMs,
	withinRetryLimits,
} from "./errors.ts";
import { type ActiveModel, Escalation } from "./escalation.ts";
import { LoopGuard } from "./loop-guard.ts";
import { assistantText, estimatePromptChars, lastAssistant } from "./messages.ts";
import { renderSystemPrompt } from "./prompts.ts";
import { loadProjectInstructions } from "../session/project-instructions.ts";
import { renderForSummary } from "../session/transcript.ts";
import { gitProjectRoot, projectScope } from "../session/project-root.ts";
import { environmentBlock } from "./environment.ts";
import { AGY_P_PROVIDER, AGY_P_REUSE_META } from "../providers/agy-p.ts";
import { CODEX_P_PROVIDER, CODEX_P_REUSE_META } from "../providers/codex-p.ts";
import { KIRO_P_PROVIDER, KIRO_P_REUSE_META } from "../providers/kiro-p.ts";
import { type ApiKeyResolver, createGatedStreamFn } from "./provider-gate.ts";
import { Recorder } from "./recorder.ts";
import { RunCost } from "./run-cost.ts";
import { type ArtifactSource, type RunArtifacts, type RunModels, resolveRunModels, resolveSharedWorkspace, skillVersion, snapshotArtifacts } from "./run-setup.ts";
import { buildRunTools } from "./run-tools.ts";
import { RunTrace, saveImages } from "./run-trace.ts";
import { Steering } from "./steering.ts";
import type { ChargedCallDeps } from "../learn/caller.ts";
import { activePlaybook, emptyMemoryContext, playbookSection, retrieveRunMemories, type RunMemoryContext, skillAppendix } from "../learn/context.ts";
import { checkRetryPrompt, continuationPrompt, scoredInstruction } from "../scoring/continuation.ts";
import { planScoring, runScoringRound, runSelfCheck, type ScoringDeps, snapshotPlanProtected, summarizeSpans } from "../scoring/runner.ts";
import { judgeFamilyWarnings } from "../scoring/sources.ts";

export { TOOL_END_PREVIEW_CHARS } from "./run-trace.ts";

export interface EngineDeps {
	config: NexoConfig;
	configHash: string;
	paths: NexoPaths;
	db: Db;
	models: Models;
	logger: Logger;
	redact: Redactor;
	prompter: Prompter;
	skills: SkillCatalog;
	now?: () => Date;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	onEvent?: (event: EngineEvent) => void;
	/** API key per provider for model requests (settings: environment variable, then credentials file). */
	resolveApiKey?: ApiKeyResolver;
	/** The process's MCP servers; every run gets their tools. The caller closes it. */
	mcp?: McpHub;
	/** fetch for the web_search providers; tests pass a fake. */
	fetch?: typeof fetch;
}

/**
 * Live progress of a run tree. Payloads are redacted except `text_delta.delta` and `thinking_delta.delta`, which are raw: a secret can be split across
 * deltas, so a consumer redacts the accumulated text. `depth` is 0 for the root run and grows by one per subagent level. */
export type EngineEvent =
	| {
			type: "run_start";
			runId: string;
			parentRunId: string | null;
			instruction: string;
			depth: number;
			/** The spawn task id, set for subagents. */
			taskId?: string;
			/** `provider/id` and effort the run starts on. */
			model: string;
			effort: Effort;
	  }
	| { type: "text_delta"; runId: string; depth: number; delta: string }
	/** A chunk of the model's reasoning, streamed before or between its text and tool calls. Providers that hide reasoning send none. */
	| { type: "thinking_delta"; runId: string; depth: number; delta: string }
	/** A message steered into the running turn reached the model's context. */
	| { type: "steer_injected"; runId: string; depth: number; text: string }
	| { type: "tool_start"; runId: string; depth: number; toolName: string; toolCallId: string; args: unknown }
	| { type: "tool_end"; runId: string; depth: number; toolName: string; toolCallId: string; isError: boolean; durationMs: number; preview: string; output: string }
	| { type: "llm_end"; runId: string; depth: number; costUsd: number; costUnknown: boolean; tokensIn: number; tokensOut: number; /** Plan credits billed for the call (Kiro). */ credits?: number }
	| { type: "compaction_start"; runId: string; depth: number }
	| { type: "compaction_end"; runId: string; depth: number; ok: boolean; costUsd: number }
	| {
			type: "escalation";
			runId: string;
			depth: number;
			trigger: EscalationTrigger;
			reason: string;
			phase: "mid_run" | "end_of_run";
			/** False when the escalation was suppressed; `blockedBy` says why. */
			applied: boolean;
			blockedBy: EscalationBlock | null;
			/** `provider/id` and effort of the model the run continues with. */
			model: string;
			effort: Effort;
	  }
	| {
			/** An applied end-of-run escalation whose S2 continuation failed or ran out of budget; the previous answer is kept. */
			type: "escalation_failed";
			runId: string;
			depth: number;
			trigger: EscalationTrigger;
			error: { code: string; message: string };
			/** `provider/id` and effort of the model the run is back on (the one that wrote the kept answer). */
			model: string;
			effort: Effort;
	  }
	| {
			type: "score";
			runId: string;
			depth: number;
			round: number;
			scorer: string;
			kind: ScorerKind;
			status: ScoreStatus;
			value: number | null;
			passed: boolean | null;
			costUsd: number;
	  }
	| { type: "approval"; runId: string; depth: number; toolCallId: string; toolName: string; reason: string }
	/** The loop guard blocked a tool call: `repeat` for identical consecutive calls, `max_tool_calls` when the run passed its cap (the agent gets one reply to report; another tool call ends the run with LOOP_LIMIT). */
	/** The run reached its tool-call cap and was given more calls: by the user, or by the decision model (`models.decider`). */
	| { type: "loop_extended"; runId: string; depth: number; by: "user" | "decider"; calls: number; limit: number; reason: string }
	| { type: "loop_guard"; runId: string; depth: number; toolCallId: string; toolName: string; kind: "repeat" | "max_tool_calls"; count: number; limit: number }
	/** A request neared the context window, so old tool outputs were replaced by a stub for it (no model call; the saved transcript keeps them). */
	| { type: "context_trim"; runId: string; depth: number; cleared: number; tokensBefore: number; tokensAfter: number }
	| { type: "run_end"; runId: string; depth: number; status: RunStatus; costUsd: number; error?: { code: string; message: string } };

/** What a `prepareHistory` hook can use to shrink the history before the run's first request. */
export interface HistoryContext {
	/** `RunRequest.history`, without system messages. */
	history: Message[];
	/** The model the run will call. */
	model: Model<Api>;
	/** Estimated input tokens of the first request with `messages` as the history: system prompt, tools, messages and the instruction. */
	estimateTokens(messages: readonly Message[]): number;
	/**
	 * One completion by the `s1` model, recorded as a `compaction` span whose cost is charged to this run (its budget,
	 * its cost and the spend ledger). Throws when the budget cannot cover the estimate, on provider errors and on abort.
	 */
	summarize(input: { system: string; text: string }): Promise<string>;
	signal?: AbortSignal;
}

export type HistoryPreparer = (ctx: HistoryContext) => Promise<Message[]>;

export interface RunRequest {
	instruction: string;
	/** Images sent with the instruction (PNG, JPEG, GIF or WebP, base64). Models without image input get a note instead. */
	images?: ImageContent[];
	/** Session rules in force; read on every approval, so rules added during the turn apply to its next calls. */
	sessionRules?: () => readonly SessionRule[];
	/** Called when the user picks "Always allow" (chat sessions only). */
	addSessionRule?: (rule: SessionRule) => void;
	/** Auto mode for this run (a session's /auto); defaults to tools.autoApprove === "on". */
	autoApprove?: boolean;
	/** When true, automatically approves all tool approval prompts without asking or calling the approver model. */
	allowAll?: boolean;
	skill?: string;
	model?: string;
	effort?: Effort;
	/** Read-only run (spawn mode "explore"): only read, web_fetch, web_search and load_skill are available. */
	exploreOnly?: boolean;
	workspace?: string;
	/** Directory nexo was started in: its AGENTS.md / CLAUDE.md go into the prompt and its repo keys the project memory scope. */
	projectDir?: string;
	/**
	 * Where the run's final files for the user go (a session's outputs directory, the same on every turn). The agent is
	 * told to put them there, may write there, and an answer that names files in the per-turn workspace is sent back.
	 * Ignored for subagents.
	 */
	outputsDir?: string;
	budgetUsd?: number;
	/** Conversation so far, seeded into the agent before the instruction. System messages are dropped. */
	history?: Message[];
	/** Runs before the first request and returns the history to seed instead of `history`. */
	prepareHistory?: HistoryPreparer;
	/** Session link, recorded on the run and in its run.json; spend is also charged to the `session:<id>` ledger scope. */
	sessionId?: string;
	turnIndex?: number;
	/**
	 * A previous turn's workspace: a root run without `workspace` starts with a copy of `dir` in its own `workspace/`,
	 * recorded as run.json `workspaceFrom`. Ignored with `workspace` and for subagents.
	 */
	workspaceFrom?: { runId: string; dir: string };
	/**
	 * Start on the S2 role, as if already escalated: a session turn after one that stopped on S2. Ignored when the user
	 * chose the model, for subagents, and when the run's skill does not allow S2.
	 */
	startOnS2?: boolean;
	/** Called once the root agent exists, with a handle that injects user messages before its next model call (mid-turn steering). */
	onSteeringReady?: (control: SteeringControl) => void;
}

/** Injects user messages into a running agent; `clear` drops the ones it has not taken yet. */
export interface SteeringControl {
	steer(text: string, images?: ImageContent[]): void;
	clear(): void;
}

export interface RunModelInfo {
	provider: string;
	id: string;
	effort: Effort;
	contextWindow: number;
	/** The role the model was used in (s1, s2), or null for a model chosen outside the roles. */
	role: "s1" | "s2" | null;
}

export interface RunResult {
	trajectoryId: string | null;
	runDir: string | null;
	status: RunStatus;
	output: string;
	costUsd: number;
	costUnknown: boolean;
	/** Approver spend of this run and its subagents: recorded for audit, never part of `costUsd` or any budget. */
	approvalCostUsd?: number;
	/** Plan credits billed for the run and its subagents by providers that bill in credits (Kiro); absent when none were. */
	credits?: number;
	error?: ErrorPayload;
	/** The run's new messages in order: the instruction, assistant messages and tool results. Empty when no run started. */
	messages: Message[];
	/** The model the run ended on (S2 after an escalation); null when it failed before resolving one. */
	model: RunModelInfo | null;
	/** The latest scoring round; absent when nothing scored the run. */
	scores?: ScoreRow[];
	/** Escalations that took effect. */
	escalations?: number;
	/** Why the run's S2 continuation failed or ran out of budget (the previous answer was kept); absent otherwise. */
	continuationError?: ErrorPayload;
}

export interface Engine {
	run(request: RunRequest, signal?: AbortSignal): Promise<RunResult>;
	/** The engine's run-tree-wide services; a `LearnWorker` built on it shares the provider gate and registry. */
	readonly env: EngineEnv;
}

/** Shared, run-tree-wide services. */
export interface EngineEnv {
	deps: EngineDeps;
	now: () => Date;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	registry: ModelRegistry;
	policy: ToolPolicy;
	streamFn: ReturnType<typeof createGatedStreamFn>;
}

/** Session rules and auto mode in force for a run tree; subagents inherit their parent's. */
export interface RunApprovals {
	sessionRules: () => readonly SessionRule[];
	addSessionRule?: (rule: SessionRule) => void;
	auto: boolean;
	allowAll: boolean;
	/** The user's message that started the root run; the approver's <request> at every depth. */
	userRequest: string;
}

/** Link from a child run to its parent; absent for root runs. */
export interface ParentLink {
	runId: string;
	rootRunId: string;
	runDir: RunDir;
	spanId: string;
	depth: number;
	leases: FileLeases;
	sharedWorkspace: string | null;
	changeTracker: ChangeTracker | null;
	parentRemainingFraction: number;
	sessionId: string | null;
	/** The spawn task id this child runs, for display. */
	taskId?: string;
	approvals: RunApprovals;
}

export interface ExecuteInput {
	request: RunRequest;
	budget: RunBudget;
	/** Which limit set `budget` (default "run"); named in the BUDGET_EXCEEDED message and hint. */
	budgetLimit?: BudgetLimit;
	parent?: ParentLink;
	signal?: AbortSignal;
	/**
	 * Memories retrieved by an earlier run (a session's first turn). The run injects them as they are: it does no
	 * retrieval, charges no query embedding and leaves `last_used_at` alone, so the system prompt stays the same.
	 */
	memoryContext?: RunMemoryContext;
	/** Called with what retrieval at run start chose (not called when `memoryContext` was given). */
	onMemoryContext?: (context: RunMemoryContext) => void;
}

/** Context handed to extra tool factories (the spawn tool) for the run being built. */
export interface RunToolContext {
	env: EngineEnv;
	runId: string;
	rootRunId: string;
	runDir: RunDir;
	depth: number;
	budget: RunBudget;
	leases: FileLeases;
	sharedWorkspace: string | null;
	changeTracker: ChangeTracker | null;
	recorder: Recorder;
	toolSpanId: (toolCallId: string) => string | null;
	recordTaskGraph: (record: TaskGraphRecord) => void;
	/** `approvalUsd` is the child's approver spend, reported apart from its budgeted cost. */
	addChildCost: (usd: number, unknown: boolean, approvalUsd?: number, credits?: number) => void;
	sessionId: string | null;
	approvals: RunApprovals;
}

export type ExtraToolsFactory = (ctx: RunToolContext) => AgentTool<any>[];

const extraToolFactories: ExtraToolsFactory[] = [];

/** Registers tools that every run receives in addition to the built-ins (used by the spawn tool). Returns an unregister function. */
export function registerExtraTools(factory: ExtraToolsFactory): () => void {
	extraToolFactories.push(factory);
	return () => {
		const index = extraToolFactories.indexOf(factory);
		if (index >= 0) extraToolFactories.splice(index, 1);
	};
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(signal.reason);
		}, { once: true });
	});
}

function failedResult(redact: Redactor, error: unknown, status: RunStatus = "failed"): RunResult {
	return {
		trajectoryId: null,
		runDir: null,
		status,
		output: "",
		costUsd: 0,
		costUnknown: false,
		error: redact(toErrorPayload(error)),
		messages: [],
		model: null,
	};
}

/** Builds the run-tree-wide services and marks runs of dead processes as aborted. */
export function createEngineEnv(deps: EngineDeps): EngineEnv {
	const now = deps.now ?? (() => new Date());
	const limits: Record<string, number | undefined> = {};
	for (const [name, p] of Object.entries(deps.config.providers)) limits[name] = p.maxConcurrent;
	const env: EngineEnv = {
		deps,
		now,
		sleep: deps.sleep ?? defaultSleep,
		registry: createModelRegistry(deps.models),
		policy: createPolicy(deps.config.tools),
		streamFn: createGatedStreamFn(deps.models, limits, deps.resolveApiKey, (provider) =>
			provider === KIRO_P_PROVIDER
				? { [KIRO_P_REUSE_META]: deps.config.session.reuseKiroSession }
				: provider === AGY_P_PROVIDER
					? { [AGY_P_REUSE_META]: deps.config.session.reuseAgySession }
					: provider === CODEX_P_PROVIDER
						? { [CODEX_P_REUSE_META]: deps.config.session.reuseCodexSession }
						: undefined,
		),
	};
	const recovered = recoverCrashedRuns(deps.db, isPidAlive, now().toISOString());
	if (recovered.length > 0) deps.logger.warn("marked crashed runs as aborted", { run_ids: recovered });
	for (const warning of judgeFamilyWarnings(deps.config)) deps.logger.warn(warning);
	return env;
}

export function createEngine(deps: EngineDeps): Engine {
	const env = createEngineEnv(deps);
	const { now } = env;

	return {
		env,
		async run(request, signal) {
			try {
				checkAdmission(deps.db, deps.config.budgets, now());
			} catch (error) {
				return failedResult(deps.redact, error, "budget_exceeded");
			}
			let budget: RunBudget;
			let limit: { usd: number; by: BudgetLimit };
			try {
				const own = request.budgetUsd ?? deps.config.budgets.perRunUsd;
				new RunBudget(own); // validates --budget / budgets.perRunUsd
				limit = runBudgetLimit(deps.db, deps.config.budgets, now(), { run: own });
				budget = new RunBudget(limit.usd);
			} catch (error) {
				return failedResult(deps.redact, error);
			}
			return executeRun(env, { request, budget, budgetLimit: limit.by, signal });
		},
	};
}

/**
 * Runs one agent run end to end: resolve its model and workspace, snapshot its artifacts and insert its row, build the
 * run parts and the pi agent that calls them, drive the agent (retrying provider errors), score the answer (an S2
 * continuation per failing round), and record the terminal status. The parts own their state: `RunCost` (spend and
 * tokens), `Escalation` (the active model and S1 -> S2 switches), `RunTrace` (spans and streaming events), `LoopGuard`,
 * `ApprovalGate`, `ContextShaper` and `Steering`.
 */
export async function executeRun(env: EngineEnv, input: ExecuteInput): Promise<RunResult> {
	const { deps, now } = env;
	const { config, db } = deps;
	const { request, budget, parent } = input;
	const depth = parent ? parent.depth : 0;
	const sessionId = parent ? parent.sessionId : (request.sessionId ?? null);
	/** Session rules and auto mode: from the request for a root run, inherited by subagents. */
	const approvals: RunApprovals = parent
		? parent.approvals
		: {
				sessionRules: request.sessionRules ?? (() => []),
				...(request.addSessionRule ? { addSessionRule: request.addSessionRule } : {}),
				auto: request.autoApprove ?? config.tools.autoApprove === "on",
				allowAll: request.allowAll ?? false,
				userRequest: request.instruction,
			};

	// Resolve skill, model and workspace before creating anything on disk.
	const skill = request.skill ? deps.skills.skills.get(request.skill) : undefined;
	if (request.skill && !skill) {
		return failedResult(deps.redact, new NexoError({
			code: "SKILL_NOT_FOUND",
			message: `Unknown skill "${request.skill}"`,
			hint: `Available: ${[...deps.skills.skills.keys()].join(", ") || "(none)"}`,
		}));
	}
	const runId = newId();
	let models: RunModels;
	let sharedWorkspace: string | null;
	let runDir: RunDir;
	try {
		models = resolveRunModels(env, request, budget, parent, skill);
		sharedWorkspace = resolveSharedWorkspace(request, parent);
		runDir = parent ? parent.runDir.child(runId) : RunDir.create(deps.paths.runs, runId, deps.redact);
	} catch (error) {
		return failedResult(deps.redact, error);
	}
	const { model, resolved, escalationTarget } = models;

	const rootRunId = parent?.rootRunId ?? runId;
	const startedAt = now().toISOString();
	const leases = parent?.leases ?? new FileLeases();
	if (parent) leases.link(runId, parent.runId);
	const logger = deps.logger.child({ run_id: runId, correlation_id: rootRunId });
	const emit = (event: EngineEvent): void => deps.onEvent?.(event);
	const cost = new RunCost({
		budget,
		overrides: config.pricingOverrides,
		ledger: (usd) => recordSpend(db, rootRunId, usd, now(), sessionId),
		onCharged: (call) => emit({ type: "llm_end", runId, depth, ...call }),
	});
	const budgetError = () => budgetExhaustedError(budget, input.budgetLimit ?? "run", sessionId !== null && !parent);
	const taskGraphs: TaskGraphRecord[] = [];
	const workspace = sharedWorkspace ?? runDir.workspaceDir;
	/** A root run's outputs directory; a run that edits a shared workspace in place needs none. */
	const outputsDir = !parent && !sharedWorkspace && request.outputsDir ? request.outputsDir : null;
	let changeTracker: ChangeTracker | null = parent?.changeTracker ?? null;
	let artifactSetId: string | null = null;
	let workspaceFrom: { runId: string; bytes: number } | null = null;
	/** Created once the run span exists; until then the run is on the model it starts on. */
	let escalation: Escalation | null = null;
	const activeModel = (): ActiveModel => escalation?.active ?? { model, resolved };
	let continuationFailure: ErrorPayload | null = null;
	/** Every scorer result of the run, and those of its latest round. */
	const scoreRows: ScoreRow[] = [];
	let latestScores: ScoreRow[] = [];
	// The scorers are fixed before the run starts, so the agent cannot change them by editing a scorer file.
	const plan = planScoring(env, skill, depth, workspace);
	/** What the command scorers' protected files looked like before the agent's first step; filled in just before it. */
	let protectBaseline: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map();
	/** The skill's active playbook when the run starts with `--skill` (spec §6), snapshotted with the run's artifacts. */
	const startPlaybook = skill ? getActiveArtifact(db, "playbook", skill.name) : undefined;
	const startPlaybookSection = skill && startPlaybook?.content.trim() ? playbookSection(skill.name, listPlaybookItems(db, skill.name)) : "";
	/** Memories injected at run start; load_skill adds the skill memories it shows. */
	let memoryContext: RunMemoryContext = emptyMemoryContext();
	const artifactSource: ArtifactSource = { db, redact: deps.redact };

	const recorder = new Recorder({ db, runDir, runId, now, redact: deps.redact });
	const runJson = (status: RunStatus, output: string, error: ErrorPayload | null): RunJson => {
		const active = activeModel().resolved;
		return {
			id: runId,
			parentRunId: parent?.runId ?? null,
			rootRunId,
			instruction: request.instruction,
			skill: request.skill ?? null,
			status,
			model: { provider: active.provider, id: active.id, effort: active.effort, source: active.source, role: active.role },
			startedAt,
			endedAt: status === "running" ? null : now().toISOString(),
			costUsd: cost.totalUsd,
			costUnknown: cost.costUnknown,
			approvalCostUsd: cost.approvalUsd,
			...(cost.credits > 0 ? { credits: cost.credits } : {}),
			tokensIn: cost.tokensIn,
			tokensOut: cost.tokensOut,
			output,
			error,
			artifactSetId,
			configSnapshotHash: deps.configHash,
			workspace,
			taskGraphs,
			...(parent ? {} : { sessionId, turnIndex: request.turnIndex ?? null }),
			...(scoreRows.length > 0 ? { scores: scoreRows } : {}),
			escalations: escalation?.count ?? 0,
			...(workspaceFrom ? { workspaceFrom } : {}),
		};
	};

	// Setup up to and including the DB row. A failure here leaves no row, only a failed run.json.
	let artifacts: RunArtifacts;
	try {
		if (!parent && sharedWorkspace) changeTracker = createChangeTracker(sharedWorkspace, runDir.changesDir, (s) => deps.redact(s));
		// A session turn continues from the previous turn's files.
		const from = request.workspaceFrom;
		if (from && !parent && !sharedWorkspace) {
			workspaceFrom = { runId: from.runId, bytes: await runDir.copyIntoWorkspace(from, { signal: input.signal }) };
		}
		artifacts = snapshotArtifacts({
			src: artifactSource,
			config,
			runDir,
			skill,
			startPlaybook,
			judged: plan.specs.some((s) => s.kind === "llm_judge"),
			nowIso: now().toISOString(),
		});
		artifactSetId = artifacts.artifactSetId;
		runDir.writeArtifact("config.json", JSON.stringify(config, null, 2));

		insertRun(db, {
			id: runId,
			parentRunId: parent?.runId ?? null,
			rootRunId,
			dirPath: runDir.root,
			instruction: deps.redact(request.instruction),
			skill: request.skill ?? null,
			status: "running",
			configSnapshotHash: deps.configHash,
			artifactSetId,
			modelFinal: `${resolved.provider}/${resolved.id}`,
			tierFinal: resolved.role,
			escalations: 0,
			startedAt,
			endedAt: null,
			costUsd: 0,
			costUnknown: false,
			tokensIn: 0,
			tokensOut: 0,
			pid: process.pid,
			error: null,
			sessionId: parent ? null : sessionId,
			turnIndex: parent ? null : (request.turnIndex ?? null),
		});
	} catch (caught) {
		const setupStatus: RunStatus = input.signal?.aborted ? "aborted" : "failed";
		if (setupStatus === "aborted") logger.info("run aborted during setup", { error: caught });
		else logger.error("run setup failed", { error: caught });
		const payload = deps.redact(toErrorPayload(caught));
		try {
			runDir.writeRunJson(runJson(setupStatus, "", payload));
		} catch {}
		return {
			trajectoryId: runId,
			runDir: runDir.root,
			status: setupStatus,
			output: "",
			costUsd: 0,
			costUnknown: false,
			error: payload,
			messages: [],
			model: modelInfo(model, resolved),
		};
	}
	const { policy } = artifacts;

	// From here the DB row exists: every path below ends by writing a terminal status to run.json and the DB.
	let status: RunStatus = "succeeded";
	let error: ErrorPayload | null = null;
	let output = "";
	let runSpan: string | null = null;
	let trace: RunTrace | null = null;
	let agent: Agent | null = null;
	let budgetExceeded = false;
	let seededCount = 0;
	const onAbort = () => agent?.abort();
	try {
		runSpan = recorder.start({
			kind: "run",
			name: request.skill ? `skill:${request.skill}` : "run",
			parentSpanId: null,
			attrs: { instruction: deps.redact(request.instruction), parentSpanId: parent?.spanId ?? null, depth, budgetUsd: budget.limitUsd, ...(request.images?.length ? { images: saveImages(runDir, "inputs/image", request.images) } : {}) },
		});
		const rootSpan = runSpan;
		runDir.writeRunJson(runJson("running", "", null));
		emit({
			type: "run_start",
			runId,
			...(parent?.taskId ? { taskId: parent.taskId } : {}),
			parentRunId: parent?.runId ?? null,
			instruction: deps.redact(request.instruction),
			depth,
			model: `${model.provider}/${model.id}`,
			effort: resolved.effort,
		});

		// The run parts. Several are wired to each other through closures that run only once the agent exists (it is
		// created last), so the order below is the order of construction, not of use.
		// The decision model, when configured: asked before the fixed rules for escalation and the tool cap apply. Its calls
		// are audited like the approver's, outside the run's budget and cost.
		const decide = createDecider({ env, recorder, charge: (callModel, msg) => cost.chargeApproval(callModel, msg) });
		const esc = new Escalation({
			decide,
			instruction: request.instruction,
			env,
			recorder,
			rootSpan,
			runId,
			depth,
			logger,
			budget,
			policy,
			skill,
			start: { model, resolved },
			target: escalationTarget,
			s2RequestUsd: () => (agent ? estimateRequestUsd(escalationTarget, requestChars(agent.state.messages, tools)) : 0),
			emit,
		});
		escalation = esc;
		const runTrace: RunTrace = new RunTrace({
			recorder,
			runDir,
			runId,
			depth,
			rootSpan,
			now,
			redact: deps.redact,
			active: () => esc.active,
			charge: (callModel, msg) => cost.chargeCall(callModel, msg),
			approvedBy: (toolCallId: string): string | undefined => gate.approvedBy(toolCallId),
			emit,
		});
		trace = runTrace;

		// Retrieval at run start (spec §8.3); the query embedding is charged to this run like any of its calls.
		const memoryDeps: ChargedCallDeps = {
			env,
			recorder,
			parentSpanId: rootSpan,
			budget,
			signal: input.signal ?? new AbortController().signal,
			charge: (usd, unknown) => cost.chargeSettled(usd, unknown),
		};
		// Retrieval starts before the MCP tools load, so the query embedding runs during that wait.
		const retrieval = !input.memoryContext && !input.signal?.aborted ? retrieveRunMemories(memoryDeps, request.instruction, ["user", "global", ...(request.projectDir ? [projectScope(request.projectDir)] : []), ...(skill ? [`skill:${skill.name}`] : [])], { share: deps.config.memory.holdout, key: runId }) : null;
		retrieval?.catch(() => undefined); // awaited below; a rejection while the MCP tools load is not unhandled

		/** Tools of servers the agent attached during the current step; `prepareNextTurnWithContext` adds them to the run. */
		const attachedMcpTools: AgentTool<any>[] = [];
		const tools = await buildRunTools({
			env,
			runId,
			runDir,
			depth,
			workspace,
			sharedWorkspace,
			leases,
			changeTracker,
			sessionId,
			...(outputsDir ? { outputsDir } : {}),
			exploreOnly: request.exploreOnly === true,
			toolCtx: {
				env,
				runId,
				rootRunId,
				runDir,
				depth,
				budget,
				leases,
				sharedWorkspace,
				changeTracker,
				recorder,
				toolSpanId: (id) => runTrace.toolSpanId(id),
				recordTaskGraph: (record) => taskGraphs.push(record),
				addChildCost: (usd, unknown, approvalUsd = 0, credits = 0) => cost.addChild(usd, unknown, approvalUsd, credits),
				sessionId,
				approvals,
			},
			extraToolFactories,
			loadSkill: {
				onLoad: (s) => {
					skillVersion(artifactSource, s, now().toISOString());
					runDir.writeArtifact(`skills/${s.name}/SKILL.md`, s.content);
					esc.onSkillLoaded(s);
				},
				appendix: (s) => {
					const playbook = activePlaybook(memoryDeps, s.name);
					if (playbook) runDir.writeArtifact(`playbooks/${s.name}.md`, playbook.content);
					return skillAppendix(memoryDeps, memoryContext, s.name);
				},
			},
			onMcpAttach: (added) => attachedMcpTools.push(...added),
		});

		if (input.memoryContext) {
			// load_skill adds to `ids`, so the run works on its own copy.
			memoryContext = { ...input.memoryContext, ids: new Set(input.memoryContext.ids) };
		} else if (retrieval) {
			memoryContext = await retrieval;
			input.onMemoryContext?.({ ...memoryContext, ids: new Set(memoryContext.ids) });
		}
		// The run directory keeps the memories the run started with (spec §5.1 `context/`).
		if (memoryContext.block) runDir.writeContext("memories.md", memoryContext.block);

		const runSkill = artifacts.skill;
		const systemPrompt = renderSystemPrompt({
			systemPrompt: artifacts.systemPrompt,
			plannerPrompt: deps.config.spawn.plannerPrompt && tools.some((t) => t.name === "spawn") ? artifacts.plannerPrompt : null,
			webSearch: tools.some((t) => t.name === "web_search"),
			workspace,
			wikisDir: deps.paths.homeRoot,
			skillIndex: formatSkillIndex(deps.skills),
			environment: environmentBlock({ ...(request.projectDir ? { projectDir: request.projectDir } : {}), ...(outputsDir ? { outputsDir } : {}), now: new Date(), workspaceShared: sharedWorkspace !== null, ...(process.env.SHELL ? { shell: process.env.SHELL } : {}) }),
			...(request.projectDir ? { projectInstructions: loadProjectInstructions(request.projectDir, config.instructions).block } : {}),
			activeSkill: runSkill
				? { name: runSkill.name, body: startPlaybookSection ? `${runSkill.body}\n\n${startPlaybookSection}` : runSkill.body }
				: undefined,
			memories: memoryContext.block,
		});

		/** Prompt size for the pre-call estimate: the system prompt, the tool definitions and the non-system transcript. */
		const requestChars = (messages: readonly AgentMessage[], requestTools: readonly AgentTool<any>[]): number =>
			systemPrompt.length +
			JSON.stringify(requestTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))).length +
			estimatePromptChars(messages.filter((m) => m.role !== "system"));
		const estimateRequestUsd = (target: Model<Api>, chars: number): number =>
			estimateCallCostUsd(target, config.pricingOverrides, chars, config.budgets.estimateOutputTokens);

		let history: Message[] = (request.history ?? []).filter((m) => m.role !== "system");
		if (request.prepareHistory && !input.signal?.aborted) {
			const tokensFor = (messages: readonly Message[]) =>
				Math.ceil(requestChars([...messages, { role: "user", content: request.instruction, timestamp: 0 }], tools) / 4);
			const summarize = (req: { system: string; text: string }) =>
				compactionCall(
					{ env, recorder, rootSpan, runId, depth, budget, charge: (m, msg) => cost.chargeCall(m, msg), budgetHint: () => budgetError().hint, emit, signal: input.signal },
					req,
				);
			history = (await request.prepareHistory({ history, model, estimateTokens: tokensFor, summarize, signal: input.signal })).filter(
				(m) => m.role !== "system",
			);
		}

		// What the judge reads as background: the session's earlier turns as the user and the agent wrote them (no tool traffic).
		const conversation = depth === 0 && history.length > 0 ? renderForSummary("", spokenOnly(history), JUDGE_CONVERSATION_CHARS) : "";

		// The approver treats the git repository the session was launched in like the workspace (git can revert changes there).
		const approverProject = approvals.auto && request.projectDir ? gitProjectRoot(request.projectDir) : null;
		const classify: ApprovalClassify | null = approvals.auto
			? createApprovalClassifier({
					env,
					recorder,
					// Approver calls are audited, not budgeted: they reserve from an unlimited budget and never touch the run's
					// budget, cost or spend ledgers (so a turn cannot run out of budget because of its approvals).
					budget: new RunBudget(Number.MAX_SAFE_INTEGER),
					charge: (callModel, msg) => cost.chargeApproval(callModel, msg),
					parentSpanId: (toolCallId: string): string => runTrace.spanFor(toolCallId),
					context: () => ({
						request: approvals.userRequest,
						...(depth > 0 ? { task: request.instruction } : {}),
						recent: (agent?.state.messages ?? []).filter((m) => m.role !== "system") as Message[],
						...(approverProject ? { project: approverProject } : {}),
						...(outputsDir ? { outputs: outputsDir } : {}),
						workspace,
						...(depth > 0 ? { label: `subagent ${runId.slice(-6)}` } : {}),
					}),
				})
			: null;
		const gate: ApprovalGate = new ApprovalGate({
			env,
			approvals,
			classify,
			...(depth > 0 ? { label: `subagent ${runId.slice(-6)}` } : {}),
			onAutoApproved: ({ toolCallId, toolName, reason }) => emit({ type: "approval", runId, depth, toolCallId, toolName, reason: deps.redact(reason) }),
		});
		const loopGuard = new LoopGuard(config.loop);
		/**
		 * The run is at its tool-call cap and may still be extended: the user decides in an interactive session, the
		 * decision model otherwise (and in auto mode, where the user asked not to be prompted). With neither, the run
		 * stops, as it does when the answer is to stop or none comes.
		 */
		const decideCap = async (signal?: AbortSignal): Promise<void> => {
			const calls = loopGuard.callCount;
			const { prompter } = deps;
			let extend = false;
			let by: "user" | "decider" = "user";
			let reason = "";
			if (depth === 0 && prompter.interactive && prompter.ask && !(approvals.auto && decide)) {
				const answer = await prompter.ask(
					{
						questions: [
							{
								header: "Tool-call cap",
								question: `This run has made ${calls} tool calls, its cap (loop.maxToolCalls). Let it continue?`,
								options: [
									{ label: CAP_CONTINUE, description: `Allow ${config.loop.extendBy} more tool calls` },
									{ label: "Stop and report", description: "The agent cleans up after itself and reports what is done and what remains" },
								],
							},
						],
					},
					signal,
				);
				extend = answer?.answers[0]?.selected.includes(CAP_CONTINUE) ?? false;
				reason = extend ? "the user chose to continue" : "";
			} else if (decide) {
				by = "decider";
				const decision = await decide(
					{
						name: "tool_cap",
						rules: TOOL_CAP_RULES,
						question: TOOL_CAP_QUESTION,
						evidence: toolCapEvidence({
							instruction: request.instruction,
							calls,
							extensions: loopGuard.extensions,
							extendBy: config.loop.extendBy,
							recentSteps: renderTrajectory(summarizeSpans(listSpans(db, runId)).slice(-CAP_RECENT_STEPS)),
						}),
						choices: TOOL_CAP_CHOICES,
						fallback: "stop",
						parentSpanId: rootSpan,
					},
					signal,
				);
				extend = decision.choice === "extend";
				reason = decision.reason;
			}
			if (signal?.aborted || !extend) {
				loopGuard.stop();
				return;
			}
			const limit = loopGuard.extend();
			logger.info("tool-call cap extended", { by, calls, limit, reason });
			emit({ type: "loop_extended", runId, depth, by, calls, limit, reason: deps.redact(reason) });
		};
		/** One decision per cap, shared by the calls of a parallel batch that reach it together. */
		let capPending: Promise<void> | null = null;
		const settleCap = (signal?: AbortSignal): Promise<void> => {
			capPending ??= decideCap(signal)
				.catch((caught: unknown) => {
					logger.warn("tool-call cap decision failed; stopping at the cap", { error: caught });
					loopGuard.stop();
				})
				.finally(() => {
					capPending = null;
				});
			return capPending;
		};
		const shaper = new ContextShaper({
			estimateTokens: (messages) => Math.ceil(requestChars(messages, tools) / 4),
			compactAt: config.session.compactAt,
			target: () => esc.active.model,
			budget,
			onTrim: (trim) => emit({ type: "context_trim", runId, depth, ...trim }),
			toolCalls: () => ({ used: loopGuard.callCount, cap: loopGuard.limit, canExtend: loopGuard.canExtend }),
			capNoticeShare: config.loop.capNoticeShare,
		});
		const steering = new Steering((text) => emit({ type: "steer_injected", runId, depth, text: deps.redact(text) }));

		const runAgent: Agent = new Agent({
			streamFn: env.streamFn,
			initialState: { systemPrompt, model, thinkingLevel: resolved.effort, tools, messages: history },
			toolExecution: "parallel",
			// Tools of an MCP server the agent attached during the last step: added to the loop before the next request, which
			// declares them to the model, and to the agent state, so a later prompt in this run keeps them.
			prepareNextTurnWithContext: (turn) => {
				if (attachedMcpTools.length === 0) return undefined;
				const added = attachedMcpTools.splice(0);
				runAgent.state.tools = [...runAgent.state.tools, ...added];
				return { context: { ...turn.context, tools: [...(turn.context.tools ?? []), ...added] } };
			},
			// Stops the run when the budget cannot cover the next request, and sends it to S2 after an escalation.
			prepareRequest: async ({ context, model: requestModel }) => {
				if (!budget.canAfford(estimateRequestUsd(esc.active.model, requestChars(context.messages, context.tools ?? tools)))) {
					budgetExceeded = true;
					runAgent.abort();
				}
				// A tool-failure escalation waiting for the decision model is settled here, so this request already uses its verdict.
				await esc.settle(input.signal);
				return esc.requestOverride(requestModel);
			},
			transformContext: async (messages) => shaper.shape(messages),
			// The gates in order; the first that blocks decides. The budget and the loop guard cost nothing, so they run before
			// the approver or the user is asked.
			beforeToolCall: async ({ toolCall, args, assistantMessage }, signal) => {
				// First, so a call blocked below is never given a prefetched approver verdict.
				gate.noteStarted(toolCall.id);
				if (budget.isExhausted()) {
					budgetExceeded = true;
					return { block: true, reason: "BUDGET_EXCEEDED: the run budget is exhausted", terminate: true };
				}
				if (loopGuard.atCap && loopGuard.canExtend) await settleCap(signal);
				const loop = loopGuard.check(toolCall.name, args, runTrace.completedCalls);
				if (loop) {
					if (loop.event) emit({ type: "loop_guard", runId, depth, toolCallId: toolCall.id, toolName: toolCall.name, ...loop.event });
					return { block: true, reason: loop.reason, ...(loop.terminate ? { terminate: true } : {}) };
				}
				return gate.authorize({ toolCall, args, assistantMessage }, signal);
			},
			afterToolCall: async (ctx) => runTrace.afterToolCall(ctx),
		});
		agent = runAgent;
		seededCount = runAgent.state.messages.length;
		request.onSteeringReady?.(steering.control(runAgent));
		// Steering sees a user message before the trace; escalation reacts after the trace recorded the call or turn.
		runAgent.subscribe((event: AgentEvent) => {
			steering.onAgentEvent(event);
			runTrace.onAgentEvent(event);
			esc.onAgentEvent(event);
		});

		/** Sends one prompt (the instruction, or a continuation), retries retryable provider errors, and sets status and output. */
		const drive = async (text: string, images?: ImageContent[]): Promise<void> => {
			await runAgent.prompt(text, images && images.length > 0 ? images : undefined);
			// Retries are counted per streak of consecutive failures: a successful call since the last retry starts over.
			let attempt = 0;
			let waitedMs = 0;
			let formatFailures = 0;
			let authFailures = 0;
			let stalls = 0;
			/** When the current streak's first failure was seen: the retry window counts from here, call time included. */
			let streakStartMs = 0;
			let succeededCalls = runTrace.completedCalls;
			for (;;) {
				const last = lastAssistant(runAgent.state.messages);
				if (!last || last.stopReason !== "error" || isContextOverflow(last) || !isRetryableProviderMessage(last)) break;
				if (runTrace.completedCalls !== succeededCalls) {
					attempt = 0;
					waitedMs = 0;
					formatFailures = 0;
					authFailures = 0;
					stalls = 0;
					succeededCalls = runTrace.completedCalls;
				}
				if (attempt === 0) streakStartMs = now().getTime();
				if (isFormatFailure(last) && ++formatFailures > FORMAT_RETRIES) break;
				if (isAuthFailure(last) && ++authFailures > AUTH_RETRIES) break;
				if (isStallFailure(last) && ++stalls > STALL_RETRIES) break;
				attempt++;
				const providerCfg = config.providers[esc.active.model.provider] ?? {};
				if (input.signal?.aborted || budgetExceeded) break;
				const delay = providerRetryDelayMs(attempt, last.errorMessage ?? "", providerCfg);
				// The window is wall time since the streak began: a call that stalls for minutes before failing spends it too.
				const elapsedMs = Math.max(waitedMs, now().getTime() - streakStartMs);
				if (!withinRetryLimits(attempt, elapsedMs + delay, providerCfg)) break;
				waitedMs += delay;
				logger.warn("retrying provider error", { attempt, delay_ms: Math.round(delay), error_message: last.errorMessage });
				await env.sleep(delay, input.signal);
				runAgent.state.messages = runAgent.state.messages.slice(0, -1);
				await runAgent.continue();
			}

			const last = lastAssistant(runAgent.state.messages);
			output = assistantText(last);
			if (budgetExceeded) {
				status = "budget_exceeded";
				error = budgetError().toPayload();
			} else if (loopGuard.limitHit) {
				status = "failed";
				error = new NexoError({
					code: "LOOP_LIMIT",
					message: `The run passed loop.maxToolCalls (${loopGuard.limit}) and kept calling tools after it was asked to report`,
					hint: "Raise loop.maxToolCalls (0 turns the cap off) or split the task into smaller ones",
				}).toPayload();
			} else if (input.signal?.aborted || last?.stopReason === "aborted") {
				status = "aborted";
				// Aborted while a provider error was pending (for example during the retry backoff): keep that error so the run says why it stalled.
				if (last?.stopReason === "error" && last.errorMessage) error = classifyProviderError(last.errorMessage).toPayload();
			} else if (last?.stopReason === "error") {
				status = "failed";
				const message = last.errorMessage ?? "Provider error";
				error = (isContextOverflow(last) ? contextOverflowError(message) : classifyProviderError(message)).toPayload();
			}
		};

		input.signal?.addEventListener("abort", onAbort, { once: true });
		if (input.signal?.aborted) {
			status = "aborted";
		} else {
			// After the workspace is set up (files carried over from the previous turn), before the agent can change anything.
			protectBaseline = snapshotPlanProtected(plan, workspace);
			await drive(request.instruction, request.images);
			// An answer that points the user at files they cannot rely on (a provider's temp folder, this turn's scratch
			// workspace, a path that is not there) goes back to the agent once, to put them where they belong.
			if (status === "succeeded" && depth === 0 && !input.signal?.aborted) {
				const problems = answerPathProblems(output, {
					nexoHome: deps.paths.home,
					...(outputsDir ? { outputsDir, scratchWorkspace: runDir.workspaceDir } : {}),
					...(request.projectDir ? { projectDir: request.projectDir } : {}),
				});
				if (problems.length > 0) {
					logger.info("the answer names files the user cannot rely on; asking the agent to move them", { problems });
					const before: { output: string; status: RunStatus; error: ErrorPayload | null } = { output, status, error };
					await drive(answerPathsPrompt(problems, outputsDir ?? undefined));
					// The correction is best effort: when it fails, the answer that was already given stands.
					if ((status as RunStatus) !== "succeeded" && !input.signal?.aborted) {
						logger.warn("the file-location correction failed; keeping the previous answer", { status, error });
						output = before.output;
						status = before.status;
						error = before.error;
						budgetExceeded = false;
					}
				}
			}
			// Scoring (spec §7.1 step 5): each failing round may start one S2 continuation, up to router.maxEscalations.
			const selfCheckOn = policy.triggers.self_check.enabled;
			if (status === "succeeded" && (plan.specs.length > 0 || plan.specError !== null || selfCheckOn)) {
				const scoring: ScoringDeps = {
					env,
					runId,
					depth,
					runDir,
					recorder,
					runSpanId: rootSpan,
					budget,
					charge: (callModel, msg) => cost.chargeCall(callModel, msg),
					rubric: artifacts.rubric,
					generators: () => esc.generators(),
					signal: input.signal,
					protectBaseline,
				};
				/** Same-model retries used on failed deterministic checks (`scoring.checkRetries`). */
				let checkRetries = 0;
				for (let round = 0; status === "succeeded" && !input.signal?.aborted; round++) {
					const scoreInput = {
						runId,
						instruction: scoredInstruction(request.instruction, steering.injected),
						...(conversation ? { conversation } : {}),
						finalOutput: output,
						runDir: runDir.root,
						workspace,
						trajectory: summarizeSpans(listSpans(db, runId)),
					};
					const active = esc.active;
					// The self-check only feeds escalation, so it is skipped when an escalation could not happen anyway.
					const selfCheck = selfCheckOn && esc.block() === null ? await runSelfCheck(scoring, active.model, active.resolved.effort, active.resolved.role ?? "custom", scoreInput) : null;
					latestScores = await runScoringRound(scoring, plan, scoreInput, round);
					scoreRows.push(...latestScores);
					const judge = latestScores.find((r) => r.scorerType === "llm_judge" && r.status === "ok");
					const signals = endOfRunSignals(policy, {
						selfCheck,
						failedDeterministic: latestScores.filter((r) => r.scorerKind === "deterministic" && r.status === "ok" && r.passed === false).map((r) => r.scorerName),
						judgeScore: judge?.value ?? null,
					});
					const first = signals[0];
					if (!first || input.signal?.aborted) break;
					// Failed deterministic checks go back to the model that wrote the answer first, up to scoring.checkRetries
					// times: their output says what to fix, so a stronger model is only worth its cost once those retries run out.
					const failedChecks = latestScores.filter((r) => r.scorerKind === "deterministic" && r.status === "ok" && r.passed === false);
					if (failedChecks.length > 0 && checkRetries < config.scoring.checkRetries) {
						checkRetries++;
						const kept: { output: string; status: RunStatus; error: ErrorPayload | null } = { output, status, error };
						const failedNames = failedChecks.map((r) => r.scorerName);
						const retrySpan = recorder.start({ kind: "check_retry", name: failedNames.join(","), parentSpanId: rootSpan, attrs: { attempt: checkRetries, of: config.scoring.checkRetries, failed: failedNames, round } });
						let retryError: ErrorPayload | null = null;
						try {
							await drive(checkRetryPrompt(failedChecks, checkRetries, config.scoring.checkRetries));
							// drive() updates status and error; the casts undo the narrowing from the loop condition.
							const ended = status as RunStatus;
							if ((ended === "failed" || ended === "budget_exceeded") && !input.signal?.aborted) {
								retryError = deps.redact((error as ErrorPayload | null) ?? { code: "INTERNAL", message: `check retry ended ${ended}`, retryable: false });
								logger.warn("check retry failed; keeping the previous answer", { status: ended, error: retryError });
								output = kept.output;
								status = kept.status;
								error = kept.error;
								budgetExceeded = false;
							}
						} finally {
							recorder.finish(retrySpan, { status: retryError ? "error" : "ok", attrs: retryError ? { error: { code: retryError.code, message: retryError.message } } : {} });
						}
						if (retryError) break;
						continue;
					}
					const combined: EscalationSignal = { trigger: first.trigger, reason: signals.map((x) => x.reason).join("; ") };
					// A continuation that fails or runs out of budget keeps the answer that was scored, and the model that wrote it;
					// an abort still aborts the run.
					const before: { output: string; status: RunStatus; error: ErrorPayload | null; active: ActiveModel } = { output, status, error, active: esc.active };
					const escalationSpan = esc.escalate(combined, "end_of_run");
					if (!escalationSpan) break;
					let continuationError: ErrorPayload | null = null;
					try {
						await drive(continuationPrompt(signals, latestScores));
						// drive() updates status and error; the casts undo the narrowing from the loop condition.
						const ended = status as RunStatus;
						const endedError = error as ErrorPayload | null;
						if ((ended === "failed" || ended === "budget_exceeded") && !input.signal?.aborted) {
							continuationError = deps.redact(endedError ?? { code: "INTERNAL", message: `continuation ended ${ended}`, retryable: false });
							logger.warn("S2 continuation failed; keeping the previous answer", { status: ended, error: continuationError });
							output = before.output;
							status = before.status;
							error = before.error;
							esc.restore(before.active);
							budgetExceeded = false;
							continuationFailure = continuationError;
							emit({
								type: "escalation_failed",
								runId,
								depth,
								trigger: combined.trigger,
								error: { code: continuationError.code, message: continuationError.message },
								model: `${esc.active.model.provider}/${esc.active.model.id}`,
								effort: esc.active.resolved.effort,
							});
						}
					} finally {
						recorder.finish(escalationSpan, { status: "ok", attrs: continuationError ? { continuationError: { code: continuationError.code, message: continuationError.message } } : {} });
					}
					if (continuationError) break;
				}
				if (input.signal?.aborted) status = "aborted";
			}
		}
	} catch (caught) {
		if (input.signal?.aborted) {
			// An abort surfaces as a rejection from whatever was awaiting (for example the retry backoff); it is not a failure.
			status = "aborted";
			logger.info("run aborted", { error: caught });
		} else {
			status = "failed";
			error = toErrorPayload(caught);
			logger.error("run failed", { error: caught });
		}
	} finally {
		input.signal?.removeEventListener("abort", onAbort);
		leases.releaseAll(runId);
	}

	const safeError = error ? deps.redact(error) : null;
	const totalCost = cost.totalUsd;
	const attempt = (what: string, fn: () => void) => {
		try {
			fn();
		} catch (caught) {
			logger.error(`${what} failed`, { error: caught });
		}
	};
	if (!parent && changeTracker) {
		const tracker = changeTracker;
		attempt("change tracking", () => tracker.finalize());
	}
	const spanStatus = status === "succeeded" ? "ok" : "error";
	for (const open of trace?.openSpans() ?? []) {
		attempt("closing open span", () => recorder.finish(open, { status: "error", attrs: { reason: `run ended: ${status}` } }));
	}
	if (runSpan) {
		const span = runSpan;
		attempt("finishing run span", () => recorder.finish(span, { status: spanStatus, costUsd: 0, attrs: { status, totalCostUsd: totalCost } }));
	}
	const finalJson = runJson(status, output, safeError);
	const final = activeModel();
	attempt("writing run.json", () => runDir.writeRunJson(finalJson));
	attempt("updating run row", () =>
		updateRun(db, runId, {
			status,
			endedAt: finalJson.endedAt,
			costUsd: totalCost,
			costUnknown: cost.costUnknown,
			tokensIn: cost.tokensIn,
			tokensOut: cost.tokensOut,
			error: safeError,
			modelFinal: `${final.resolved.provider}/${final.resolved.id}`,
			tierFinal: final.resolved.role,
			escalations: escalation?.count ?? 0,
		}),
	);
	// Online learning (spec §7.1 step 6, §8.1): a root run that was not interrupted gets a reflect job; it runs later, in a
	// worker.
	if (!parent && config.learning.enabled && status !== "aborted") {
		attempt("enqueueing the learn job", () => enqueueLearnJob(db, { runId, trigger: "run_end" }, now().toISOString()));
	}
	attempt("run_end event", () => emit({ type: "run_end", runId, depth, status, costUsd: totalCost, ...(error ? { error: { code: error.code, message: deps.redact(error.message) } } : {}) }));
	logger.info("run finished", { status, cost_usd: totalCost, approval_cost_usd: cost.approvalUsd });
	const messages = agent ? newMessages(agent.state.messages, seededCount) : [];
	return {
		trajectoryId: runId,
		runDir: runDir.root,
		status,
		output,
		costUsd: totalCost,
		costUnknown: cost.costUnknown,
		approvalCostUsd: cost.approvalUsd,
		...(cost.credits > 0 ? { credits: cost.credits } : {}),
		...(safeError ? { error: safeError } : {}),
		messages,
		model: modelInfo(final.model, final.resolved),
		...(scoreRows.length > 0 ? { scores: latestScores } : {}),
		escalations: escalation?.count ?? 0,
		...(continuationFailure ? { continuationError: continuationFailure } : {}),
	};
}

/** Earlier conversation rendered for the judge; the oldest lines are dropped first. */
const JUDGE_CONVERSATION_CHARS = 8000;

/** The user's messages and the assistant's text, without tool calls and tool results. */
function spokenOnly(messages: readonly Message[]): Message[] {
	const spoken: Message[] = [];
	for (const m of messages) {
		if (m.role === "user") spoken.push(m);
		else if (m.role === "assistant") {
			const text = m.content.filter((b) => b.type === "text" && b.text.trim());
			if (text.length > 0) spoken.push({ ...m, content: text });
		}
	}
	return spoken;
}

/** The option label that extends a run at its tool-call cap. */
const CAP_CONTINUE = "Continue";
/** Trajectory steps the decision model sees when a run reaches its tool-call cap. */
const CAP_RECENT_STEPS = 40;

function modelInfo(model: Model<Api>, resolved: ResolvedModel): RunModelInfo {
	return { provider: model.provider, id: model.id, effort: resolved.effort, contextWindow: model.contextWindow, role: resolved.role ?? null };
}

/** The pi messages appended after the seeded system prompt and history, without system messages. */
function newMessages(messages: readonly AgentMessage[], seededCount: number): Message[] {
	return messages.slice(seededCount).filter((m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult");
}
