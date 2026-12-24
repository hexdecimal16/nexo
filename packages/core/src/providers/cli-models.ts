import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import type { Model, Models, Provider } from "@earendil-works/pi-ai";
import { spawnGroup } from "./process-runner.ts";

/** A model as its CLI lists it. */
export interface CliModel {
	id: string;
	name?: string;
	contextWindow?: number;
	/** Effort levels the CLI offers for it; empty when it has none. */
	efforts?: string[];
}

/** How to ask one CLI for its models. */
export interface CliModelLister {
	/** Executable to run. */
	command(): string;
	args: string[];
	/** Reads the models from stdout; throws when the output is not a model list. */
	parse(stdout: string): CliModel[];
	/** nexo's models for what the CLI listed. */
	build(listed: readonly CliModel[]): Model<string>[];
}

/** How long a list is used before the CLI is asked again. */
export const CLI_MODELS_TTL_MS = 60 * 60 * 1000;
/** A CLI that takes longer than this to list its models is stopped (`agy models` takes about 6 s). */
const LIST_TIMEOUT_MS = 30_000;

/** What the cache file holds per provider. The CLI's answer is stored, not nexo's models, so a nexo update rebuilds them. */
interface CacheEntry {
	command: string;
	checkedAt: number;
	models: CliModel[];
}

function isCliModel(value: unknown): value is CliModel {
	const m = value as Partial<CliModel> | null;
	return (
		typeof m === "object" &&
		m !== null &&
		typeof m.id === "string" &&
		(m.name === undefined || typeof m.name === "string") &&
		(m.contextWindow === undefined || typeof m.contextWindow === "number") &&
		(m.efforts === undefined || (Array.isArray(m.efforts) && m.efforts.every((e) => typeof e === "string")))
	);
}

/** The cache is only a shortcut: a missing or damaged file counts as empty. */
function readCache(file: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function readEntry(file: string, provider: string, command: string): CacheEntry | undefined {
	const entry = readCache(file)[provider] as Partial<CacheEntry> | null | undefined;
	if (!entry || entry.command !== command || typeof entry.checkedAt !== "number") return undefined;
	if (!Array.isArray(entry.models) || entry.models.length === 0 || !entry.models.every(isCliModel)) return undefined;
	return entry as CacheEntry;
}

/** Writes atomically (temp file, then rename), so another nexo process never reads half a file. */
function writeEntry(file: string, provider: string, entry: CacheEntry): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify({ ...readCache(file), [provider]: entry }, null, 2)}\n`);
	renameSync(tmp, file);
}

/** The CLI is not on this machine. */
class CliNotInstalled extends Error {}

async function askCli(lister: CliModelLister, command: string, signal: AbortSignal): Promise<CliModel[]> {
	const proc = spawnGroup(command, { args: lister.args, stdin: "", cwd: tmpdir(), signal: AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]) });
	const lines: string[] = [];
	for await (const line of proc.lines) lines.push(line);
	const { code, stderr } = await proc.exit;
	const asked = `${command} ${lister.args.join(" ")}`;
	if (code === null && /\bENOENT\b/.test(stderr)) throw new CliNotInstalled(`${command} is not installed`);
	if (code !== 0) throw new Error(`${asked} failed: ${stderr.trim().split("\n").at(-1) || (code === null ? "stopped or timed out" : `exit code ${code}`)}`);
	const models = lister.parse(lines.join("\n"));
	if (models.length === 0) throw new Error(`${asked} listed no models`);
	return models;
}

/**
 * `provider` with the models its CLI lists. They come from the cache file at once, from the built-in list before the
 * CLI was ever asked, and from the CLI itself when `refreshCliModels` runs. A CLI that fails leaves the list as it was.
 */
export function withCliModels(provider: Provider, lister: CliModelLister, cacheFile: string): Provider {
	const command = lister.command();
	let models: readonly Model<string>[] = provider.getModels();
	let checkedAt = 0;
	const use = (entry: CacheEntry): void => {
		models = lister.build(entry.models);
		checkedAt = entry.checkedAt;
	};
	const cached = readEntry(cacheFile, provider.id, command);
	if (cached) use(cached);
	return {
		...provider,
		getModels: () => models,
		getAllModels: () => models,
		async refreshModels(context) {
			if (!context.allowNetwork) return;
			// Another nexo process may have asked meanwhile.
			const latest = readEntry(cacheFile, provider.id, command);
			if (latest && latest.checkedAt > checkedAt) await context.publish({ update: () => use(latest) });
			if (!context.force && Date.now() - checkedAt < CLI_MODELS_TTL_MS) return;
			const entry: CacheEntry = { command, checkedAt: Date.now(), models: await askCli(lister, command, context.signal) };
			await context.publish({ update: () => use(entry) });
			writeEntry(cacheFile, provider.id, entry);
		},
	};
}

export interface RefreshCliModelsOptions {
	/** Only these providers; every CLI provider otherwise. */
	providers?: readonly string[];
	/** Asks even when the list is fresh. */
	force?: boolean;
	signal?: AbortSignal;
	/** Told about a CLI that is installed but could not list its models. */
	onError?: (provider: string, error: Error) => void;
}

/** Asks the CLIs whose list is old for their models. Never rejects: a list that cannot be refreshed stays as it is. */
export async function refreshModelsOf(models: Models, providers: readonly string[], options: RefreshCliModelsOptions): Promise<void> {
	const { errors } = await models.refresh({ providers, ...(options.force ? { force: true } : {}), ...(options.signal ? { signal: options.signal } : {}) });
	for (const [provider, error] of errors) if (!(error instanceof CliNotInstalled)) options.onError?.(provider, error);
}
