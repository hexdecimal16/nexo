import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createNexo } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("nexo.sessions", () => {
	it("titles a session from its first message while that turn runs, and says where the session is open", async () => {
		const root = mkdtempSync(join(tmpdir(), "nexo-sdk-sessions-"));
		roots.push(root);
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({ models: { s1: { provider: "faux", id: "fast" }, s2: { provider: "faux", id: "fast" } }, providers: { faux: { retryBaseDelayMs: 0, rateLimitBaseDelayMs: 0 } }, learning: { enabled: false }, scoring: { enabled: false } }),
		);
		const faux = fauxProvider({ models: [{ id: "fast", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const nexo = createNexo({ home, cwd: root, env: { PATH: process.env.PATH }, models });
		const session = nexo.createSession({ cwd: root });
		let during: unknown = null;
		faux.setResponses([
			() => {
				during = { title: session.title, listed: nexo.sessions()[0] };
				return fauxAssistantMessage("done");
			},
		]);
		await session.turn("critique the checklists page");
		expect(during).toMatchObject({ title: "critique the checklists page", listed: { id: session.id, title: "critique the checklists page", openIn: "app" } });
		expect(() => nexo.resumeSession(session.id)).toThrow(`Session ${session.id} is open in another app (pid ${process.pid})`);
		session.close();
		expect(nexo.sessions()[0]).toMatchObject({ id: session.id, openIn: null });
		expect(nexo.sessions({ all: true, limit: 1 })).toHaveLength(1);
		await nexo.close();
		expect(() => nexo.sessions()).toThrow();
	});
});
