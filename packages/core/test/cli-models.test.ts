import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AGY_P_COMMAND_ENV,
	AGY_P_PROVIDER,
	CLI_MODELS_TTL_MS,
	CODEX_P_COMMAND_ENV,
	CODEX_P_PROVIDER,
	ensureCliModels,
	KIRO_P_COMMAND_ENV,
	KIRO_P_PROVIDER,
	nexoModels,
	parseAgyModels,
	parseCodexModels,
	parseKiroModels,
	refreshCliModels,
} from "../src/index.ts";

const COMMAND_ENVS = { [KIRO_P_PROVIDER]: KIRO_P_COMMAND_ENV, [AGY_P_PROVIDER]: AGY_P_COMMAND_ENV, [CODEX_P_PROVIDER]: CODEX_P_COMMAND_ENV };
const KIRO = JSON.stringify({ models: [{ model_id: "auto", context_window_tokens: 1_000_000 }, { model_id: "claude-opus-5.6", context_window_tokens: 1_000_000 }, { model_id: "grok-9", context_window_tokens: 500_000 }] });
const AGY = "gemini-9-high\tGemini 9 (High)\ngemini-9-xhigh\tGemini 9 (XHigh)\ngemini-9-low\tGemini 9 (Low)\nclaude-opus-5-6-low\tClaude Opus 5.6 (Low)\nclaude-opus-5-6-high\tClaude Opus 5.6 (High)\nrouter\tRouter\n";
const codexEntry = (slug: string, visibility = "list") => ({ slug, display_name: slug.toUpperCase(), visibility, context_window: 300_000, supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }] });
const CODEX = JSON.stringify({ models: [codexEntry("gpt-9"), codexEntry("gpt-6-sol"), codexEntry("secret-review", "hide")] });

let dir: string;
let paths: { cliModels: string };
const saved: Record<string, string | undefined> = {};

