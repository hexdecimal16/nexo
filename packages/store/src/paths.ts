import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface NexoPaths {
	home: string;
	db: string;
	runs: string;
	sessions: string;
	logs: string;
	skills: string;
	config: string;
	credentials: string;
	homeRoot: string;
	/** Prompts typed in interactive sessions, for up-arrow recall across runs. */
	promptHistory: string;
	/** Password hash and signed-in phones of `nexo remote`; written with mode 600. */
	remote: string;
	/** The models the Kiro, Antigravity and Codex CLIs last listed; safe to delete. */
	cliModels: string;
}

export function resolveNexoPaths(env: NodeJS.ProcessEnv = process.env): NexoPaths {
	const home = env.NEXO_HOME ? resolve(env.NEXO_HOME) : join(homedir(), ".nexo");
	return {
		home,
		db: join(home, "nexo.db"),
		runs: join(home, "runs"),
		sessions: join(home, "sessions"),
		logs: join(home, "logs"),
		skills: join(home, "skills"),
		config: join(home, "config.json"),
		credentials: join(home, "credentials.json"),
		homeRoot: join(home, "home"),
		promptHistory: join(home, "history.jsonl"),
		remote: join(home, "remote.json"),
		cliModels: join(home, "cli-models.json"),
	};
}

export function ensureNexoDirs(paths: NexoPaths): void {
	for (const dir of [paths.home, paths.runs, paths.sessions, paths.logs, paths.skills, paths.homeRoot]) mkdirSync(dir, { recursive: true });
}
