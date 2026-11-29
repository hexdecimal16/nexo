import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type ImageContent,
	isContextOverflow,
	type Message,
	type Model,
	type Models,
	normalizeContext,
} from "@earendil-works/pi-ai";
import {
	createModelRegistry,
	DEFAULT_ROUTER_POLICY,
	type Effort,
	type EscalationBlock,
	type EscalationSignal,
	type EscalationTrigger,
	ESCALATION_BLOCK_REASONS,
	endOfRunSignals,
	escalationBlock,
	isModelAllowed,
	type ModelChoice,
	type ModelRegistry,
	type ResolvedModel,
	resolveModel,
	type RouterPolicy,
	TriggerMonitor,
} from "@nexo/router";
import type { McpHub } from "@nexo/mcp";
import { createLoadSkillTool, formatSkillIndex, parseSkillFile, type Skill, type SkillCatalog } from "@nexo/skills";
import {
	type ArtifactKind,
	type ArtifactRow,
	createArtifactSet,
	type ArtifactSetMember,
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
	resolveSourcedArtifact,
	RunDir,
	sessionRunDirs,
	type RunJson,
	type RunStatus,
	type ScoreRow,
	type ScorerKind,
	type ScoreStatus,
	type TaskGraphRecord,
	updateRun,
} from "@nexo/store";
import { type ErrorPayload, type Logger, NexoError, type Redactor, toErrorPayload } from "@nexo/telemetry";
import {
	type ChangeTracker,
	builtinToolDescriptions,
	createAskUserTool,
	createBuiltinTools,
	createChangeTracker,
	createPolicy,
	createWebSearchTool,
	FileLeases,
	isReadOnlyCommand,
	bashSegments,
	matchesSessionRule,
	type Prompter,
	SEARCH_PROVIDER_IDS,
	type SearchProviderId,
	type SessionRule,
	TOOL_OUTPUT_PREFIX,
	type ToolPolicy,
} from "@nexo/tools";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { type ApprovalVerdict, createApprovalClassifier } from "../approval/classifier.ts";
import type { NexoConfig } from "../config/schema.ts";
import { type BudgetLimit, budgetExhaustedError, checkAdmission, recordSpend, runBudgetLimit } from "../cost/admission.ts";
import { lowBudgetLine, RunBudget } from "../cost/budget.ts";
import { estimateCallCostUsd, priceUsage } from "../cost/pricing.ts";
import { clearOldToolResults, limitImages } from "./context-trim.ts";
import {
	classifyProviderError,
	contextOverflowError,
	FORMAT_RETRIES,
	isFormatFailure,
	isRetryableProviderMessage,
	providerRetryDelayMs,
	toolErrorText,
	withToolErrorCodes,
	withinRetryLimits,
} from "./errors.ts";
import { assistantText, contentText, estimatePromptChars, foreignToolCallsAsText, lastAssistant, recordedContent, withBudgetLine } from "./messages.ts";
import { DEFAULT_PLANNER_PROMPT, DEFAULT_SYSTEM_PROMPT, renderSystemPrompt } from "./prompts.ts";
import { loadProjectInstructions } from "../session/project-instructions.ts";
import { gitProjectRoot, projectScope } from "../session/project-root.ts";
import { environmentBlock } from "./environment.ts";
import { createAttachMcpTool } from "./mcp-attach.ts";
import { KIRO_P_PROVIDER, KIRO_P_REUSE_META } from "../providers/kiro-p.ts";
import { type ApiKeyResolver, createGatedStreamFn } from "./provider-gate.ts";
import { Recorder } from "./recorder.ts";
import type { ChargedCallDeps } from "../learn/caller.ts";
import { activePlaybook, emptyMemoryContext, playbookSection, retrieveRunMemories, type RunMemoryContext, skillAppendix } from "../learn/context.ts";
import { continuationPrompt, scoredInstruction } from "../scoring/continuation.ts";
import { planScoring, runScoringRound, runSelfCheck, type ScoringDeps, summarizeSpans } from "../scoring/runner.ts";
import { judgeFamilyWarnings, loadJudgeRubric, loadRouterPolicy } from "../scoring/sources.ts";

const TOOL_RESULT_INLINE_LIMIT = 32_768;
/** Approver calls that may be started ahead of their tool call at once (one assistant message with many calls). */
const APPROVAL_PREFETCH_MAX = 6;
const TOOL_RESULT_EXCERPT_CHARS = 8_000;

/** The head and tail of a large tool result, with a note pointing at the saved full text. */
function toolOutputExcerpt(text: string, pointer: string): string {
	const omitted = text.length - 2 * TOOL_RESULT_EXCERPT_CHARS;
	const note = `[${omitted} characters omitted. The full output is saved; read it with read({ path: "${pointer}", offset, limit }), where offset and limit count lines.]`;
	return `${text.slice(0, TOOL_RESULT_EXCERPT_CHARS)}\n\n${note}\n\n${text.slice(-TOOL_RESULT_EXCERPT_CHARS)}`;
}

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

/** Longest tool result text carried by a `tool_end` preview (`output` carries all of it). */
export const TOOL_END_PREVIEW_CHARS = 2_000;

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
	| { type: "llm_end"; runId: string; depth: number; costUsd: number; costUnknown: boolean; tokensIn: number; tokensOut: number }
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

/** The tools an explore-mode subagent keeps: read-only research. */
const EXPLORE_TOOLS: ReadonlySet<string> = new Set(["read", "web_fetch", "web_search", "load_skill"]);

/** JSON with object keys sorted at every level, so the same arguments in another key order compare equal. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
	);
}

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
	 * recorded as run.json `workspaceFrom`. Ignored with `workspace`, for subagents and for rollouts.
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
	optimRunId: string | null;
	/** The spawn task id this child runs, for display. */
	taskId?: string;
	/** The rollout's candidate, so subagents use it too. */
	rolloutCandidate: ArtifactRow | null;
	approvals: RunApprovals | null;
}

