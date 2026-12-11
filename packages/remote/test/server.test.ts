import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type SessionRow, upsertSessionRow } from "@nexo/store";
import { afterEach, describe, expect, it } from "vitest";
import { raw } from "../../web/test/http.ts";
import { RemoteAuth, type RemoteAuthOptions } from "../src/auth.ts";
import { startRemoteServer } from "../src/server.ts";
import { makeHub, redact } from "./fakes.ts";

const PASSWORD = "correct horse battery";
const WRITE = { "content-type": "application/json", "x-nexo-remote": "1" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(authOptions: Partial<RemoteAuthOptions> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "nexo-remote-server-"));
	const project = join(dir, "project");
	mkdirSync(project);
	const db = openDb(":memory:");
	const row = (id: string, updatedAt: string): SessionRow => ({ id, title: `title ${id} hunter2`, cwd: project, status: "active", budgetUsd: 5, costUsd: 0.5, turns: 2, createdAt: updatedAt, updatedAt, dirPath: join(dir, id) });
	upsertSessionRow(db, row("SESS1", "2026-12-11T10:00:00.000Z"));
	upsertSessionRow(db, row("HELD", "2026-12-11T09:00:00.000Z"));
	const auth = new RemoteAuth({ file: join(dir, "remote.json"), ...authOptions });
	await auth.setPassword(PASSWORD);
	const { hub, sessions, log } = makeHub();
	const server = await startRemoteServer({
		hub,
		auth,
		db,
		redact,
		port: 0,
		hostName: "Test Mac",
		extraHosts: ["mac.tail.ts.net", "mac.tail.ts.net:443"],
		home: dir,
		log: (line) => log.push(line),
		openIn: (sessionDir) => (sessionDir.endsWith("HELD") ? { pid: 4242, openIn: "app" } : null),
	});
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	cleanups.push(async () => {
		await server.close();
		await hub.close();
		db.close();
	});
	return { port: server.port, hub, sessions, project, log };
}

/** Signs in and returns the `Cookie` header value. */
async function login(port: number, headers: Record<string, string> = {}): Promise<string> {
	const res = await raw(port, "/api/login", { method: "POST", headers: { ...WRITE, ...headers }, body: JSON.stringify({ password: PASSWORD }) });
	expect(res.status).toBe(200);
	const cookie = String((res.headers["set-cookie"] as string[] | undefined)?.[0] ?? "");
	expect(cookie).toContain("HttpOnly; Secure; SameSite=Strict");
	return cookie.split(";")[0] ?? "";
}

/** An open event stream: its text so far, a wait for text to arrive, and close. */
function openStream(port: number, path: string, headers: Record<string, string>) {
	let text = "";
	let status = 0;
	const waiters: { test: (t: string) => boolean; done: () => void }[] = [];
	const check = (): void => {
		for (const w of [...waiters]) {
			if (!w.test(text)) continue;
			waiters.splice(waiters.indexOf(w), 1);
			w.done();
		}
	};
	const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
		status = res.statusCode ?? 0;
		res.setEncoding("utf8");
		res.on("data", (chunk: string) => {
			text += chunk;
			check();
		});
	});
	req.on("error", () => {});
	req.end();
	return {
		text: () => text,
		status: () => status,
		until: (test: (t: string) => boolean, ms = 3000): Promise<void> =>
			new Promise((resolve, reject) => {
				if (test(text)) return resolve();
				const timer = setTimeout(() => reject(new Error(`stream timed out; got: ${text.slice(0, 400)}`)), ms);
				waiters.push({
					test,
					done: () => {
						clearTimeout(timer);
						resolve();
					},
				});
			}),
		close: () => req.destroy(),
	};
}

