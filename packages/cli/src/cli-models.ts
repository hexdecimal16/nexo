import type { Models } from "@earendil-works/pi-ai";
import { ensureCliModels, refreshCliModels, type Settings } from "@nexo/core";
import type { Logger } from "@nexo/telemetry";
import type { CliIO } from "./common.ts";

/**
 * Updates the CLI providers' model lists in the background while a long-running command is open. Returns the stop
 * function: a CLI that is still answering is killed, so it cannot keep nexo from exiting.
 */
export function refreshCliModelsInBackground(models: Models, logger?: Logger): () => void {
	const controller = new AbortController();
	void refreshCliModels(models, {
		signal: controller.signal,
		onError: (provider, error) => logger?.warn("could not update the model list", { provider, error: error.message }),
	});
	return () => controller.abort();
}

/** The models the config names, plus a `--model provider/id` flag. Empty when the config is not usable yet. */
function namedModels(settings: Settings, flag: string | undefined): { provider: string; id: string }[] {
	const refs: { provider: string; id: string }[] = [];
	const slash = flag?.indexOf("/") ?? -1;
	if (flag && slash > 0) refs.push({ provider: flag.slice(0, slash), id: flag.slice(slash + 1) });
	try {
		for (const value of Object.values(settings.loadConfig().config.models) as unknown[]) {
			const ref = value as { provider?: unknown; id?: unknown } | null | undefined;
			if (typeof ref?.provider === "string" && typeof ref.id === "string") refs.push({ provider: ref.provider, id: ref.id });
		}
	} catch {
		// The command reports a broken config itself.
	}
	return refs;
}

/** Before a command uses its models: one that nexo does not know yet may be new, so its CLI is asked first. */
export async function ensureNamedModels(models: Models, settings: Settings, io: CliIO, options: { model?: string; signal?: AbortSignal } = {}): Promise<void> {
	await ensureCliModels(models, namedModels(settings, options.model), {
		...(options.signal ? { signal: options.signal } : {}),
		onAsk: (providers) => io.stderr.write(`Checking ${providers.join(", ")} for new models…\n`),
		onError: (provider, error) => io.stderr.write(`warning: could not update the ${provider} model list: ${error.message}\n`),
	});
}
