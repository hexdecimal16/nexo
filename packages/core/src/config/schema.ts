import { ScorerSpecSchema } from "@nexo/scorers";
import { type Static, Type } from "typebox";

/** Written out literally so the static type is the union of effort names; a test checks it accepts exactly `EFFORTS`. */
export const EffortSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

const ModelSpecSchema = Type.Object(
	{ provider: Type.String({ minLength: 1 }), id: Type.String({ minLength: 1 }), effort: Type.Optional(EffortSchema) },
	{ additionalProperties: false },
);
/**
 * An OpenAI-compatible embeddings endpoint (`POST {baseUrl}/embeddings`); `baseUrl` defaults to OpenAI's for provider
 * `openai`. Provider `google-vertex` uses the Vertex AI API instead and takes no `baseUrl`.
 */
const EmbeddingModelSchema = Type.Object(
	{
		provider: Type.String({ minLength: 1 }),
		id: Type.String({ minLength: 1 }),
		baseUrl: Type.Optional(Type.String({ pattern: "^https?://[^\\s]+$" })),
		dimensions: Type.Optional(Type.Integer({ minimum: 1, maximum: 8192 })),
	},
	{ additionalProperties: false },
);
const ModelRefSchema = Type.Object({ ref: Type.Union([Type.Literal("s1"), Type.Literal("s2")]) }, { additionalProperties: false });
/** `models.approver` by role, optionally with its own effort (default low). */
const ApproverRefSchema = Type.Object(
	{ ref: Type.Union([Type.Literal("s1"), Type.Literal("s2")]), effort: Type.Optional(EffortSchema) },
	{ additionalProperties: false },
);
const PolicyActionSchema = Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")]);
const ToolRuleSchema = Type.Object(
	{ tool: Type.String({ minLength: 1 }), match: Type.Optional(Type.String()), action: PolicyActionSchema },
	{ additionalProperties: false },
);
const NonInteractiveAskSchema = Type.Union([Type.Literal("allow"), Type.Literal("deny")]);
const LooseSection = Type.Object({}, { additionalProperties: true });
const Usd = Type.Number({ exclusiveMinimum: 0 });
/** `artifact:<kind>` (the active artifact of that kind, seeded with the built-in default) or `file:<path>`. */
const ArtifactSource = (kind: string) => Type.String({ pattern: `^(artifact:${kind}|file:.+)$` });

