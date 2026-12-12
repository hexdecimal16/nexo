import type { TranscriptLine } from "@nexo/store";
import { describe, expect, it } from "vitest";
import type { RemoteEvent } from "../public/lib/types.ts";
import { ev, makeHub, tick } from "./fakes.ts";

type BlockEvent = Extract<RemoteEvent, { type: "block" }>;
const isBlock = (event: RemoteEvent): event is BlockEvent => event.type === "block";

function codeOf(fn: () => unknown): string | null {
	try {
		fn();
	} catch (error) {
		return (error as { code?: string }).code ?? "thrown";
	}
	return null;
}

describe("RemoteHub", () => {
	it("starts a turn and streams blocks redacted as a whole, holding back a word still arriving", async () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "hello");
		const events: RemoteEvent[] = [];
		hub.subscribe(id, null, (_eventId, event) => events.push(event));
		const call = sessions.get(id)?.calls[0];
		expect(call?.text).toBe("hello");
		call?.emit(ev({ type: "thinking_delta", runId: "r", depth: 0, delta: "the key is hun" }));
		await tick();
		call?.emit(ev({ type: "thinking_delta", runId: "r", depth: 0, delta: "ter2 and more" }));
		await tick();
		call?.emit(ev({ type: "text_delta", runId: "r", depth: 0, delta: "done" }));
		call?.finish();
		await tick();
		expect(JSON.stringify(events)).not.toContain("hunter2");
		const blocks = events.filter(isBlock);
		expect(blocks.some((b) => b.text.endsWith("hun"))).toBe(false);
		expect(blocks.filter((b) => b.kind === "thinking").at(-1)).toMatchObject({ done: true, text: "the key is [redacted] and more" });
		expect(blocks.filter((b) => b.kind === "text").at(-1)).toMatchObject({ done: true, text: "done" });
		expect(events.at(-1)).toMatchObject({ type: "turn_end", status: "succeeded", model: "fake-model", stoppedFromPhone: false });
		expect(hub.live(id)).toEqual({ running: false, waiting: null });
	});

	it("steers a running turn, queues what cannot be steered, and runs a message the turn never took next", async () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "first");
		const session = sessions.get(id);
		expect(hub.send(id, "also this")).toMatchObject({ result: "steered" });
		expect(session?.steered).toEqual(["also this"]);
		// A skill command waits for its own turn, as in the TUI.
		expect(hub.send(id, "/review")).toMatchObject({ result: "queued" });
		if (session) session.steerable = false;
		expect(hub.send(id, "later")).toMatchObject({ result: "queued" });
		session?.calls[0]?.finish();
		await tick();
		expect(session?.calls[1]?.text).toBe("also this");
		expect(hub.snapshot(id).queue.map((q) => [q.text, q.steered])).toEqual([
			["/review", false],
			["later", false],
		]);
		expect(codeOf(() => hub.send(id, "   "))).toBe("INVALID_REQUEST");
	});

	it("drops a steered message from the queue once the engine takes it", () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "first");
		hub.send(id, "steer me");
		sessions.get(id)?.calls[0]?.emit(ev({ type: "steer_injected", runId: "r", depth: 0, text: "steer me" }));
		const snap = hub.snapshot(id);
		expect(snap.queue).toEqual([]);
		expect(snap.items.some((item) => item.type === "steer_injected" && item.text === "steer me")).toBe(true);
	});

	it("stop aborts the turn and hands queued messages back, so nothing starts on its own", async () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "first");
		const session = sessions.get(id);
		if (session) session.steerable = false;
		hub.send(id, "queued one");
		const stopped = await hub.stop(id);
		expect(stopped.stopped).toBe(true);
		expect(stopped.returned?.texts).toEqual(["queued one"]);
		expect(session?.calls[0]?.signal?.aborted).toBe(true);
		await tick();
		const snap = hub.snapshot(id);
		expect(snap.running).toBe(false);
		expect(snap.queue).toEqual([]);
		expect(snap.items.findLast((item) => item.type === "turn_end")).toMatchObject({ status: "aborted", stoppedFromPhone: true });
		expect(session?.calls).toHaveLength(1);
		// With no turn running there is nothing to stop and nothing to hand back.
		expect(hub.stop(id)).toEqual({ stopped: false, returned: null });
	});

	it("shows a waiting approval and answers it from the phone; deny_stop also stops the turn", async () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "go");
		const session = sessions.get(id);
		const first = session?.prompter.approve({ question: "Allow bash: echo hunter2?" }, session.calls[0]?.signal);
		await tick();
		const prompt = hub.snapshot(id).prompt;
		expect(prompt).toMatchObject({ kind: "approval", question: "Allow bash: echo [redacted]?" });
		expect(hub.live(id)).toEqual({ running: true, waiting: "approval" });
		hub.answer(id, { requestId: prompt?.requestId, approval: "once" });
		await expect(first).resolves.toBe("once");
		expect(hub.snapshot(id).prompt).toBeNull();

		const second = session?.prompter.approve({ question: "Allow bash: rm -rf build?" }, session.calls[0]?.signal);
		await tick();
		hub.answer(id, { requestId: hub.snapshot(id).prompt?.requestId, approval: "deny_stop" });
		await expect(second).resolves.toBe("deny");
		expect(session?.calls[0]?.signal?.aborted).toBe(true);
		expect(codeOf(() => hub.answer(id, { requestId: "gone", approval: "once" }))).toBe("CONFLICT");
	});

	it("replays events after an event id and resets on an id from another opening", () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "go");
		const ids: string[] = [];
		const live = hub.subscribe(id, null, (eventId) => ids.push(eventId));
		const call = sessions.get(id)?.calls[0];
		call?.emit(ev({ type: "tool_start", runId: "r", depth: 0, toolName: "bash", toolCallId: "t1", args: { command: "ls" } }));
		call?.emit(ev({ type: "tool_end", runId: "r", depth: 0, toolName: "bash", toolCallId: "t1", isError: false, durationMs: 5, preview: "a", output: "a" }));
		expect(ids).toHaveLength(2);
		const again = hub.subscribe(id, ids[0] ?? "", () => {});
		expect(again.reset).toBe(false);
		if (!again.reset) {
			expect(again.replay.map((r) => r.id)).toEqual([ids[1]]);
			expect(again.replay[0]?.event).toMatchObject({ type: "tool", state: "ok", summary: "ls" });
			again.unsubscribe();
		}
		expect(hub.subscribe(id, "0123456789ab-1", () => {}).reset).toBe(true);
		expect(hub.subscribe(id, "not an id", () => {}).reset).toBe(true);
		if (!live.reset) live.unsubscribe();
	});

	it("keeps who sent, who steered and who stopped a turn after the turn is recorded", async () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "first");
		const session = sessions.get(id);
		if (!session) throw new Error("no session");
		session.recordOnAbort = true;
		session.lines = [
			{ type: "message", turnIndex: 1, message: { role: "user", content: "first" } },
			{ type: "message", turnIndex: 1, message: { role: "user", content: "steer me" } },
			{ type: "message", turnIndex: 1, message: { role: "assistant", content: [{ type: "text", text: "partial" }] } },
		];
		hub.send(id, "steer me");
		session.calls[0]?.emit(ev({ type: "steer_injected", runId: "r", depth: 0, text: "steer me" }));
		await hub.stop(id);
		await tick();
		const items = hub.snapshot(id).items;
		expect(items.find((item) => item.type === "turn_start")).toMatchObject({ turnIndex: 1, text: "first", source: "phone" });
		expect(items.find((item) => item.type === "steer_injected")).toMatchObject({ text: "steer me", source: "phone" });
		expect(items.find((item) => item.type === "turn_end")).toMatchObject({ stoppedFromPhone: true });
	});

	it("labels a recorded turn typed in the terminal of a shared session", () => {
		const lines: TranscriptLine[] = [];
		const { hub } = makeHub({ readTranscript: () => lines });
		const link = { send: async () => "started" as const, stop: async () => ({ stopped: false, returned: [] }), answer: async () => {}, removeQueued: async () => {} };
		hub.attachShared("CHAT", link, { title: "", cwd: "/home/me/project", turns: 0, costUsd: 0, queue: [], prompt: null, turn: null });
		const feed = hub.sharedEntry("CHAT", link);
		feed?.sharedTurnStart("typed in the terminal", new Date().toISOString(), "terminal");
		lines.push(
			{ type: "message", turnIndex: 1, message: { role: "user", content: "typed in the terminal" } },
			{ type: "message", turnIndex: 1, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
		);
		feed?.sharedTurnEnd({ status: "succeeded", costUsd: 0.01, model: { id: "m" } }, { title: "typed in the terminal", turns: 1, costUsd: 0.01 }, []);
		const items = hub.snapshot("CHAT").items;
		expect(items.find((item) => item.type === "turn_start")).toMatchObject({ text: "typed in the terminal", source: "terminal" });
		expect(items.find((item) => item.type === "turn_end")).toMatchObject({ stoppedFromPhone: false });
	});

	it("cancels a move when the terminal stops waiting, so the phone can use the session again", async () => {
		const { hub, sessions } = makeHub();
		hub.snapshot("PHONE1");
		await hub.send("PHONE1", "long job");
		const ac = new AbortController();
		let waited = false;
		const taking = hub.release(
			"PHONE1",
			() => {
				waited = true;
			},
			ac.signal,
		);
		expect(waited).toBe(true);
		expect(() => hub.send("PHONE1", "more")).toThrow(/moving to the Mac's terminal/);
		ac.abort();
		await expect(taking).resolves.toBe(false);
		expect(await hub.send("PHONE1", "more")).toMatchObject({ result: "steered" });
		sessions.get("PHONE1")?.calls[0]?.finish();
		await tick();
		expect(sessions.get("PHONE1")?.closed).toBe(false);
		expect(hub.isOpen("PHONE1")).toBe(true);
		expect(sessions.get("PHONE1")?.calls[1]?.text).toBe("more");
	});

	it("closes a session nothing needs after the idle time, releasing it for the terminal", async () => {
		const { hub, sessions } = makeHub({ idleCloseMs: 20 });
		hub.snapshot("IDLE");
		const watched = hub.snapshot("WATCHED");
		const sub = hub.subscribe("WATCHED", watched.lastEventId, () => {});
		expect(hub.isOpen("IDLE")).toBe(true);
		await tick(80);
		expect(sessions.get("IDLE")?.closed).toBe(true);
		expect(hub.isOpen("IDLE")).toBe(false);
		expect(sessions.get("WATCHED")?.closed).toBe(false);
		if (!sub.reset) sub.unsubscribe();
		await tick(80);
		expect(sessions.get("WATCHED")?.closed).toBe(true);
	});

	it("passes on a lock conflict without keeping the session", () => {
		const { hub } = makeHub();
		expect(codeOf(() => hub.snapshot("LOCKED"))).toBe("CONFLICT");
		expect(hub.isOpen("LOCKED")).toBe(false);
		expect(codeOf(() => hub.snapshot("MISSING"))).toBe("NOT_FOUND");
	});

	it("close aborts running turns, closes every session and refuses new work", async () => {
		const { hub, sessions } = makeHub();
		const { id } = hub.create("/home/me/project", "long job");
		await hub.close();
		const session = sessions.get(id);
		expect(session?.calls[0]?.signal?.aborted).toBe(true);
		expect(session?.closed).toBe(true);
		expect(codeOf(() => hub.create("/home/me/project", "more"))).toBe("CONFLICT");
	});
});