/** Makes a root run an optimization rollout (spec §8.2): isolated, charged to the optimization, never learned from. */
export interface RolloutOptions {
	/** The optimization; recorded on the run and its run.json, and spend is also charged to `optim:<id>`. */
	optimRunId: string;
	/** Where the rollout's run directory is created (`~/.nexo/optim/<id>/rollouts`). */
	runsRoot: string;
	/** The candidate version the run uses instead of the version a normal run would use for its kind and name. */
	candidate: ArtifactRow;
	/** The case's reference answer and feedback, shown to the run's scorers. */
	reference?: string;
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
	/** Set for an optimization rollout (root runs only). */
	rollout?: RolloutOptions;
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
	addChildCost: (usd: number, unknown: boolean, approvalUsd?: number) => void;
	sessionId: string | null;
	optimRunId: string | null;
	rolloutCandidate: ArtifactRow | null;
	approvals: RunApprovals | null;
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
			provider === KIRO_P_PROVIDER ? { [KIRO_P_REUSE_META]: deps.config.session.reuseKiroSession } : undefined,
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

/** The shared workspace a run edits in place, or null when it uses its own isolated run workspace. */
function resolveSharedWorkspace(request: RunRequest, parent: ParentLink | undefined): string | null {
	if (parent) return parent.sharedWorkspace;
	if (!request.workspace) return null;
	let real: string;
	try {
		real = realpathSync(request.workspace);
	} catch (cause) {
		throw new NexoError({ code: "CONFIG_INVALID", message: `Workspace ${request.workspace} does not exist`, hint: "Pass an existing directory to --workspace", cause });
	}
	if (!statSync(real).isDirectory()) throw new NexoError({ code: "CONFIG_INVALID", message: `Workspace ${request.workspace} is not a directory` });
	return real;
}

export async function executeRun(env: EngineEnv, input: ExecuteInput): Promise<RunResult> {
	const { deps, now } = env;
	const { config, db } = deps;
	const { request, budget, parent } = input;
	const depth = parent ? parent.depth : 0;
	const sessionId = parent ? parent.sessionId : (request.sessionId ?? null);
	const rollout = parent ? undefined : input.rollout;
	const rolloutCandidate = parent ? parent.rolloutCandidate : (rollout?.candidate ?? null);
	const optimRunId = parent ? parent.optimRunId : (rollout?.optimRunId ?? null);
	/** Session rules and auto mode: from the request for a root run, inherited by subagents, none for rollouts. */
	const approvals: RunApprovals | null = rollout
		? null
		: parent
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
	const pin = request.skill ? config.skills.pins[request.skill] : undefined;
	let resolved: ResolvedModel;
	let model: Model<Api>;
	let escalationTarget: Model<Api>;
	let sharedWorkspace: string | null;
	let runDir: RunDir;
	const runId = newId();
	try {
		const user: ModelChoice = { model: (parent ? undefined : request.model) ?? pin?.model, effort: (parent ? undefined : request.effort) ?? pin?.effort };
		const parentChoice: ModelChoice | undefined = parent ? { model: request.model, effort: request.effort } : undefined;
		resolved = resolveModel({
			user,
			parent: parentChoice,
			skill: skill ? { model: skill.meta.model, effort: skill.meta.effort, allowed: skill.meta.modelAllowed } : undefined,
			roles: { s1: config.models.s1, s2: config.models.s2 },
			remainingFraction: parent ? parent.parentRemainingFraction : budget.remainingFraction(),
		});
		model = env.registry.get(resolved.provider, resolved.id);
		resolved = { ...resolved, effort: env.registry.clampEffort(model, resolved.effort) };
		escalationTarget = env.registry.get(config.models.s2.provider, config.models.s2.id);
		const s2Allowed = isModelAllowed("s2", skill?.meta.modelAllowed ?? ["s1", "s2"], { s1: config.models.s1, s2: config.models.s2 });
		if (request.startOnS2 && !parent && resolved.source !== "user" && resolved.role !== "s2" && s2Allowed) {
			// Same model and effort an escalation would switch to.
			const s2 = config.models.s2;
			model = escalationTarget;
			resolved = {
				provider: s2.provider,
				id: s2.id,
				role: "s2",
				effort: env.registry.clampEffort(escalationTarget, s2.effort ?? resolved.effort),
				source: "router",
				effortSource: "router",
			};
		}
		// A rollout always works in its own run workspace, never in a --workspace directory.
		sharedWorkspace = rollout ? null : resolveSharedWorkspace(request, parent);
		runDir = parent ? parent.runDir.child(runId) : RunDir.create(rollout?.runsRoot ?? deps.paths.runs, runId, deps.redact);
	} catch (error) {
		return failedResult(deps.redact, error);
	}

	const rootRunId = parent?.rootRunId ?? runId;
	const startedAt = now().toISOString();
	const leases = parent?.leases ?? new FileLeases();
	if (parent) leases.link(runId, parent.runId);
	const logger = deps.logger.child({ run_id: runId, correlation_id: rootRunId });
	const taskGraphs: TaskGraphRecord[] = [];
	let ownCost = 0;
	let childCost = 0;
	/** Approver spend (own and subagents'), kept out of every budget and ledger; the `approval_call` spans hold the detail. */
	let approvalCost = 0;
	let costUnknown = false;
	let tokensIn = 0;
	let tokensOut = 0;
	const workspace = sharedWorkspace ?? runDir.workspaceDir;
	let changeTracker: ChangeTracker | null = parent?.changeTracker ?? null;
	let artifactSetId: string | null = null;
	let workspaceFrom: { runId: string; bytes: number } | null = null;
	/** The model requests go to; replaced by S2 when an escalation takes effect. */
	let active = { model, resolved };
	/** User messages steered into the run after its instruction, in the order the model saw them; scoring reads them too. */
	const steered: string[] = [];
	let escalations = 0;
	let continuationFailure: ErrorPayload | null = null;
	/** Model calls of this run that ended without an error; the retry loop resets its attempt count when this grows. */
	let completedCalls = 0;
	/** Every model that generated part of the run (S1, and S2 after an escalation), for the judge's same-family check. */
	const usedModels = new Map<string, { provider: string; id: string }>([[`${model.provider}/${model.id}`, { provider: model.provider, id: model.id }]]);
	/** Every scorer result of the run, and those of its latest round. */
	const scoreRows: ScoreRow[] = [];
	let latestScores: ScoreRow[] = [];
	let policy: RouterPolicy = DEFAULT_ROUTER_POLICY;
	let rubric = "";
	// The scorers are fixed before the run starts, so the agent cannot change them by editing a scorer file.
	const plan = planScoring(env, skill, depth, workspace);
	/** The skill's active playbook when the run starts with `--skill` (spec §6), snapshotted with the run's artifacts. */
	const startPlaybook = skill ? getActiveArtifact(db, "playbook", skill.name) : undefined;
	const startPlaybookSection = skill && startPlaybook?.content.trim() ? playbookSection(skill.name, listPlaybookItems(db, skill.name)) : "";
	/** Memories injected at run start; load_skill adds the skill memories it shows. */
	let memoryContext: RunMemoryContext = emptyMemoryContext();
	/** Charges calls made for memory (the query embedding) to this run; set once the run span exists. */
	let memoryDeps: ChargedCallDeps | null = null;
	/** The version a run uses for an artifact with a source: the rollout's candidate, else the sourced version (spec D2). */
	const versionOf = (kind: ArtifactKind, name: string, source: string, nowIso: string): ArtifactRow =>
		rolloutCandidate && rolloutCandidate.kind === kind && rolloutCandidate.name === name
			? rolloutCandidate
			: resolveSourcedArtifact(db, kind, name, deps.redact(source), nowIso);
	/** The text a run uses: the source itself while its manual mirror is in use, else the promoted or candidate text. */
	const textOf = (artifact: ArtifactRow, source: string): string => (artifact.origin === "manual" ? source : artifact.content);
	/** A skill with the body of the version this run uses. */
	const effectiveSkill = (s: Skill, nowIso: string): { skill: Skill; artifact: ArtifactRow } => {
		const artifact = versionOf("skill", s.name, s.content, nowIso);
		if (artifact.origin === "manual") return { skill: s, artifact };
		return { skill: { ...s, content: artifact.content, body: parseSkillFile(artifact.content, s.filePath).body }, artifact };
	};
	let systemPromptText = DEFAULT_SYSTEM_PROMPT;
	let plannerPromptText = DEFAULT_PLANNER_PROMPT;
	/** Descriptions that replace a built-in tool's own: the rollout's candidate, else a promoted version. Empty for a normal run. */
	const toolDescriptionOverrides = new Map<string, string>();
	/** The `--skill` skill with the body this run uses. */
	let runSkill: Skill | undefined = skill;

	const recorder = new Recorder({ db, runDir, runId, now, redact: deps.redact });
	const runJson = (status: RunStatus, output: string, error: ErrorPayload | null): RunJson => ({
		id: runId,
		parentRunId: parent?.runId ?? null,
		rootRunId,
		instruction: request.instruction,
		skill: request.skill ?? null,
		status,
		model: {
			provider: active.resolved.provider,
			id: active.resolved.id,
			effort: active.resolved.effort,
			source: active.resolved.source,
			role: active.resolved.role,
		},
		startedAt,
		endedAt: status === "running" ? null : now().toISOString(),
		costUsd: ownCost + childCost,
		costUnknown,
		approvalCostUsd: approvalCost,
		tokensIn,
		tokensOut,
		output,
		error,
		artifactSetId,
		configSnapshotHash: deps.configHash,
		workspace,
		taskGraphs,
		...(parent ? {} : { sessionId, turnIndex: request.turnIndex ?? null }),
		...(scoreRows.length > 0 ? { scores: scoreRows } : {}),
		escalations,
		...(optimRunId ? { optimRunId } : {}),
		...(workspaceFrom ? { workspaceFrom } : {}),
	});

	// Setup up to and including the DB row. A failure here leaves no row, only a failed run.json.
	try {
		if (!parent && sharedWorkspace) changeTracker = createChangeTracker(sharedWorkspace, runDir.changesDir, (s) => deps.redact(s));
		// A session turn continues from the previous turn's files.
		const from = request.workspaceFrom;
		if (from && !parent && !sharedWorkspace && !rollout) {
			workspaceFrom = { runId: from.runId, bytes: await runDir.copyIntoWorkspace(from, { signal: input.signal }) };
		}

		// Snapshot the exact artifacts this run uses.
		const nowIso = now().toISOString();
		const members: ArtifactSetMember[] = [];
		/** Adds the version to the run's artifact set and writes the text the run uses into `artifacts/`. */
		const snapshot = (artifact: ArtifactRow, content: string, relPath: string) => {
			members.push({ kind: artifact.kind, name: artifact.name, artifactId: artifact.id, version: artifact.version });
			runDir.writeArtifact(relPath, content);
		};
		const systemVersion = versionOf("system_prompt", "default", DEFAULT_SYSTEM_PROMPT, nowIso);
		systemPromptText = textOf(systemVersion, DEFAULT_SYSTEM_PROMPT);
		snapshot(systemVersion, systemPromptText, "system_prompt.md");
		const plannerVersion = versionOf("planner_prompt", "default", DEFAULT_PLANNER_PROMPT, nowIso);
		plannerPromptText = textOf(plannerVersion, DEFAULT_PLANNER_PROMPT);
		snapshot(plannerVersion, plannerPromptText, "planner_prompt.md");
		if (skill) {
			const effective = effectiveSkill(skill, nowIso);
			runSkill = effective.skill;
			snapshot(effective.artifact, effective.skill.content, `skills/${skill.name}/SKILL.md`);
		}
		for (const toolName of Object.keys(builtinToolDescriptions())) {
			const candidate = rolloutCandidate && rolloutCandidate.kind === "tool_description" && rolloutCandidate.name === toolName ? rolloutCandidate : undefined;
			const version = candidate ?? getActiveArtifact(db, "tool_description", toolName);
			// A manual version mirrors the built-in text, so only a promoted or candidate version changes what the agent sees.
			if (!version || (version.origin === "manual" && !candidate)) continue;
			snapshot(version, version.content, `tools/${toolName}.md`);
			if (version.origin !== "manual") toolDescriptionOverrides.set(toolName, version.content);
		}
		if (skill && startPlaybook?.content.trim()) {
			members.push({ kind: "playbook", name: skill.name, artifactId: startPlaybook.id, version: startPlaybook.version });
			runDir.writeArtifact(`playbooks/${skill.name}.md`, startPlaybook.content);
		}
		const routerPolicy = loadRouterPolicy(db, config, nowIso, deps.redact);
		policy = routerPolicy.policy;
		members.push({ kind: "router_policy", name: routerPolicy.artifact.name, artifactId: routerPolicy.artifact.id, version: routerPolicy.artifact.version });
		runDir.writeArtifact("router_policy.json", routerPolicy.artifact.content);
		if (plan.specs.some((s) => s.kind === "llm_judge")) {
			const judgeRubric = loadJudgeRubric(db, config, nowIso, deps.redact);
			rubric = judgeRubric.rubric;
			members.push({ kind: "judge_rubric", name: judgeRubric.artifact.name, artifactId: judgeRubric.artifact.id, version: judgeRubric.artifact.version });
			runDir.writeArtifact("judge_rubric.md", judgeRubric.artifact.content);
		}
		artifactSetId = createArtifactSet(db, members, nowIso);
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
			optimRunId,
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

	// From here the DB row exists: every path below ends by writing a terminal status to run.json and the DB.
	let status: RunStatus = "succeeded";
	let error: ErrorPayload | null = null;
	let output = "";
	let runSpan: string | null = null;
	let turnSpan: string | null = null;
	let llmSpan: string | null = null;
	/** When the open model call started, and how long its first output and first answer text took (null until seen). */
	let llmStartedAt = 0;
	let llmFirstChunkMs: number | null = null;
	let llmFirstTextMs: number | null = null;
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
		deps.onEvent?.({
			type: "run_start",
			runId,
			...(parent?.taskId ? { taskId: parent.taskId } : {}),
			parentRunId: parent?.runId ?? null,
			instruction: deps.redact(request.instruction),
			depth,
			model: `${model.provider}/${model.id}`,
			effort: resolved.effort,
		});

		// System 1 -> System 2 escalation (spec §7.2).
		const monitor = new TriggerMonitor(policy);
		const blockedOnce = new Set<string>();
		/** Estimated cost of one S2 request at the run's current context size; set once the agent exists. */
		let s2RequestUsd: () => number = () => 0;
		/** Why an escalation for `trigger` may not happen now, or null when it may. Reserved budget counts as spent. */
		const currentBlock = (trigger?: EscalationTrigger): EscalationBlock | null => {
			const perS2Request = s2RequestUsd();
			return escalationBlock({
				escalations,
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
					active.model.provider === escalationTarget.provider &&
					active.model.id === escalationTarget.id &&
					active.resolved.effort ===
						env.registry.clampEffort(escalationTarget, resolved.effortSource === "user" ? resolved.effort : (config.models.s2.effort ?? resolved.effort)),
				userPinned: resolved.source === "user",
				// Unpriced S2 (estimate 0): the headroom check is skipped and the cutoff alone applies.
				...(perS2Request > 0 ? { s2CallsAffordable: budget.remainingUsd() / perS2Request } : {}),
			});
		};
		/**
		 * Applies or records one escalation and returns its span when it took effect, else null. An applied end-of-run
		 * escalation's span is left open for the caller, which finishes it once the continuation has run.
		 */
		const escalate = (signal: EscalationSignal, phase: "mid_run" | "end_of_run"): string | null => {
			if (phase === "mid_run" && active.resolved.role === "s2") return null;
			const from = `${active.model.provider}/${active.model.id}`;
			const blockedBy = currentBlock(signal.trigger);
			if (blockedBy) {
				// A suppressed trigger is recorded once per reason, not on every tool error that re-fires it.
				const key = `${signal.trigger}:${blockedBy}`;
				if (blockedOnce.has(key)) return null;
				blockedOnce.add(key);
			} else {
				const s2 = config.models.s2;
				const userEffort = resolved.effortSource === "user";
				const effort = env.registry.clampEffort(escalationTarget, userEffort ? resolved.effort : (s2.effort ?? resolved.effort));
				active = {
					model: escalationTarget,
					resolved: { provider: escalationTarget.provider, id: escalationTarget.id, role: "s2", effort, source: "router", effortSource: userEffort ? "user" : "router" },
				};
				usedModels.set(`${escalationTarget.provider}/${escalationTarget.id}`, { provider: escalationTarget.provider, id: escalationTarget.id });
				escalations++;
			}
			const to = `${active.model.provider}/${active.model.id}`;
			const span = recorder.start({
				kind: "escalation",
				name: signal.trigger,
				parentSpanId: rootSpan,
				model: active.model.id,
				provider: active.model.provider,
				tier: active.resolved.role ?? "custom",
				effort: active.resolved.effort,
				modelSource: active.resolved.source,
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
			deps.onEvent?.({
				type: "escalation",
				runId,
				depth,
				trigger: signal.trigger,
				reason: deps.redact(signal.reason),
				phase,
				applied: blockedBy === null,
				blockedBy,
				model: to,
				effort: active.resolved.effort,
			});
			logger.info(blockedBy ? "escalation suppressed" : "escalated to s2", {
				trigger: signal.trigger,
				reason: signal.reason,
				blocked_by: blockedBy,
				...(blockedBy ? { blocked_reason: ESCALATION_BLOCK_REASONS[blockedBy] } : {}),
			});
			return blockedBy === null ? span : null;
		};

		// Tools.
		const toolSpans = new Map<string, string>();
		const toolPayloadRefs = new Map<string, string>();
		const baseTools: AgentTool<any>[] = [
			...createBuiltinTools({
				workspaceRoot: workspace,
				holder: runId,
				leases,
				changeTracker: changeTracker ?? undefined,
				bashTimeoutMs: config.tools.bashTimeoutMs,
				nexoHome: deps.paths.home,
				...(sharedWorkspace ? {} : { runWorkspace: runDir.workspaceDir }),
				...(rollout ? {} : { wikiRoots: [deps.paths.homeRoot] }),
				toolOutputsDir: runDir.toolOutputsDir,
				// Large-output pointers in a session's history name files saved by earlier turns' runs.
				earlierToolOutputsDirs: sessionId
					? () => sessionRunDirs(db, sessionId).filter((dir) => dir !== runDir.root).map((dir) => join(dir, "tool_outputs"))
					: undefined,
			}),
			createLoadSkillTool({
				catalog: deps.skills,
				// Records the version in use (sourced, promoted or the rollout's candidate) and serves its body.
				resolve: (s) => effectiveSkill(s, now().toISOString()).skill,
				onLoad: (s) => {
					runDir.writeArtifact(`skills/${s.name}/SKILL.md`, s.content);
					const hint = monitor.skillLoaded(s.name, s.meta.model);
					if (hint) escalate(hint, "mid_run");
				},
				appendix: (s) => {
					if (!memoryDeps) return "";
					const playbook = activePlaybook(memoryDeps, s.name);
					if (playbook) runDir.writeArtifact(`playbooks/${s.name}.md`, playbook.content);
					return skillAppendix(memoryDeps, memoryContext, s.name);
				},
			}),
		];
		// web_search exists only when a search provider has a key; keys are read per run, so a key set mid-session applies to the next turn.
		const webSearchTool = createWebSearchTool({
			keys: Object.fromEntries(SEARCH_PROVIDER_IDS.map((id) => [id, deps.resolveApiKey?.(id)])) as Partial<Record<SearchProviderId, string>>,
			count: config.tools.webSearch.count,
			...(deps.fetch ? { fetch: deps.fetch } : {}),
		});
		if (webSearchTool) baseTools.push(webSearchTool);
		// ask_user only where someone can answer: a root run (not a rollout) whose prompter is interactive and implements ask.
		// Headless, eval and optimize runs never see it, so they cannot block waiting on a person.
		if (depth === 0 && !rollout && deps.prompter.interactive && deps.prompter.ask) baseTools.push(createAskUserTool({ prompter: deps.prompter }));
		const toolCtx: RunToolContext = {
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
			toolSpanId: (id) => toolSpans.get(id) ?? null,
			recordTaskGraph: (record) => taskGraphs.push(record),
			addChildCost: (usd, unknown, approvalUsd = 0) => {
				childCost += usd;
				approvalCost += approvalUsd;
				costUnknown ||= unknown;
			},
			sessionId,
			optimRunId,
			rolloutCandidate,
			approvals,
		};
		for (const factory of extraToolFactories) baseTools.push(...factory(toolCtx));
		// Retrieval at run start (spec §8.3); the query embedding is charged to this run like any of its calls.
		memoryDeps = {
			env,
			recorder,
			parentSpanId: rootSpan,
			budget,
			signal: input.signal ?? new AbortController().signal,
			charge: (usd, unknown) => {
				recordSpend(db, rootRunId, usd, now(), sessionId, optimRunId);
				ownCost += usd;
				costUnknown ||= unknown;
			},
		};
		// Retrieval starts before the MCP tools load, so the query embedding runs during that wait.
		const retrieval = !input.memoryContext && !input.signal?.aborted ? retrieveRunMemories(memoryDeps, request.instruction, ["user", "global", ...(request.projectDir ? [projectScope(request.projectDir)] : []), ...(skill ? [`skill:${skill.name}`] : [])]) : null;
		retrieval?.catch(() => undefined); // awaited below; a rejection while the MCP tools load is not unhandled
		// Servers marked `deferred` start only when the agent attaches them, so their tool definitions stay out of runs that never use them.
		const deferredMcp = deps.mcp ? Object.entries(config.mcp.servers).filter(([, server]) => server.deferred === true).map(([name]) => name) : [];
		/** Tools of servers the agent attached during the current step; `prepareNextTurnWithContext` adds them to the run. */
		const attachedMcpTools: AgentTool<any>[] = [];
		if (deps.mcp) baseTools.push(...(await deps.mcp.tools(deferredMcp.length > 0 ? { except: deferredMcp } : undefined)));
		if (deps.mcp && deferredMcp.length > 0) {
			baseTools.push(
				createAttachMcpTool({
					hub: deps.mcp,
					servers: deferredMcp,
					onAttach: (added) =>
						attachedMcpTools.push(...added.map((t) => withToolErrorCodes(toolDescriptionOverrides.has(t.name) ? { ...t, description: toolDescriptionOverrides.get(t.name) as string } : t))),
				}),
			);
		}
		const tools = baseTools
			.filter((t) => !request.exploreOnly || EXPLORE_TOOLS.has(t.name))
			.map((t) => (toolDescriptionOverrides.has(t.name) ? { ...t, description: toolDescriptionOverrides.get(t.name) as string } : t))
			.map(withToolErrorCodes);

		if (input.memoryContext) {
			// load_skill adds to `ids`, so the run works on its own copy.
			memoryContext = { ...input.memoryContext, ids: new Set(input.memoryContext.ids) };
		} else if (retrieval) {
			memoryContext = await retrieval;
			input.onMemoryContext?.({ ...memoryContext, ids: new Set(memoryContext.ids) });
		}
		// The run directory keeps the memories the run started with (spec §5.1 `context/`).
		if (memoryContext.block) runDir.writeContext("memories.md", memoryContext.block);

		const systemPrompt = renderSystemPrompt({
			systemPrompt: systemPromptText,
			plannerPrompt: tools.some((t) => t.name === "spawn") ? plannerPromptText : null,
			webSearch: tools.some((t) => t.name === "web_search"),
			workspace,
			...(rollout ? {} : { wikisDir: deps.paths.homeRoot }),
			skillIndex: formatSkillIndex(deps.skills),
			...(rollout ? {} : { environment: environmentBlock({ ...(request.projectDir ? { projectDir: request.projectDir } : {}), now: new Date(), workspaceShared: sharedWorkspace !== null, ...(process.env.SHELL ? { shell: process.env.SHELL } : {}) }) }),
			...(request.projectDir && !rollout ? { projectInstructions: loadProjectInstructions(request.projectDir, config.instructions).block } : {}),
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

		const overrides = config.pricingOverrides;

		/** Charges one priced call to this run: its budget, its own cost, its token totals and the spend ledger. */
		const chargeCall = (callModel: Model<Api>, msg: AssistantMessage) => {
			const priced = priceUsage(callModel, msg.usage, overrides);
			budget.charge(priced.costUsd);
			recordSpend(db, rootRunId, priced.costUsd, now(), sessionId, optimRunId);
			ownCost += priced.costUsd;
			costUnknown ||= priced.costUnknown;
			tokensIn += msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
			tokensOut += msg.usage.output;
			deps.onEvent?.({
				type: "llm_end",
				runId,
				depth,
				costUsd: priced.costUsd,
				costUnknown: priced.costUnknown,
				tokensIn: msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite,
				tokensOut: msg.usage.output,
			});
			return priced;
		};

		const summarize = async (req: { system: string; text: string }): Promise<string> => {
			const role = config.models.s1;
			const summaryModel = env.registry.get(role.provider, role.id);
			const effort = env.registry.clampEffort(summaryModel, role.effort ?? "off");
			const estimate = estimateCallCostUsd(summaryModel, overrides, req.system.length + req.text.length, config.budgets.estimateOutputTokens);
			if (!budget.canAfford(estimate)) {
				throw new NexoError({
					code: "BUDGET_EXCEEDED",
					message: `The run budget cannot cover the compaction call (estimated $${estimate.toFixed(4)}, $${budget.remainingUsd().toFixed(4)} left)`,
					hint: budgetExhaustedError(budget, input.budgetLimit ?? "run", sessionId !== null && !parent).hint,
				});
			}
			const span = recorder.start({
				kind: "compaction",
				name: summaryModel.id,
				parentSpanId: rootSpan,
				model: summaryModel.id,
				provider: summaryModel.provider,
				tier: "s1",
				effort,
				modelSource: "default",
			});
			deps.onEvent?.({ type: "compaction_start", runId, depth });
			let costUsd = 0;
			let ok = false;
			try {
				const context = normalizeContext({ systemPrompt: req.system, messages: [{ role: "user", content: req.text, timestamp: now().getTime() }] });
				const stream = await env.streamFn(summaryModel, context, { reasoning: effort === "off" ? undefined : effort, signal: input.signal });
				const msg = await stream.result();
				const priced = chargeCall(summaryModel, msg);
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
					attrs: { stopReason: msg.stopReason, errorMessage: msg.errorMessage, summary: deps.redact(summary) },
				});
				if (msg.stopReason === "aborted") throw new NexoError({ code: "INTERNAL", message: "The compaction call was aborted" });
				if (failed) throw classifyProviderError(msg.errorMessage ?? "Provider error");
				ok = true;
				return summary;
			} catch (caught) {
				if (recorder.get(span)?.status === "running") recorder.finish(span, { status: "error", attrs: { error: deps.redact(toErrorPayload(caught)) } });
				throw caught;
			} finally {
				deps.onEvent?.({ type: "compaction_end", runId, depth, ok, costUsd });
			}
		};

		let history: Message[] = (request.history ?? []).filter((m) => m.role !== "system");
		if (request.prepareHistory && !input.signal?.aborted) {
			const tokensFor = (messages: readonly Message[]) =>
				Math.ceil(requestChars([...messages, { role: "user", content: request.instruction, timestamp: 0 }], tools) / 4);
			history = (await request.prepareHistory({ history, model, estimateTokens: tokensFor, summarize, signal: input.signal })).filter(
				(m) => m.role !== "system",
			);
		}

		const approvedBy = new Map<string, string>();
		let classify: ReturnType<typeof createApprovalClassifier> | null = null;
		/** Tool calls whose `beforeToolCall` has begun, and approver verdicts started ahead of theirs, by tool call id. */
		const startedCalls = new Set<string>();
		const earlyVerdicts = new Map<string, { signature: string; verdict: Promise<ApprovalVerdict> }>();
		/**
		 * pi authorizes the tool calls of one assistant message one after another, so a message with several calls would
		 * wait for one approver call per tool in sequence. While the first is being authorized, the approver is started
		 * for the rest that will need it; each call's own authorization then picks its verdict up. Policy, session rules
		 * and the loop guards still run per call, in order, and a verdict nobody collects is only a wasted approver call.
		 */
		const prefetchApprovals = (message: AssistantMessage, signal?: AbortSignal): void => {
			const classifier = classify;
			if (!classifier || !approvals || approvals.allowAll) return;
			const rules = approvals.sessionRules();
			for (const block of message.content) {
				if (earlyVerdicts.size >= APPROVAL_PREFETCH_MAX) return;
				if (block.type !== "toolCall" || startedCalls.has(block.id) || earlyVerdicts.has(block.id)) continue;
				const args: unknown = block.arguments;
				if (env.policy.decide(block.name, args).action !== "ask") continue;
				if (rules.some((rule) => matchesSessionRule(rule, block.name, args))) continue;
				const command = block.name === "bash" && typeof block.arguments.command === "string" ? block.arguments.command : null;
				if (command !== null && isReadOnlyCommand(command)) continue;
				if (command !== null && bashSegments(env.policy.decide, command, rules, true)?.pending.length === 0) continue;
				earlyVerdicts.set(block.id, { signature: `${block.name}:${stableJson(args)}`, verdict: classifier(block.name, args, block.id, signal) });
			}
		};
		let lastTrimCleared = 0;
		/** completedCalls when the tool-call cap was first passed; tool calls from a later model reply end the run. */
		let loopCapWarnedAt: number | null = null;
		let loopLimitHit = false;
		let toolCallCount = 0;
		let lastCallSignature = "";
		let repeatCount = 0;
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
			prepareRequest: async ({ context, model: requestModel }) => {
				const target = active.model;
				const chars = requestChars(context.messages, context.tools ?? tools);
				const estimate = estimateCallCostUsd(target, overrides, chars, config.budgets.estimateOutputTokens);
				if (!budget.canAfford(estimate)) {
					budgetExceeded = true;
					runAgent.abort();
				}
				if (requestModel.provider === target.provider && requestModel.id === target.id) return undefined;
				return { model: target, thinkingLevel: active.resolved.effort };
			},
			transformContext: async (messages) => {
				// Mid-turn relief: compaction runs only before a turn's first request, so a long tool-heavy turn clears old tool outputs instead.
				let current = messages;
				const tokens = Math.ceil(requestChars(current, tools) / 4);
				if (tokens > config.session.compactAt * active.model.contextWindow) {
					const trimmed = clearOldToolResults(current, 4);
					if (trimmed.cleared > lastTrimCleared) {
						const after = Math.ceil(requestChars(trimmed.messages, tools) / 4);
						deps.onEvent?.({ type: "context_trim", runId, depth, cleared: trimmed.cleared, tokensBefore: tokens, tokensAfter: after });
					}
					lastTrimCleared = Math.max(lastTrimCleared, trimmed.cleared);
					current = trimmed.messages;
				}
				current = limitImages(current).messages;
				current = foreignToolCallsAsText(current, active.model);
				const note = lowBudgetLine(budget);
				return note ? withBudgetLine(current, note) : current;
			},
			beforeToolCall: async ({ toolCall, args, assistantMessage }, signal) => {
				startedCalls.add(toolCall.id);
				if (budget.isExhausted()) {
					budgetExceeded = true;
					return { block: true, reason: "BUDGET_EXCEEDED: the run budget is exhausted", terminate: true };
				}
				const { maxToolCalls, repeatLimit } = config.loop;
				toolCallCount++;
				if (maxToolCalls > 0 && toolCallCount > maxToolCalls) {
					if (loopCapWarnedAt !== null && completedCalls !== loopCapWarnedAt) {
						loopLimitHit = true;
						return { block: true, reason: `LOOP_LIMIT: the run kept calling tools after passing loop.maxToolCalls (${maxToolCalls}); it ends here.`, terminate: true };
					}
					if (loopCapWarnedAt === null) {
						loopCapWarnedAt = completedCalls;
						deps.onEvent?.({ type: "loop_guard", runId, depth, toolCallId: toolCall.id, toolName: toolCall.name, kind: "max_tool_calls", count: toolCallCount - 1, limit: maxToolCalls });
					}
					return { block: true, reason: `LOOP_LIMIT: this run made ${maxToolCalls} tool calls (loop.maxToolCalls). Do not call more tools: reply now with what you have done, what you verified and what remains.` };
				}
				const signature = `${toolCall.name}:${stableJson(args)}`;
				repeatCount = signature === lastCallSignature ? repeatCount + 1 : 1;
				lastCallSignature = signature;
				if (repeatLimit > 0 && repeatCount > repeatLimit) {
					deps.onEvent?.({ type: "loop_guard", runId, depth, toolCallId: toolCall.id, toolName: toolCall.name, kind: "repeat", count: repeatCount, limit: repeatLimit });
					return { block: true, reason: `LOOP_REPEAT: ${toolCall.name} was called ${repeatCount} times in a row with identical arguments (loop.repeatLimit ${repeatLimit}). Change your approach or report the blocker.` };
				}
				const classifier = classify;
				prefetchApprovals(assistantMessage, signal);
				const auth = await env.policy.authorize(
					deps.prompter,
					toolCall.name,
					args,
					signal,
					depth > 0 ? `subagent ${runId.slice(-6)}` : undefined,
					approvals
						? {
								sessionRules: approvals.sessionRules,
								...(approvals.addSessionRule ? { addSessionRule: approvals.addSessionRule } : {}),
								...(classifier
									? {
											classify: (name: string, a: unknown, s?: AbortSignal) => {
												const early = earlyVerdicts.get(toolCall.id);
												earlyVerdicts.delete(toolCall.id);
												// Only for the arguments it judged: validation may have changed them since.
												return early && early.signature === `${name}:${stableJson(a)}` ? early.verdict : classifier(name, a, toolCall.id, s);
											},
										}
									: {}),
								allowAll: approvals.allowAll,
							}
						: undefined,
				);
				if (!auth.allowed) return { block: true, reason: toolErrorText(auth.error) };
				approvedBy.set(toolCall.id, auth.by);
				if (auth.by === "auto" || auth.by === "allow_all") deps.onEvent?.({ type: "approval", runId, depth, toolCallId: toolCall.id, toolName: toolCall.name, reason: deps.redact(auth.reason ?? "") });
				return undefined;
			},
			afterToolCall: async ({ toolCall, result }) => {
				const text = contentText(result.content);
				const spanId = toolSpans.get(toolCall.id);
				if (text.length <= TOOL_RESULT_INLINE_LIMIT || !spanId) return undefined;
				const payloadRef = runDir.writeToolOutput(spanId, text);
				toolPayloadRefs.set(toolCall.id, payloadRef);
				const pointer = `${TOOL_OUTPUT_PREFIX}${payloadRef.slice("tool_outputs/".length)}`;
				const nonText = result.content.filter((block) => block.type !== "text");
				return { content: [{ type: "text", text: toolOutputExcerpt(text, pointer) }, ...nonText] };
			},
		});
		if (approvals?.auto) {
			// The approver treats the git repository the session was launched in like the workspace (git can revert changes there).
			const approverProject = request.projectDir ? gitProjectRoot(request.projectDir) : null;
			classify = createApprovalClassifier({
				env,
				recorder,
				// Approver calls are audited, not budgeted: they reserve from an unlimited budget and never touch the run's
				// budget, cost or spend ledgers (so a turn cannot run out of budget because of its approvals).
				budget: new RunBudget(Number.MAX_SAFE_INTEGER),
				charge: (callModel, msg) => {
					const priced = priceUsage(callModel, msg.usage, overrides);
					approvalCost += priced.costUsd;
					return priced;
				},
				parentSpanId: (toolCallId) => toolSpans.get(toolCallId) ?? turnSpan ?? rootSpan,
				context: () => ({
					request: approvals.userRequest,
					...(depth > 0 ? { task: request.instruction } : {}),
					recent: runAgent.state.messages.filter((m) => m.role !== "system") as Message[],
					...(approverProject ? { project: approverProject } : {}),
					workspace,
					...(depth > 0 ? { label: `subagent ${runId.slice(-6)}` } : {}),
				}),
			});
		}
		s2RequestUsd = () => estimateCallCostUsd(escalationTarget, overrides, requestChars(runAgent.state.messages, tools), config.budgets.estimateOutputTokens);
		agent = runAgent;
		seededCount = runAgent.state.messages.length;

		// Steered texts in the order they were queued; the agent takes them one at a time between steps.
		const pendingSteer: string[] = [];
		let sawPrompt = false;
		request.onSteeringReady?.({
			steer: (text, images) => {
				pendingSteer.push(text);
				runAgent.steer({ role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() } as AgentMessage);
			},
			clear: () => {
				pendingSteer.length = 0;
				runAgent.clearSteeringQueue();
			},
		});

		let turnIndex = 0;
		runAgent.subscribe((event: AgentEvent) => {
			switch (event.type) {
				case "turn_start":
					turnSpan = recorder.start({ kind: "turn", name: `turn ${++turnIndex}`, parentSpanId: rootSpan });
					break;
				case "message_start":
					// The first user message is the instruction; later ones are steered messages being injected.
					if (event.message.role === "user") {
						if (!sawPrompt) sawPrompt = true;
						else {
							const text = pendingSteer.shift();
							if (text !== undefined) {
								steered.push(text);
								deps.onEvent?.({ type: "steer_injected", runId, depth, text: deps.redact(text) });
							}
						}
					}
					if (event.message.role === "assistant") {
						if (llmSpan) recorder.finish(llmSpan, { status: "error", attrs: { reason: "superseded by a new assistant message" } });
						llmStartedAt = now().getTime();
						llmFirstChunkMs = null;
						llmFirstTextMs = null;
						llmSpan = recorder.start({
							kind: "llm_call",
							name: active.model.id,
							parentSpanId: turnSpan ?? rootSpan,
							model: active.model.id,
							provider: active.model.provider,
							tier: active.resolved.role ?? "custom",
							effort: active.resolved.effort,
							modelSource: active.resolved.source,
						});
					}
					break;
				case "message_update": {
					const kind = event.assistantMessageEvent.type;
					if (kind === "text_delta" || kind === "thinking_delta" || kind === "toolcall_delta") llmFirstChunkMs ??= now().getTime() - llmStartedAt;
					if (event.assistantMessageEvent.type === "thinking_delta" && event.assistantMessageEvent.delta) deps.onEvent?.({ type: "thinking_delta", runId, depth, delta: event.assistantMessageEvent.delta });
					if (event.assistantMessageEvent.type === "text_delta") {
						llmFirstTextMs ??= now().getTime() - llmStartedAt;
						deps.onEvent?.({ type: "text_delta", runId, depth, delta: event.assistantMessageEvent.delta });
					}
					break;
				}
				case "message_end": {
					if (event.message.role !== "assistant" || !llmSpan) break;
					const msg = event.message as AssistantMessage;
					if (msg.stopReason !== "error" && msg.stopReason !== "aborted") completedCalls++;
					const priced = chargeCall(active.model, msg);
					const content = deps.redact(recordedContent(msg));
					const contentJson = JSON.stringify(content);
					const contentRef = contentJson.length > TOOL_RESULT_INLINE_LIMIT ? runDir.writeToolOutput(llmSpan, contentJson) : null;
					recorder.finish(llmSpan, {
						status: msg.stopReason === "error" || msg.stopReason === "aborted" ? "error" : "ok",
						tokensIn: msg.usage.input,
						tokensOut: msg.usage.output,
						cacheRead: msg.usage.cacheRead,
						cacheWrite: msg.usage.cacheWrite,
						costUsd: priced.costUsd,
						costUnknown: priced.costUnknown,
						payloadRef: contentRef,
						attrs: {
							stopReason: msg.stopReason,
							errorMessage: msg.errorMessage,
							responseModel: msg.responseModel,
							// Time to the first streamed output (thinking included) and to the first answer text; absent when nothing streamed.
							firstChunkMs: llmFirstChunkMs ?? undefined,
							firstTextMs: llmFirstTextMs ?? undefined,
							content: contentRef ? undefined : content,
						},
					});
					llmSpan = null;
					break;
				}
				case "tool_execution_start": {
					const kind = event.toolName === "load_skill" ? "skill_load" : "tool_call";
					toolSpans.set(event.toolCallId, recorder.start({ kind, name: event.toolName, parentSpanId: turnSpan ?? rootSpan, attrs: { args: deps.redact(event.args) } }));
					deps.onEvent?.({ type: "tool_start", runId, depth, toolName: event.toolName, toolCallId: event.toolCallId, args: deps.redact(event.args) });
					break;
				}
				case "tool_execution_end": {
					const text = contentText((event.result as { content?: unknown } | undefined)?.content);
					const output = deps.redact(text);
					deps.onEvent?.({
						type: "tool_end",
						runId,
						depth,
						toolName: event.toolName,
						toolCallId: event.toolCallId,
						isError: event.isError,
						durationMs: event.durationMs ?? 0,
						preview: output.slice(0, TOOL_END_PREVIEW_CHARS),
						output,
					});
					const spanId = toolSpans.get(event.toolCallId);
					if (spanId) {
						const payloadRef = toolPayloadRefs.get(event.toolCallId) ?? null;
						recorder.finish(spanId, {
							status: event.isError ? "error" : "ok",
							payloadRef,
							attrs: {
								durationMs: event.durationMs,
								result: payloadRef ? undefined : output,
								approvedBy: approvedBy.get(event.toolCallId),
								...imagesAttr(runDir, `tool_outputs/${spanId}-image`, (event.result as { content?: unknown } | undefined)?.content),
							},
						});
					}
					const failures = monitor.toolResult(event.isError);
					if (failures) escalate(failures, "mid_run");
					break;
				}
				case "turn_end": {
					if (turnSpan) recorder.finish(turnSpan, { status: "ok" });
					turnSpan = null;
					const calls = event.message.role === "assistant" ? (event.message as AssistantMessage).content : [];
					const argsOf = (id: string) => {
						const call = calls.find((b) => b.type === "toolCall" && b.id === id);
						return JSON.stringify(call?.type === "toolCall" ? call.arguments : null);
					};
					const stagnation = monitor.turnEnd(event.toolResults.map((r) => `${r.toolName}\u0000${argsOf(r.toolCallId)}\u0000${contentText(r.content)}`));
					if (stagnation) escalate(stagnation, "mid_run");
					break;
				}
				default:
					break;
			}
		});

		/** Sends one prompt (the instruction, or a continuation), retries retryable provider errors, and sets status and output. */
		const drive = async (text: string, images?: ImageContent[]): Promise<void> => {
			await runAgent.prompt(text, images && images.length > 0 ? images : undefined);
			// Retries are counted per streak of consecutive failures: a successful call since the last retry starts over.
			let attempt = 0;
			let waitedMs = 0;
			let formatFailures = 0;
			let succeededCalls = completedCalls;
			for (;;) {
				const last = lastAssistant(runAgent.state.messages);
				if (!last || last.stopReason !== "error" || isContextOverflow(last) || !isRetryableProviderMessage(last)) break;
				if (completedCalls !== succeededCalls) {
					attempt = 0;
					waitedMs = 0;
					formatFailures = 0;
					succeededCalls = completedCalls;
				}
				if (isFormatFailure(last) && ++formatFailures > FORMAT_RETRIES) break;
				attempt++;
				const providerCfg = config.providers[active.model.provider] ?? {};
				if (input.signal?.aborted || budgetExceeded) break;
				const delay = providerRetryDelayMs(attempt, last.errorMessage ?? "", providerCfg);
				if (!withinRetryLimits(attempt, waitedMs + delay, providerCfg)) break;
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
				error = budgetExhaustedError(budget, input.budgetLimit ?? "run", sessionId !== null && !parent).toPayload();
			} else if (loopLimitHit) {
				status = "failed";
				error = new NexoError({
					code: "LOOP_LIMIT",
					message: `The run passed loop.maxToolCalls (${config.loop.maxToolCalls}) and kept calling tools after it was asked to report`,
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
			await drive(request.instruction, request.images);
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
					charge: chargeCall,
					rubric,
					generators: () => [...usedModels.values()],
					signal: input.signal,
				};
				for (let round = 0; status === "succeeded" && !input.signal?.aborted; round++) {
					const scoreInput = {
						runId,
						instruction: scoredInstruction(request.instruction, steered),
						finalOutput: output,
						runDir: runDir.root,
						workspace,
						trajectory: summarizeSpans(listSpans(db, runId)),
						...(rollout?.reference ? { reference: rollout.reference } : {}),
					};
					// The self-check only feeds escalation, so it is skipped when an escalation could not happen anyway.
					const selfCheck = selfCheckOn && !optimRunId && currentBlock() === null ? await runSelfCheck(scoring, active.model, active.resolved.effort, active.resolved.role ?? "custom", scoreInput) : null;
					latestScores = await runScoringRound(scoring, plan, scoreInput, round);
					scoreRows.push(...latestScores);
					const judge = latestScores.find((r) => r.scorerType === "llm_judge" && r.status === "ok");
					const signals = endOfRunSignals(policy, {
						selfCheck,
						failedDeterministic: latestScores.filter((r) => r.scorerKind === "deterministic" && r.status === "ok" && r.passed === false).map((r) => r.scorerName),
						judgeScore: judge?.value ?? null,
					});
					const first = signals[0];
					// A rollout's quality is its single scoring round: an S2 continuation would be prompted with judge rationales written against the case reference.
					if (!first || optimRunId || input.signal?.aborted) break;
					const combined: EscalationSignal = { trigger: first.trigger, reason: signals.map((x) => x.reason).join("; ") };
					// A continuation that fails or runs out of budget keeps the answer that was scored, and the model that wrote it;
					// an abort still aborts the run.
					const before: { output: string; status: RunStatus; error: ErrorPayload | null; active: typeof active } = { output, status, error, active };
					const escalationSpan = escalate(combined, "end_of_run");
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
							active = before.active;
							budgetExceeded = false;
							continuationFailure = continuationError;
							deps.onEvent?.({
								type: "escalation_failed",
								runId,
								depth,
								trigger: combined.trigger,
								error: { code: continuationError.code, message: continuationError.message },
								model: `${active.model.provider}/${active.model.id}`,
								effort: active.resolved.effort,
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
	const totalCost = ownCost + childCost;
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
	for (const open of [llmSpan, turnSpan]) {
		if (open) attempt("closing open span", () => recorder.finish(open, { status: "error", attrs: { reason: `run ended: ${status}` } }));
	}
	if (runSpan) {
		const span = runSpan;
		attempt("finishing run span", () => recorder.finish(span, { status: spanStatus, costUsd: 0, attrs: { status, totalCostUsd: totalCost } }));
	}
	const finalJson = runJson(status, output, safeError);
	attempt("writing run.json", () => runDir.writeRunJson(finalJson));
	attempt("updating run row", () =>
		updateRun(db, runId, {
			status,
			endedAt: finalJson.endedAt,
			costUsd: totalCost,
			costUnknown,
			tokensIn,
			tokensOut,
			error: safeError,
			modelFinal: `${active.resolved.provider}/${active.resolved.id}`,
			tierFinal: active.resolved.role,
			escalations,
		}),
	);
	// Online learning (spec §7.1 step 6, §8.1): a root run that was not interrupted gets a reflect job; it runs later, in a
	// worker. Optimization rollouts are never learned from.
	if (!parent && !optimRunId && config.learning.enabled && status !== "aborted") {
		attempt("enqueueing the learn job", () => enqueueLearnJob(db, { runId, trigger: "run_end" }, now().toISOString()));
	}
	attempt("run_end event", () => deps.onEvent?.({ type: "run_end", runId, depth, status, costUsd: totalCost, ...(error ? { error: { code: error.code, message: deps.redact(error.message) } } : {}) }));
	logger.info("run finished", { status, cost_usd: totalCost, approval_cost_usd: approvalCost });
	const messages = agent ? newMessages(agent.state.messages, seededCount) : [];
	return {
		trajectoryId: runId,
		runDir: runDir.root,
		status,
		output,
		costUsd: totalCost,
		costUnknown,
		approvalCostUsd: approvalCost,
		...(safeError ? { error: safeError } : {}),
		messages,
		model: modelInfo(active.model, active.resolved),
		...(scoreRows.length > 0 ? { scores: latestScores } : {}),
		escalations,
		...(continuationFailure ? { continuationError: continuationFailure } : {}),
	};
}

function modelInfo(model: Model<Api>, resolved: ResolvedModel): RunModelInfo {
	return { provider: model.provider, id: model.id, effort: resolved.effort, contextWindow: model.contextWindow, role: resolved.role ?? null };
}

/** The pi messages appended after the seeded system prompt and history, without system messages. */
function newMessages(messages: readonly AgentMessage[], seededCount: number): Message[] {
	return messages.slice(seededCount).filter((m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult");
}

const IMAGE_FILE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** Saves images into the run directory as `<prefix>-<n>.<ext>` and returns their relative paths; a failed write is skipped. */
function saveImages(runDir: RunDir, prefix: string, images: readonly { data: string; mimeType: string }[]): string[] {
	return images.flatMap((image, i) => {
		try {
			return [runDir.writeImage(`${prefix}-${i + 1}.${IMAGE_FILE_EXTENSIONS[image.mimeType] ?? "png"}`, image.data)];
		} catch {
			return [];
		}
	});
}

/** `{ images: [paths] }` for a tool result that returned images (saved under `prefix`), else nothing. */
function imagesAttr(runDir: RunDir, prefix: string, content: unknown): { images?: string[] } {
	if (!Array.isArray(content)) return {};
	const images = content.filter((b): b is { type: "image"; data: string; mimeType: string } => b?.type === "image" && typeof b.data === "string");
	if (images.length === 0) return {};
	const paths = saveImages(runDir, prefix, images);
	return paths.length > 0 ? { images: paths } : {};
}
