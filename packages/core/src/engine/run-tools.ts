import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createLoadSkillTool, type LoadSkillToolOptions } from "@nexo/skills";
import { type RunDir, sessionRunDirs } from "@nexo/store";
import { type ChangeTracker, createAskUserTool, createBuiltinTools, createWebSearchTool, type FileLeases, SEARCH_PROVIDER_IDS, type SearchProviderId } from "@nexo/tools";
import { withToolErrorCodes } from "./errors.ts";
import { createAttachMcpTool } from "./mcp-attach.ts";
import type { EngineEnv, ExtraToolsFactory, RunToolContext } from "./run.ts";

/** The tools an explore-mode subagent keeps: read-only research. */
const EXPLORE_TOOLS: ReadonlySet<string> = new Set(["read", "web_fetch", "web_search", "load_skill"]);

export interface RunToolsInput {
	env: EngineEnv;
	runId: string;
	runDir: RunDir;
	depth: number;
	/** The directory the run's file tools work in. */
	workspace: string;
	sharedWorkspace: string | null;
	leases: FileLeases;
	changeTracker: ChangeTracker | null;
	sessionId: string | null;
	/** True for an optimization rollout: no wikis, no ask_user. */
	rollout: boolean;
	/** Explore-mode subagent: read-only tools only. */
	exploreOnly: boolean;
	/** What extra tool factories (the spawn tool) get. */
	toolCtx: RunToolContext;
	extraToolFactories: readonly ExtraToolsFactory[];
	/** Descriptions that replace a tool's own. */
	descriptionOverrides: ReadonlyMap<string, string>;
	/** How load_skill serves a skill: the version in use, what loading it does and what is appended to it. */
	loadSkill: Omit<LoadSkillToolOptions, "catalog">;
	/** Called with the tools of a deferred MCP server the agent attached, ready to add to the run. */
	onMcpAttach: (tools: AgentTool<any>[]) => void;
}

/**
 * The tools of one run: the built-ins, load_skill, web_search when a search provider has a key, ask_user where someone
 * can answer, the extra tools (spawn), and the MCP tools. Servers marked `deferred` start only when the agent attaches
 * them, so their tool definitions stay out of runs that never use them.
 */
export async function buildRunTools(input: RunToolsInput): Promise<AgentTool<any>[]> {
	const { env, runDir, sessionId, descriptionOverrides } = input;
	const { deps } = env;
	const { config, db } = deps;
	const described = (t: AgentTool<any>): AgentTool<any> => {
		const description = descriptionOverrides.get(t.name);
		return description === undefined ? t : { ...t, description };
	};
	const tools: AgentTool<any>[] = [
		...createBuiltinTools({
			workspaceRoot: input.workspace,
			holder: input.runId,
			leases: input.leases,
			changeTracker: input.changeTracker ?? undefined,
			bashTimeoutMs: config.tools.bashTimeoutMs,
			nexoHome: deps.paths.home,
			...(input.sharedWorkspace ? {} : { runWorkspace: runDir.workspaceDir }),
			...(input.rollout ? {} : { wikiRoots: [deps.paths.homeRoot] }),
			toolOutputsDir: runDir.toolOutputsDir,
			// Large-output pointers in a session's history name files saved by earlier turns' runs.
			earlierToolOutputsDirs: sessionId
				? () => sessionRunDirs(db, sessionId).filter((dir) => dir !== runDir.root).map((dir) => join(dir, "tool_outputs"))
				: undefined,
		}),
		createLoadSkillTool({ catalog: deps.skills, ...input.loadSkill }),
	];
	// web_search exists only when a search provider has a key; keys are read per run, so a key set mid-session applies to the next turn.
	const webSearchTool = createWebSearchTool({
		keys: Object.fromEntries(SEARCH_PROVIDER_IDS.map((id) => [id, deps.resolveApiKey?.(id)])) as Partial<Record<SearchProviderId, string>>,
		count: config.tools.webSearch.count,
		...(deps.fetch ? { fetch: deps.fetch } : {}),
	});
	if (webSearchTool) tools.push(webSearchTool);
	// ask_user only where someone can answer: a root run (not a rollout) whose prompter is interactive and implements ask.
	// Headless, eval and optimize runs never see it, so they cannot block waiting on a person.
	if (input.depth === 0 && !input.rollout && deps.prompter.interactive && deps.prompter.ask) tools.push(createAskUserTool({ prompter: deps.prompter }));
	for (const factory of input.extraToolFactories) tools.push(...factory(input.toolCtx));
	const deferredMcp = deps.mcp ? Object.entries(config.mcp.servers).filter(([, server]) => server.deferred === true).map(([name]) => name) : [];
	if (deps.mcp) tools.push(...(await deps.mcp.tools(deferredMcp.length > 0 ? { except: deferredMcp } : undefined)));
	if (deps.mcp && deferredMcp.length > 0) {
		tools.push(createAttachMcpTool({ hub: deps.mcp, servers: deferredMcp, onAttach: (added) => input.onMcpAttach(added.map((t) => withToolErrorCodes(described(t)))) }));
	}
	return tools.filter((t) => !input.exploreOnly || EXPLORE_TOOLS.has(t.name)).map(described).map(withToolErrorCodes);
}