export const ConfigSchema = Type.Object(
	{
		models: Type.Object(
			{
				s1: ModelSpecSchema,
				s2: ModelSpecSchema,
				judge: Type.Optional(Type.Array(ModelSpecSchema)),
				reflector: Type.Optional(Type.Union([ModelSpecSchema, ModelRefSchema])),
				approver: Type.Optional(Type.Union([ModelSpecSchema, ApproverRefSchema])),
				/**
				 * The decision model: a small, fast model asked before the engine applies a fixed rule (escalate after tool
				 * failures, extend a run past loop.maxToolCalls). Absent: the fixed rules apply on their own.
				 */
				decider: Type.Optional(Type.Union([ModelSpecSchema, ApproverRefSchema])),
				embedding: Type.Optional(EmbeddingModelSchema),
			},
			{ additionalProperties: false },
		),
		providers: Type.Record(
			Type.String(),
			Type.Object(
				{
					maxConcurrent: Type.Optional(Type.Integer({ minimum: 1 })),
					maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
					retryBaseDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
					retryWindowMs: Type.Optional(Type.Integer({ minimum: 0 })),
					rateLimitBaseDelayMs: Type.Optional(Type.Integer({ minimum: 0 })),
				},
				{ additionalProperties: false },
			),
		),
		router: Type.Object(
			{ policy: ArtifactSource("router_policy"), maxEscalations: Type.Integer({ minimum: 0 }) },
			{ additionalProperties: false },
		),
		scoring: Type.Object(
			{
				enabled: Type.Boolean(),
				scorers: Type.Array(ScorerSpecSchema),
				rubric: ArtifactSource("judge_rubric"),
				passThreshold: Type.Number({ minimum: 0, maximum: 1 }),
				commandTimeoutMs: Type.Integer({ minimum: 100 }),
				/** Times failed deterministic checks go back to the same model before an escalation to S2; 0 escalates at once. */
				checkRetries: Type.Integer({ minimum: 0, maximum: 10 }),
				subagents: Type.Boolean(),
				/** Set by loadConfig: "project" when ./.nexo/config.json supplied `scorers`. A value in a config file is ignored. */
				scorersOrigin: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("project")])),
				/**
				 * Set by loadConfig: the tool policy from the user-level layers only (defaults, ~/.nexo/config.json, CLI
				 * overrides). Project-level command scorers are checked against it, so ./.nexo/config.json cannot approve its
				 * own commands. A value in a config file is ignored.
				 */
				scorerTools: Type.Optional(
					Type.Object(
						{ policy: Type.Record(Type.String(), PolicyActionSchema), rules: Type.Array(ToolRuleSchema), nonInteractiveAsk: NonInteractiveAskSchema },
						{ additionalProperties: false },
					),
				),
			},
			{ additionalProperties: false },
		),
		budgets: Type.Object(
			{
				perRunUsd: Usd,
				perSessionUsd: Usd,
				/** Share of the session cap one chat turn may spend (0 to 1); CLI runs and scoring use perRunUsd. */
				perTurnShare: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
				dailyUsd: Usd,
				monthlyUsd: Usd,
				escalationCutoff: Type.Number({ minimum: 0, maximum: 1 }),
				estimateOutputTokens: Type.Integer({ minimum: 1 }),
			},
			{ additionalProperties: false },
		),
		session: Type.Object(
			{
				compactAt: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
				/** Also compact when one S2 request with the history would cost more than this share of the turn's budget; 0 turns it off. */
				compactAtBudgetShare: Type.Number({ minimum: 0, maximum: 1 }),
				/** kiro-p keeps a run's Kiro session open between model calls and sends only the new entries (see `SessionCache`). */
				reuseKiroSession: Type.Boolean(),
				/** agy-p keeps a run's agy session open between tools turns and sends only the new entries (see `AgySessionCache`). */
				reuseAgySession: Type.Boolean(),
				/** codex-p keeps a conversation's Codex thread loaded between model calls and sends only the new entries (see `SessionCache` in codex-p.ts). */
				reuseCodexSession: Type.Boolean(),
			},
			{ additionalProperties: false },
		),
		/**
		 * Guards against a run that loops: a cap on tool calls and a limit on identical consecutive calls; 0 turns a guard
		 * off. At the cap the user (an interactive session) or `models.decider` may extend the run by `extendBy` calls, up to
		 * `maxExtensions` times. A run that stops there gets `cleanupCalls` more calls to undo what it left behind.
		 */
		loop: Type.Object(
			{
				maxToolCalls: Type.Integer({ minimum: 0 }),
				repeatLimit: Type.Integer({ minimum: 0 }),
				extendBy: Type.Integer({ minimum: 0 }),
				maxExtensions: Type.Integer({ minimum: 0 }),
				cleanupCalls: Type.Integer({ minimum: 0 }),
				/** Share of the tool-call cap left at which each request shows the agent its tool-call count (0 = never). */
				capNoticeShare: Type.Number({ minimum: 0, maximum: 1 }),
			},
			{ additionalProperties: false },
		),
		spawn: Type.Object(
			{
				maxParallelSubagents: Type.Integer({ minimum: 1 }),
				maxDepth: Type.Integer({ minimum: 0 }),
				/**
				 * Adds the planner prompt (when and how to use spawn) to runs that have the spawn tool; off keeps the tool without the
				 * nudge. Off by default: an A/B over 47 replayed instructions (2026-12-10) found no measurable difference in spawn
				 * use, judge score or Kiro credits.
				 */
				plannerPrompt: Type.Boolean(),
			},
			{ additionalProperties: false },
		),
		/** Extra instruction files (paths or globs inside the project) loaded into the prompt next to AGENTS.md / CLAUDE.md. */
		instructions: Type.Array(Type.String({ minLength: 1 })),
		skills: Type.Object(
			{
				dirs: Type.Array(Type.String({ minLength: 1 })),
				pins: Type.Record(
					Type.String(),
					Type.Object(
						{ model: Type.Optional(Type.String({ minLength: 1 })), effort: Type.Optional(EffortSchema) },
						{ additionalProperties: false },
					),
				),
			},
			{ additionalProperties: false },
		),
		tools: Type.Object(
			{
				policy: Type.Record(Type.String(), PolicyActionSchema),
				rules: Type.Array(ToolRuleSchema),
				nonInteractiveAsk: NonInteractiveAskSchema,
				autoApprove: Type.Union([Type.Literal("off"), Type.Literal("on")]),
				bashTimeoutMs: Type.Integer({ minimum: 1000 }),
				/** The `web_search` tool: on when a Brave or Tavily key is set; `count` results are returned after merging. */
				webSearch: Type.Object({ count: Type.Integer({ minimum: 1, maximum: 20 }) }, { additionalProperties: false }),
			},
			{ additionalProperties: false },
		),
		mcp: Type.Object(
			{
				/** Stdio MCP servers by name; their tools reach the agent as `mcp__<name>__<tool>`. */
				servers: Type.Record(
					Type.String(),
					Type.Object(
						{
							command: Type.String({ minLength: 1 }),
							args: Type.Optional(Type.Array(Type.String())),
							env: Type.Optional(Type.Record(Type.String(), Type.String())),
							timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
							/** Start this server only when the agent attaches it (`attach_mcp_server`), so its tool definitions stay out of runs that never use them. */
							deferred: Type.Optional(Type.Boolean()),
						},
						{ additionalProperties: false },
					),
				),
			},
			{ additionalProperties: false },
		),
		pricingOverrides: Type.Record(
			Type.String(),
			Type.Object(
				{
					input: Type.Number({ minimum: 0 }),
					output: Type.Number({ minimum: 0 }),
					cacheRead: Type.Optional(Type.Number({ minimum: 0 })),
					cacheWrite: Type.Optional(Type.Number({ minimum: 0 })),
				},
				{ additionalProperties: false },
			),
		),
		redaction: Type.Object({ patterns: Type.Array(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
		memory: Type.Object(
			{
				enabled: Type.Boolean(),
				maxTokens: Type.Integer({ minimum: 0 }),
				weights: Type.Object(
					{ relevance: Type.Number({ minimum: 0 }), importance: Type.Number({ minimum: 0 }), recency: Type.Number({ minimum: 0 }) },
					{ additionalProperties: false },
				),
				tauDays: Type.Number({ exclusiveMinimum: 0 }),
				topK: Type.Integer({ minimum: 1, maximum: 200 }),
				minRelevance: Type.Number({ minimum: 0, maximum: 1 }),
				/** Share of retrieved memories withheld from each run, to measure whether they help (`nexo memory holdout`); 0 is off. */
				holdout: Type.Number({ minimum: 0, maximum: 1 }),
			},
			{ additionalProperties: false },
		),
		learning: Type.Object(
			{
				enabled: Type.Boolean(),
				maxPlaybookItems: Type.Integer({ minimum: 1, maximum: 500 }),
				perJobUsd: Usd,
				staleMinutes: Type.Integer({ minimum: 1 }),
				drainAfterRunMs: Type.Integer({ minimum: 0 }),
			},
			{ additionalProperties: false },
		),
		telemetry: Type.Optional(LooseSection),
		ui: Type.Optional(LooseSection),
		/** `nexo remote`: the loopback port its phone pages are served on (default 4319). */
		remote: Type.Optional(Type.Object({ port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })) }, { additionalProperties: false })),
	},
	{ additionalProperties: false },
);

