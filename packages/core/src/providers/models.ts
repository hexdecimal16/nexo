import type { Models, MutableModels, Provider } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { AGY_MODEL_LISTER, AGY_P_PROVIDER, agyPProvider } from "./agy-p.ts";
import { claudePProvider } from "./claude-p.ts";
import { type CliModelLister, type RefreshCliModelsOptions, refreshModelsOf, withCliModels } from "./cli-models.ts";
import { CODEX_MODEL_LISTER, CODEX_P_PROVIDER, codexPProvider } from "./codex-p.ts";
import { KIRO_MODEL_LISTER, KIRO_P_PROVIDER, kiroPProvider } from "./kiro-p.ts";

/** The providers whose CLI can list its models. Claude Code has no such command; `claude-p` follows pi-ai's catalog. */
const CLI_LISTED: readonly string[] = [AGY_P_PROVIDER, CODEX_P_PROVIDER, KIRO_P_PROVIDER];

/**
 * pi-ai's built-in providers plus nexo's own (`agy-p`, `claude-p`, `codex-p`, `kiro-p`). With nexo's paths, the CLI
 * providers have the models their CLI last listed (see `refreshCliModels`); without, only the built-in lists.
 */
export function nexoModels(paths?: { cliModels: string }): MutableModels {
	const models = builtinModels();
	const listed = (provider: Provider, lister: CliModelLister): Provider => (paths ? withCliModels(provider, lister, paths.cliModels) : provider);
	models.setProvider(listed(agyPProvider(), AGY_MODEL_LISTER));
	models.setProvider(claudePProvider());
	models.setProvider(listed(codexPProvider(), CODEX_MODEL_LISTER));
	models.setProvider(listed(kiroPProvider(), KIRO_MODEL_LISTER));
	return models;
}

/** Asks the CLIs whose list is older than an hour for their models, all at once. Never rejects. */
export async function refreshCliModels(models: Models, options: RefreshCliModelsOptions = {}): Promise<void> {
	await refreshModelsOf(models, options.providers ?? CLI_LISTED, options);
}

/** Asks a CLI right away when one of `refs` names a model of it that nexo does not know, such as one released today. */
export async function ensureCliModels(models: Models, refs: readonly { provider: string; id: string }[], options: Omit<RefreshCliModelsOptions, "providers" | "force"> & { onAsk?: (providers: string[]) => void } = {}): Promise<void> {
	const known = new Set(models.getProviders().map((p) => p.id));
	const unknown = refs.filter((r) => CLI_LISTED.includes(r.provider) && known.has(r.provider) && !models.getModel(r.provider, r.id));
	if (unknown.length === 0) return;
	const providers = [...new Set(unknown.map((r) => r.provider))];
	options.onAsk?.(providers);
	await refreshCliModels(models, { ...options, providers, force: true });
}
