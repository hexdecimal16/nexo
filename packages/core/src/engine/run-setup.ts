import { realpathSync, statSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isModelAllowed, type ModelChoice, type ResolvedModel, resolveModel, type RouterPolicy } from "@nexo/router";
import type { Skill } from "@nexo/skills";
import {
	type ArtifactKind,
	type ArtifactRow,
	type ArtifactSetMember,
	createArtifactSet,
	type Db,
	ensureManualArtifact,
	type RunDir,
} from "@nexo/store";
import { NexoError, type Redactor } from "@nexo/telemetry";
import type { NexoConfig } from "../config/schema.ts";
import type { RunBudget } from "../cost/budget.ts";
import { loadJudgeRubric, loadRouterPolicy } from "../scoring/sources.ts";
import { DEFAULT_PLANNER_PROMPT, DEFAULT_SYSTEM_PROMPT } from "./prompts.ts";
import type { EngineEnv, ParentLink, RunRequest } from "./run.ts";

export interface RunModels {
	/** The model the run starts on. */
	model: Model<Api>;
	resolved: ResolvedModel;
	/** The S2 model an escalation switches to. */
	escalationTarget: Model<Api>;
}

/**
 * The model a run starts on: the user's choice or the skill's pin for a root run, the parent's choice for a subagent,
 * else the router. A session turn after one that stopped on S2 starts on S2, as if already escalated. Throws for an
 * unknown model.
 */
export function resolveRunModels(env: EngineEnv, request: RunRequest, budget: RunBudget, parent: ParentLink | undefined, skill: Skill | undefined): RunModels {
	const { config } = env.deps;
	const pin = request.skill ? config.skills.pins[request.skill] : undefined;
	const user: ModelChoice = { model: (parent ? undefined : request.model) ?? pin?.model, effort: (parent ? undefined : request.effort) ?? pin?.effort };
	const parentChoice: ModelChoice | undefined = parent ? { model: request.model, effort: request.effort } : undefined;
	let resolved = resolveModel({
		user,
		parent: parentChoice,
		skill: skill ? { model: skill.meta.model, effort: skill.meta.effort, allowed: skill.meta.modelAllowed } : undefined,
		roles: { s1: config.models.s1, s2: config.models.s2 },
		remainingFraction: parent ? parent.parentRemainingFraction : budget.remainingFraction(),
	});
	let model = env.registry.get(resolved.provider, resolved.id);
	resolved = { ...resolved, effort: env.registry.clampEffort(model, resolved.effort) };
	const escalationTarget = env.registry.get(config.models.s2.provider, config.models.s2.id);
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
	return { model, resolved, escalationTarget };
}

/** The shared workspace a run edits in place, or null when it uses its own isolated run workspace. */
export function resolveSharedWorkspace(request: RunRequest, parent: ParentLink | undefined): string | null {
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

/** Where a run records the versions of its artifacts. */
export interface ArtifactSource {
	db: Db;
	redact: Redactor;
}

/** The version of an artifact with a source (SKILL.md, a built-in prompt): the source text as the active manual version. */
export function versionOf(src: ArtifactSource, kind: ArtifactKind, name: string, source: string, nowIso: string): ArtifactRow {
	return ensureManualArtifact(src.db, kind, name, src.redact(source), nowIso);
}

/** Records the version of `skill` a run uses: its SKILL.md as the active manual version. */
export function skillVersion(src: ArtifactSource, skill: Skill, nowIso: string): ArtifactRow {
	return versionOf(src, "skill", skill.name, skill.content, nowIso);
}

export interface SnapshotInput {
	src: ArtifactSource;
	config: NexoConfig;
	runDir: RunDir;
	/** The `--skill` skill. */
	skill: Skill | undefined;
	/** The skill's active playbook when the run starts with `--skill` (spec §6). */
	startPlaybook: ArtifactRow | undefined;
	/** True when an LLM judge scores the run, so it needs the judge rubric. */
	judged: boolean;
	nowIso: string;
}

/** The artifact versions a run uses, recorded as its artifact set. */
export interface RunArtifacts {
	artifactSetId: string;
	systemPrompt: string;
	plannerPrompt: string;
	/** The `--skill` skill. */
	skill: Skill | undefined;
	policy: RouterPolicy;
	/** The judge rubric; empty when no judge scores the run. */
	rubric: string;
}

/** Snapshots the exact artifacts a run uses: the artifact set in the DB and the texts under the run's `artifacts/`. */
export function snapshotArtifacts(input: SnapshotInput): RunArtifacts {
	const { src, config, runDir, skill, startPlaybook, nowIso } = input;
	const { db } = src;
	const members: ArtifactSetMember[] = [];
	const addMember = (artifact: ArtifactRow) => members.push({ kind: artifact.kind, name: artifact.name, artifactId: artifact.id, version: artifact.version });
	/** Adds the version to the artifact set and writes the text the run uses into `artifacts/`. */
	const snapshot = (artifact: ArtifactRow, content: string, relPath: string) => {
		addMember(artifact);
		runDir.writeArtifact(relPath, content);
	};
	snapshot(versionOf(src, "system_prompt", "default", DEFAULT_SYSTEM_PROMPT, nowIso), DEFAULT_SYSTEM_PROMPT, "system_prompt.md");
	snapshot(versionOf(src, "planner_prompt", "default", DEFAULT_PLANNER_PROMPT, nowIso), DEFAULT_PLANNER_PROMPT, "planner_prompt.md");
	if (skill) snapshot(skillVersion(src, skill, nowIso), skill.content, `skills/${skill.name}/SKILL.md`);
	if (skill && startPlaybook?.content.trim()) snapshot(startPlaybook, startPlaybook.content, `playbooks/${skill.name}.md`);
	const routerPolicy = loadRouterPolicy(db, config, nowIso, src.redact);
	snapshot(routerPolicy.artifact, routerPolicy.artifact.content, "router_policy.json");
	let rubric = "";
	if (input.judged) {
		const judgeRubric = loadJudgeRubric(db, config, nowIso, src.redact);
		rubric = judgeRubric.rubric;
		snapshot(judgeRubric.artifact, judgeRubric.artifact.content, "judge_rubric.md");
	}
	return {
		artifactSetId: createArtifactSet(db, members, nowIso),
		systemPrompt: DEFAULT_SYSTEM_PROMPT,
		plannerPrompt: DEFAULT_PLANNER_PROMPT,
		skill,
		policy: routerPolicy.policy,
		rubric,
	};
}
