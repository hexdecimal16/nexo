import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RunResult, Session } from "@nexo/core";
import type { ApprovalAnswer, Prompter } from "@nexo/tools";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteEvent } from "../public/lib/types.ts";
import { bridgeSocketPath, startBridgeServer } from "../src/bridge.ts";
import { type ChatShareHandlers, createChatShare } from "../src/share.ts";
import { ev, makeHub, tick } from "./fakes.ts";

/** share.ts, for a child process that waits on its own, as `nexo --resume` does before its chat opens. */
const SHARE_URL = new URL("../src/share.ts", import.meta.url).href;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await tick(10);
	}
}

/** The slice of a chat's Session the share reads. */
function chatSession(id = "CHAT1"): Session & { turns: number } {
	return { id, title: "", cwd: "/home/me/project", turns: 0, costUsd: 0 } as unknown as Session & { turns: number };
}

const result = (over: Record<string, unknown>): RunResult => ({ status: "succeeded", costUsd: 0.02, model: { id: "m1" }, ...over }) as unknown as RunResult;

/** nexo remote's hub and socket server, and a chat's share connected to it; `connect` also shares a chat session. */
async function setup(options: { connect?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "nxb-"));
	const path = bridgeSocketPath(dir);
	const { hub, sessions } = makeHub();
	const bridge = await startBridgeServer({ path, hub });
	const share = createChatShare({ path, redact: (text) => text.replaceAll("hunter2", "[redacted]"), retryMs: 50 });
	const submitted: string[] = [];
	const notes: string[] = [];
	const handlers: ChatShareHandlers = {
		submit: (text) => {
			submitted.push(text);
			return "started";
		},
		stop: () => ({ stopped: true, returned: ["queued on the phone"] }),
		removeQueued: () => true,
		note: (text) => {
			notes.push(text);
		},
		changed: () => {},
	};
	share.attach(handlers);
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	cleanups.push(async () => {
		share.close();
		await bridge.close();
		await hub.close();
	});
	const session = chatSession();
	if (options.connect !== false) {
		share.setSession(session);
		expect(await share.ready(2000)).toBe(true);
		await until(() => hub.isShared("CHAT1"));
	}
	return { path, hub, sessions, share, session, submitted, notes };
}