export type NexoConfig = Static<typeof ConfigSchema>;

export type DeepPartial<T> = T extends readonly (infer _U)[]
	? T
	: T extends object
		? { [K in keyof T]?: DeepPartial<T[K]> }
		: T;

/** Every default from spec §9 except `models`, which the user must provide. */
export const DEFAULT_CONFIG: Omit<NexoConfig, "models"> = {
	providers: {},
	router: { policy: "artifact:router_policy", maxEscalations: 1 },
	scoring: {
		enabled: true,
		scorers: [],
		rubric: "artifact:judge_rubric",
		passThreshold: 0.6,
		commandTimeoutMs: 120_000,
		checkRetries: 2,
		subagents: false,
	},
	budgets: {
		perRunUsd: 0.5,
		perSessionUsd: 5,
		perTurnShare: 0.2,
		dailyUsd: 10,
		monthlyUsd: 150,
		escalationCutoff: 0.8,
		estimateOutputTokens: 4096,
	},
	session: { compactAt: 0.8, compactAtBudgetShare: 0.2, reuseKiroSession: true, reuseAgySession: true, reuseCodexSession: true },
	loop: { maxToolCalls: 200, repeatLimit: 3, extendBy: 100, maxExtensions: 2, cleanupCalls: 10, capNoticeShare: 0 },
	spawn: { maxParallelSubagents: 4, maxDepth: 4, plannerPrompt: false },
	instructions: [],
	skills: { dirs: ["$NEXO_HOME/skills", "./.nexo/skills"], pins: {} },
	tools: {
		policy: { read: "allow", write: "allow", edit: "allow", bash: "ask", web_fetch: "ask", web_search: "allow", load_skill: "allow", spawn: "allow", ask_user: "allow", report_problem: "allow", attach_mcp_server: "allow" },
		rules: [],
		nonInteractiveAsk: "deny",
		autoApprove: "off",
		bashTimeoutMs: 120_000,
		webSearch: { count: 8 },
	},
	mcp: { servers: {} },
	pricingOverrides: {},
	redaction: { patterns: [] },
	memory: { enabled: true, maxTokens: 1500, weights: { relevance: 1, importance: 0.5, recency: 0.3 }, tauDays: 14, topK: 20, minRelevance: 0, holdout: 0 },
	learning: { enabled: true, maxPlaybookItems: 50, perJobUsd: 0.5, staleMinutes: 10, drainAfterRunMs: 30_000 },
};