/** A fake CLI: prints `out`, counts its starts in `<name>.calls`, and exits with `code`. */
function fakeCli(provider: keyof typeof COMMAND_ENVS, out: string, code = 0): () => number {
	const file = join(dir, provider);
	const calls = `${file}.calls`;
	writeFileSync(`${file}.out`, out);
	writeFileSync(file, `#!/bin/sh\necho "$*" >> '${calls}'\ncat '${file}.out'\n[ ${code} = 0 ] || echo 'not logged in' >&2\nexit ${code}\n`);
	chmodSync(file, 0o755);
	process.env[COMMAND_ENVS[provider] as string] = file;
	return () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0);
}
const ids = (models: ReturnType<typeof nexoModels>, provider: string): string[] => models.getModels(provider).map((m) => m.id);

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nexo-cli-models-"));
	paths = { cliModels: join(dir, "cli-models.json") };
	for (const name of Object.values(COMMAND_ENVS)) {
		saved[name] = process.env[name];
		process.env[name] = join(dir, "not-installed");
	}
});
afterEach(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("parsing what the CLIs print", () => {
	it("reads ids, context windows and effort levels, and folds agy's per-level ids into one model", () => {
		expect(parseKiroModels(KIRO)).toEqual([{ id: "auto", contextWindow: 1_000_000 }, { id: "claude-opus-5.6", contextWindow: 1_000_000 }, { id: "grok-9", contextWindow: 500_000 }]);
		expect(parseAgyModels(AGY)).toEqual([
			{ id: "gemini-9", name: "Gemini 9", efforts: ["high", "xhigh", "low"] },
			{ id: "claude-opus-5-6", name: "Claude Opus 5.6", efforts: ["low", "high"] },
			{ id: "router", name: "Router", efforts: [] },
		]);
		expect(parseCodexModels(CODEX).map((m) => m.id)).toEqual(["gpt-9", "gpt-6-sol"]);
	});

	it("throws on output it does not understand", () => {
		expect(() => parseKiroModels("Usage: kiro-cli")).toThrow();
		expect(() => parseCodexModels('{"models":1}')).toThrow();
		expect(parseAgyModels("Something went wrong\n")).toEqual([]);
	});
});

describe("models listed by the CLIs", () => {
	it("starts from the built-in lists and never runs a CLI by itself", () => {
		const calls = fakeCli(KIRO_P_PROVIDER, KIRO);
		expect(ids(nexoModels(paths), KIRO_P_PROVIDER)).toEqual(ids(nexoModels(), KIRO_P_PROVIDER));
		expect(calls()).toBe(0);
	});

	it("takes Kiro's and agy's lists over the built-in ones, and adds Codex's new models to the catalog", async () => {
		fakeCli(KIRO_P_PROVIDER, KIRO);
		fakeCli(AGY_P_PROVIDER, AGY);
		fakeCli(CODEX_P_PROVIDER, CODEX);
		const models = nexoModels(paths);
		const builtinCodex = ids(models, CODEX_P_PROVIDER);
		const known = models.getModel(CODEX_P_PROVIDER, "gpt-6-sol");
		await refreshCliModels(models);

		expect(ids(models, KIRO_P_PROVIDER)).toEqual(["auto", "claude-opus-5.6", "grok-9"]);
		expect(models.getModel(KIRO_P_PROVIDER, "claude-opus-5.6")).toMatchObject({ provider: "kiro-p", api: "kiro-p", reasoning: true, maxTokens: 128_000, cost: { input: 0, output: 0 } });
		expect(models.getModel(KIRO_P_PROVIDER, "grok-9")).toMatchObject({ contextWindow: 500_000, reasoning: false });
		expect(ids(models, AGY_P_PROVIDER)).toEqual(["gemini-9", "claude-opus-5-6", "router"]);
		// agy fails past ~210k tokens whatever the model offers elsewhere.
		expect(models.getModel(AGY_P_PROVIDER, "gemini-9")).toMatchObject({ name: "Gemini 9 (agy)", contextWindow: 200_000, reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } });
		expect(models.getModel(AGY_P_PROVIDER, "claude-opus-5-6")?.thinkingLevelMap?.xhigh).toBeNull();
		expect(models.getModel(AGY_P_PROVIDER, "router")?.reasoning).toBe(false);
		expect(ids(models, CODEX_P_PROVIDER)).toEqual([...builtinCodex, "gpt-9"]);
		expect(models.getModel(CODEX_P_PROVIDER, "gpt-6-sol")).toEqual(known);
		expect(models.getModel(CODEX_P_PROVIDER, "gpt-9")).toMatchObject({ provider: "codex-p", api: "codex-p", contextWindow: 300_000, reasoning: true, thinkingLevelMap: { off: null, low: "low", medium: null, high: "high", max: null } });
	});

	it("remembers the list for the next start and asks again only once it is old, or when forced", async () => {
		const calls = fakeCli(KIRO_P_PROVIDER, KIRO);
		await refreshCliModels(nexoModels(paths));
		expect(calls()).toBe(1);

		const next = nexoModels(paths);
		expect(ids(next, KIRO_P_PROVIDER)).toContain("grok-9");
		await refreshCliModels(next);
		expect(calls()).toBe(1);
		await refreshCliModels(next, { force: true });
		expect(calls()).toBe(2);

		const cache = JSON.parse(readFileSync(paths.cliModels, "utf8"));
		cache[KIRO_P_PROVIDER].checkedAt = Date.now() - CLI_MODELS_TTL_MS - 1;
		writeFileSync(paths.cliModels, JSON.stringify(cache));
		await refreshCliModels(nexoModels(paths));
		expect(calls()).toBe(3);
	});

	it("keeps the last list when a CLI fails, prints nothing usable or is not installed", async () => {
		fakeCli(KIRO_P_PROVIDER, KIRO);
		const models = nexoModels(paths);
		await refreshCliModels(models);
		const failures: string[] = [];
		const onError = (provider: string, error: Error) => failures.push(`${provider}: ${error.message}`);

		fakeCli(KIRO_P_PROVIDER, "", 1);
		await refreshCliModels(models, { force: true, providers: [KIRO_P_PROVIDER], onError });
		fakeCli(KIRO_P_PROVIDER, '{"models":[]}');
		await refreshCliModels(models, { force: true, providers: [KIRO_P_PROVIDER], onError });
		expect(ids(models, KIRO_P_PROVIDER)).toContain("grok-9");
		expect(failures).toHaveLength(2);
		expect(failures[0]).toContain("not logged in");

		await refreshCliModels(models, { force: true, providers: [AGY_P_PROVIDER], onError });
		expect(ids(models, AGY_P_PROVIDER)).toEqual(ids(nexoModels(), AGY_P_PROVIDER));
		expect(failures).toHaveLength(2);
	});

	it("ignores a damaged cache file and one written for another executable", async () => {
		writeFileSync(paths.cliModels, "{oops");
		expect(ids(nexoModels(paths), KIRO_P_PROVIDER)).toEqual(ids(nexoModels(), KIRO_P_PROVIDER));
		writeFileSync(paths.cliModels, JSON.stringify({ [KIRO_P_PROVIDER]: { command: join(dir, "not-installed"), checkedAt: Date.now(), models: [{ id: 5 }, null] } }));
		expect(ids(nexoModels(paths), KIRO_P_PROVIDER)).toEqual(ids(nexoModels(), KIRO_P_PROVIDER));

		fakeCli(KIRO_P_PROVIDER, KIRO);
		await refreshCliModels(nexoModels(paths));
		process.env[KIRO_P_COMMAND_ENV] = join(dir, "other-kiro");
		expect(ids(nexoModels(paths), KIRO_P_PROVIDER)).toEqual(ids(nexoModels(), KIRO_P_PROVIDER));
	});

	it("stops the CLI when the signal aborts", async () => {
		const file = join(dir, "slow");
		writeFileSync(file, "#!/bin/sh\nsleep 30\n");
		chmodSync(file, 0o755);
		process.env[KIRO_P_COMMAND_ENV] = file;
		const started = Date.now();
		await refreshCliModels(nexoModels(paths), { signal: AbortSignal.timeout(100) });
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe("ensureCliModels", () => {
	it("asks a CLI at once, fresh cache or not, for a model nexo does not know, and only then", async () => {
		const calls = fakeCli(KIRO_P_PROVIDER, '{"models":[{"model_id":"auto"}]}');
		const models = nexoModels(paths);
		await refreshCliModels(models);
		fakeCli(KIRO_P_PROVIDER, KIRO);
		await ensureCliModels(models, [{ provider: KIRO_P_PROVIDER, id: "auto" }, { provider: "anthropic", id: "nope" }]);
		expect(calls()).toBe(1);
		await ensureCliModels(models, [{ provider: KIRO_P_PROVIDER, id: "grok-9" }]);
		expect(calls()).toBe(2);
		expect(models.getModel(KIRO_P_PROVIDER, "grok-9")).toBeDefined();
	});
});