describe("the link between nexo remote and a terminal chat", () => {
	it("listens on an owner-only socket and refuses a second nexo remote", async () => {
		const s = await setup({ connect: false });
		expect(statSync(s.path).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(s.path)).mode & 0o777).toBe(0o700);
		await expect(startBridgeServer({ path: s.path, hub: s.hub })).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("keeps the socket path short enough for macOS", () => {
		expect(bridgeSocketPath("/Users/me/.nexo")).toBe("/Users/me/.nexo/remote/bridge.sock");
		const path = bridgeSocketPath(join("/tmp", "x".repeat(120)));
		expect(Buffer.byteLength(path)).toBeLessThanOrEqual(110);
		expect(path.endsWith("bridge.sock")).toBe(true);
	});

	it("shares the chat's session and streams its turn to the phone, redacted and labelled", async () => {
		const s = await setup();
		expect(s.share.linked).toBe(true);
		expect(s.notes).toContain("nexo remote is running: this session is shared with your phone");
		const snap = s.hub.snapshot("CHAT1");
		expect(snap.where).toBe("terminal");
		const events: RemoteEvent[] = [];
		s.hub.subscribe("CHAT1", snap.lastEventId, (_id, event) => events.push(event));
		const turn = s.share.turnStarted("critique the page", "terminal");
		await until(() => s.hub.live("CHAT1")?.running === true);
		expect(s.hub.title("CHAT1")).toBe("critique the page");
		turn.onEvent(ev({ type: "text_delta", runId: "r", depth: 0, delta: "looks fine, key hunter2 " }));
		s.session.turns = 1;
		turn.ended(result({}), []);
		await until(() => events.some((event) => event.type === "turn_end"));
		expect(events[0]).toMatchObject({ type: "turn_start", text: "critique the page", source: "terminal" });
		expect(events.findLast((event) => event.type === "block")).toMatchObject({ kind: "text", done: true });
		expect(JSON.stringify(events)).not.toContain("hunter2");
		expect(events.find((event) => event.type === "turn_end")).toMatchObject({ status: "succeeded", model: "m1", stoppedFromPhone: false });
		expect(s.hub.live("CHAT1")).toEqual({ running: false, waiting: null });
	});

	it("passes the phone's messages and Stop to the chat, and the waiting messages back to the phone", async () => {
		const s = await setup();
		await expect(s.hub.send("CHAT1", "also check the empty states")).resolves.toMatchObject({ result: "started" });
		expect(s.submitted).toEqual(["also check the empty states"]);
		const turn = s.share.turnStarted("also check the empty states", "phone");
		await until(() => s.hub.live("CHAT1")?.running === true);
		const stopped = await s.hub.stop("CHAT1");
		expect(stopped).toMatchObject({ stopped: true, returned: { texts: ["queued on the phone"] } });
		turn.ended(result({ status: "aborted", costUsd: 0 }), ["queued on the phone"]);
		await until(() => s.hub.live("CHAT1")?.running === false);
		expect(s.hub.snapshot("CHAT1").items.findLast((item) => item.type === "turn_end")).toMatchObject({ status: "aborted", stoppedFromPhone: true });
	});

	it("asks an approval on both screens; the phone's answer wins and the chat is told", async () => {
		const s = await setup();
		let chatBoxClosed = false;
		const inner: Prompter = {
			interactive: true,
			approve: (_request, signal) =>
				new Promise<ApprovalAnswer>((resolve) => {
					signal?.addEventListener(
						"abort",
						() => {
							chatBoxClosed = true;
							resolve("deny");
						},
						{ once: true },
					);
				}),
		};
		const prompter = s.share.prompter(inner);
		const answer = prompter.approve({ question: "Allow bash: echo hunter2?" });
		await until(() => s.hub.snapshot("CHAT1").prompt !== null);
		const pending = s.hub.snapshot("CHAT1").prompt;
		expect(pending).toMatchObject({ kind: "approval", question: "Allow bash: echo [redacted]?" });
		expect(s.hub.live("CHAT1")?.waiting).toBe("approval");
		await s.hub.answer("CHAT1", { requestId: pending?.requestId, approval: "once" });
		await expect(answer).resolves.toBe("once");
		expect(chatBoxClosed).toBe(true);
		await until(() => s.notes.includes("approval answered on your phone: Allowed once"));
		await until(() => s.hub.snapshot("CHAT1").prompt === null);
	});

	it("closes the phone's copy when the chat answers first, and says it was answered in the terminal", async () => {
		const s = await setup();
		let answerInChat: (answer: ApprovalAnswer) => void = () => {};
		const inner: Prompter = { interactive: true, approve: () => new Promise<ApprovalAnswer>((resolve) => (answerInChat = resolve)) };
		const prompter = s.share.prompter(inner);
		const events: RemoteEvent[] = [];
		s.hub.subscribe("CHAT1", s.hub.snapshot("CHAT1").lastEventId, (_id, event) => events.push(event));
		const answer = prompter.approve({ question: "Allow bash: rm -rf build?" });
		await until(() => s.hub.snapshot("CHAT1").prompt !== null);
		answerInChat("deny");
		await expect(answer).resolves.toBe("deny");
		await until(() => events.some((event) => event.type === "prompt_done"));
		expect(events.find((event) => event.type === "prompt_done")).toMatchObject({ outcome: "denied", summary: "Denied · in the terminal" });
		expect(s.hub.snapshot("CHAT1").prompt).toBeNull();
	});

	it("stops sharing when the chat closes the session, and the phone's page reloads", async () => {
		const s = await setup();
		const resets: string[] = [];
		s.hub.subscribe("CHAT1", s.hub.snapshot("CHAT1").lastEventId, () => {}, (reason) => resets.push(reason));
		s.share.setSession(null);
		await until(() => !s.hub.isShared("CHAT1"));
		expect(resets).toEqual(["closed"]);
		expect(s.hub.isOpen("CHAT1")).toBe(false);
	});

	it("moves a session open on the phone to the chat once its running turn ends", async () => {
		const s = await setup({ connect: false });
		expect(await s.share.take("NOTOPEN", () => {})).toBe(false);
		s.hub.snapshot("PHONE1");
		await s.hub.send("PHONE1", "long job");
		const local = s.sessions.get("PHONE1");
		const resets: string[] = [];
		s.hub.subscribe("PHONE1", null, () => {}, (reason) => resets.push(reason));
		let waited = false;
		const taking = s.share.take("PHONE1", () => {
			waited = true;
		});
		await until(() => waited);
		expect(local?.closed).toBe(false);
		// While it moves, the phone cannot start another turn.
		expect(() => s.hub.send("PHONE1", "one more")).toThrow(/moving to the Mac's terminal/);
		local?.calls[0]?.finish();
		await expect(taking).resolves.toBe(true);
		expect(local?.closed).toBe(true);
		expect(s.hub.isOpen("PHONE1")).toBe(false);
		expect(resets).toEqual(["moved"]);
	});

	it("keeps a command that waits for the hand-over alive until it gets its answer", async () => {
		const s = await setup({ connect: false });
		s.hub.snapshot("PHONE1");
		await s.hub.send("PHONE1", "long job");
		const script = join(dirname(s.path), "take.mjs");
		writeFileSync(
			script,
			[
				`import { createChatShare } from ${JSON.stringify(SHARE_URL)};`,
				"const share = createChatShare({ path: process.argv[2], redact: (text) => text, retryMs: 50 });",
				'const released = await share.take(process.argv[3], () => process.stdout.write("waiting\\n"));',
				"process.stdout.write(`released ${released}\\n`);",
				"share.close();",
			].join("\n"),
		);
		// A clean environment: the test runner's NODE_OPTIONS could keep the child alive and hide the bug.
		const child = spawn(process.execPath, [script, s.path, "PHONE1"], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "" } });
		cleanups.push(() => {
			if (child.exitCode === null) child.kill();
		});
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			out += String(chunk);
		});
		const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
		await until(() => out.includes("waiting"), 15000);
		// 0.4.33 exited here with "unsettled top-level await", before nexo remote answered.
		await tick(500);
		expect(child.exitCode).toBeNull();
		s.sessions.get("PHONE1")?.calls[0]?.finish();
		expect(await exited).toBe(0);
		expect(out).toContain("released true");
	});

	it("cancels the hand-over when the chat goes away, so the phone can use the session again", async () => {
		const s = await setup({ connect: false });
		s.hub.snapshot("PHONE1");
		await s.hub.send("PHONE1", "long job");
		let waited = false;
		const taking = s.share.take("PHONE1", () => {
			waited = true;
		});
		await until(() => waited);
		expect(() => s.hub.send("PHONE1", "one more")).toThrow(/moving to the Mac's terminal/);
		s.share.close();
		await expect(taking).rejects.toMatchObject({ code: "CONFLICT" });
		await until(() => {
			try {
				s.hub.send("PHONE1", "one more");
				return true;
			} catch {
				return false;
			}
		});
		s.sessions.get("PHONE1")?.calls[0]?.finish();
		await tick(50);
		expect(s.sessions.get("PHONE1")?.closed).toBe(false);
		expect(s.hub.isOpen("PHONE1")).toBe(true);
	});
});