describe("nexo remote server", () => {
	it("answers status without sign-in and needs the cookie on every other API route, GETs included", async () => {
		const { port } = await setup();
		const status = await raw(port, "/api/status");
		expect(status.status).toBe(200);
		expect(status.json()).toEqual({ host: "Test Mac", signedIn: false, lockedSeconds: 0 });
		for (const path of ["/api/sessions", "/api/projects", "/api/sessions/SESS1", "/api/sessions/SESS1/events"]) {
			const res = await raw(port, path);
			expect(res.status, path).toBe(401);
			expect(res.json().error.code).toBe("UNAUTHORIZED");
		}
		const cookie = await login(port);
		expect((await raw(port, "/api/status", { headers: { cookie } })).json().signedIn).toBe(true);
	});

	it("needs the x-nexo-remote header and an allowed Origin on requests that change something", async () => {
		const { port, log } = await setup();
		const body = JSON.stringify({ password: PASSWORD });
		expect((await raw(port, "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBe(403);
		expect((await raw(port, "/api/login", { method: "POST", headers: { ...WRITE, origin: "https://evil.example" }, body })).status).toBe(403);
		expect((await raw(port, "/api/login", { method: "POST", headers: { ...WRITE, origin: "null" }, body })).status).toBe(403);
		await login(port, { origin: "https://mac.tail.ts.net", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18.0 Mobile Safari/604.1" });
		expect(log).toContain("phone signed in (iPhone, Safari)");
		const wrong = await raw(port, "/api/login", { method: "POST", headers: WRITE, body: JSON.stringify({ password: "wrong password" }) });
		expect(wrong.status).toBe(401);
		expect(wrong.json()).toEqual({ ok: false, reason: "wrong_password", triesLeft: 4 });
	});

	it("refuses a Host it does not serve and accepts the Tailscale name", async () => {
		const { port } = await setup();
		expect((await raw(port, "/api/status", { headers: { host: "evil.example" } })).status).toBe(403);
		expect((await raw(port, "/", { headers: { host: `evil.example:${port}` } })).status).toBe(403);
		expect((await raw(port, "/api/status", { headers: { host: "mac.tail.ts.net" } })).status).toBe(200);
		expect((await raw(port, "/api/status", { headers: { host: "MAC.tail.ts.net:443" } })).status).toBe(200);
	});

	it("locks sign-in after too many wrong passwords with a Retry-After", async () => {
		const { port } = await setup({ maxWrongPasswords: 2 });
		const attempt = () => raw(port, "/api/login", { method: "POST", headers: WRITE, body: JSON.stringify({ password: "wrong password" }) });
		expect((await attempt()).json()).toEqual({ ok: false, reason: "wrong_password", triesLeft: 1 });
		const locked = await attempt();
		expect(locked.status).toBe(429);
		expect(locked.headers["retry-after"]).toBe("60");
		expect((await raw(port, "/api/status")).json().lockedSeconds).toBe(60);
	});

	it("lists sessions redacted, marks one the terminal holds, and starts new ones only in known projects", async () => {
		const { port, hub, project } = await setup();
		const cookie = await login(port);
		const list = (await raw(port, "/api/sessions", { headers: { cookie } })).json();
		expect(list.sessions.map((s: { id: string; title: string; cwd: string; locked: boolean }) => [s.id, s.title, s.cwd, s.locked])).toEqual([
			["SESS1", "title SESS1 [redacted]", "~/project", false],
			["HELD", "title HELD [redacted]", "~/project", true],
		]);
		expect(list.nextCursor).toBeNull();
		const paged = (await raw(port, "/api/sessions?limit=1", { headers: { cookie } })).json();
		expect(paged.sessions).toHaveLength(1);
		const older = (await raw(port, `/api/sessions?limit=1&before=${paged.nextCursor}`, { headers: { cookie } })).json();
		expect(older.sessions.map((s: { id: string }) => s.id)).toEqual(["HELD"]);
		expect((await raw(port, "/api/projects", { headers: { cookie } })).json()).toEqual({ projects: [{ cwd: project, label: "~/project", sessions: 2 }] });
		const outside = await raw(port, "/api/sessions", { method: "POST", headers: { ...WRITE, cookie }, body: JSON.stringify({ cwd: "/etc", text: "hi" }) });
		expect(outside.status).toBe(403);
		const created = await raw(port, "/api/sessions", { method: "POST", headers: { ...WRITE, cookie }, body: JSON.stringify({ cwd: project, text: "hi" }) });
		expect(created.status).toBe(201);
		expect(hub.isOpen(created.json().id)).toBe(true);
	});

	it("lists a session a terminal chat shares as open in the terminal, titled from its first message", async () => {
		const { port, hub } = await setup();
		const cookie = await login(port);
		const link = { send: async () => "started" as const, stop: async () => ({ stopped: false, returned: [] }), answer: async () => {}, removeQueued: async () => {} };
		hub.attachShared("HELD", link, { title: "", cwd: "/x", turns: 0, costUsd: 0, queue: [], prompt: null, turn: { text: "critique the page", at: new Date().toISOString(), source: "terminal", events: [] } });
		const list = (await raw(port, "/api/sessions", { headers: { cookie } })).json();
		expect(list.sessions.find((s: { id: string }) => s.id === "HELD")).toMatchObject({ openIn: "terminal", shared: true, locked: false, title: "critique the page", live: { running: true } });
		expect(list.sessions.find((s: { id: string }) => s.id === "SESS1")).toMatchObject({ openIn: null, shared: false, locked: false });
		expect((await raw(port, "/api/sessions/HELD", { headers: { cookie } })).json()).toMatchObject({ where: "terminal", title: "critique the page", running: true });
	});

	it("maps hub errors to statuses and checks methods and bodies", async () => {
		const { port } = await setup();
		const cookie = await login(port);
		expect((await raw(port, "/api/sessions/LOCKED", { headers: { cookie } })).status).toBe(409);
		expect((await raw(port, "/api/sessions/MISSING", { headers: { cookie } })).status).toBe(404);
		expect((await raw(port, "/api/sessions/SESS1/nope", { headers: { cookie } })).status).toBe(404);
		expect((await raw(port, "/api/sessions/SESS1/stop", { method: "DELETE", headers: { ...WRITE, cookie } })).status).toBe(405);
		expect((await raw(port, "/api/sessions/SESS1/messages", { method: "POST", headers: { "x-nexo-remote": "1", cookie }, body: "{}" })).status).toBe(400);
		expect((await raw(port, "/api/sessions/SESS1/turns", { headers: { cookie } })).status).toBe(400);
	});

	it("streams events with ids, replays after Last-Event-ID and resets an id it cannot continue", async () => {
		const { port, hub, sessions } = await setup();
		const cookie = await login(port);
		const snap = (await raw(port, "/api/sessions/SESS1", { headers: { cookie } })).json();
		hub.send("SESS1", "hello there");
		const stream = openStream(port, "/api/sessions/SESS1/events", { cookie, "last-event-id": snap.lastEventId });
		await stream.until((t) => t.includes('"type":"turn_start"'));
		expect(stream.status()).toBe(200);
		expect(stream.text()).toMatch(/"type":"hello","replayed":[1-9]/);
		expect(stream.text()).toMatch(/id: [0-9a-f]+-1\ndata: \{"type":"turn_start"/);
		const session = sessions.get("SESS1");
		if (session) session.steerable = false;
		hub.send("SESS1", "and then");
		await stream.until((t) => t.includes('"type":"queue"'));
		stream.close();
		const reset = openStream(port, "/api/sessions/SESS1/events", { cookie, "last-event-id": "0123456789ab-3" });
		await reset.until((t) => t.includes('"type":"reset"'));
		reset.close();
	});

	it("signs a phone out and its cookie stops working", async () => {
		const { port } = await setup();
		const cookie = await login(port);
		const out = await raw(port, "/api/logout", { method: "POST", headers: { "x-nexo-remote": "1", cookie } });
		expect(out.status).toBe(200);
		expect(String((out.headers["set-cookie"] as string[] | undefined)?.[0])).toContain("Max-Age=0");
		expect((await raw(port, "/api/sessions", { headers: { cookie } })).status).toBe(401);
	});

	it("serves the pages with the page CSP and their scripts type-stripped", async () => {
		const { port } = await setup();
		const page = await raw(port, "/");
		expect(page.status).toBe(200);
		expect(String(page.headers["content-type"])).toContain("text/html");
		expect(String(page.headers["content-security-policy"])).toContain("script-src 'self'");
		expect(page.text).toContain("/pages/sessions.ts");
		const script = await raw(port, "/pages/chat.ts");
		expect(script.status).toBe(200);
		expect(String(script.headers["content-type"])).toContain("text/javascript");
		expect(script.text).not.toContain("interface ThinkingView");
		for (const path of ["/signin.html", "/chat.html", "/remote.css", "/lib/markdown.ts"]) expect((await raw(port, path)).status, path).toBe(200);
		expect((await raw(port, "/../package.json")).status).toBe(404);
	});
});
