import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettings, KIRO_P_COMMAND_ENV, KIRO_P_PROVIDER, nexoModels } from "@nexo/core";
import { ensureNexoDirs, resolveNexoPaths } from "@nexo/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureNamedModels } from "../src/cli-models.ts";

let home: string;
let saved: string | undefined;
const asked = () => existsSync(join(home, "asked"));

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "nexo-cli-named-"));
	const kiro = join(home, "kiro");
	writeFileSync(kiro, `#!/bin/sh\ntouch '${home}/asked'\necho '{"models":[{"model_id":"auto"},{"model_id":"claude-opus-9"}]}'\n`);
	chmodSync(kiro, 0o755);
	saved = process.env[KIRO_P_COMMAND_ENV];
	process.env[KIRO_P_COMMAND_ENV] = kiro;
});
afterEach(() => {
	if (saved === undefined) delete process.env[KIRO_P_COMMAND_ENV];
	else process.env[KIRO_P_COMMAND_ENV] = saved;
	rmSync(home, { recursive: true, force: true });
});

function setup(s1: string) {
	const env = { NEXO_HOME: home };
	const paths = resolveNexoPaths(env);
	ensureNexoDirs(paths);
	const models = nexoModels(paths);
	const settings = createSettings({ paths, cwd: home, env, models });
	settings.setSettingFromString("models.s1", s1);
	settings.setSettingFromString("models.s2", "anthropic/claude-opus-5-6");
	const out: string[] = [];
	const io = { stdout: { write: () => true }, stderr: { write: (text: string) => out.push(text) > 0 } };
	return { models, settings, io, out };
}

describe("ensureNamedModels", () => {
	it("asks the CLI for a configured model nexo does not know yet, and says so", async () => {
		const { models, settings, io, out } = setup("kiro-p/claude-opus-9");
		await ensureNamedModels(models, settings, io);
		expect(models.getModel(KIRO_P_PROVIDER, "claude-opus-9")).toBeDefined();
		expect(out).toEqual(["Checking kiro-p for new models…\n"]);
	});

	it("does the same for --model, and asks nothing when every model is known", async () => {
		const { models, settings, io, out } = setup("kiro-p/auto");
		await ensureNamedModels(models, settings, io, { model: "s2" });
		expect(asked()).toBe(false);
		expect(out).toEqual([]);
		await ensureNamedModels(models, settings, io, { model: "kiro-p/claude-opus-9" });
		expect(asked()).toBe(true);
		expect(models.getModel(KIRO_P_PROVIDER, "claude-opus-9")).toBeDefined();
	});
});
