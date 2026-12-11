import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { sessionPickerItems } from "../src/session-picker.ts";
import type { ChatShare, ShareHandlers, ShareQueuedItem } from "../src/share.ts";
import { KEY, until } from "./fake-terminal.ts";
import { FAUX_ROLES, startHarness } from "./helpers.ts";

interface TurnCall {
	text: string;
	source: string;
	events: number;
	ended?: { status: string | undefined; returned: string[] };
}

/** A share that records what the chat tells it, and hands the test the chat's phone handlers. */
function fakeShare(linked = true) {
	const calls = { sessions: [] as (string | null)[], turns: [] as TurnCall[], queues: [] as ShareQueuedItem[][], closed: false, log: [] as string[] };
	let handlers: ShareHandlers | null = null;
	const share: ChatShare = {
		attach(next) {
			handlers = next;
		},
		setSession(session) {
			calls.sessions.push(session?.id ?? null);
		},
		turnStarted(text, source) {
			const turn: TurnCall = { text, source, events: 0 };
			calls.turns.push(turn);
			return {
				onEvent(event) {
					turn.events += 1;
					if (event.type === "steer_injected") calls.log.push("steer_injected");
				},
				ended(result, returned) {
					turn.ended = { status: result?.status, returned: [...returned] };
				},
			};
		},
		queueChanged(items) {
			calls.queues.push(items.map((item) => ({ ...item })));
			calls.log.push(`queue:${items.length}`);
		},
		linked,
		take: async () => false,
		close() {
			calls.closed = true;
		},
	};
	return {
		share,
		calls,
		handlers: (): ShareHandlers => {
			if (!handlers) throw new Error("the chat did not attach its handlers");
			return handlers;
		},
	};
}

describe("the chat shared with the phone", () => {
	it("runs a message from the phone as a turn, labels it, and keeps commands in the terminal", async () => {
		const { share, calls, handlers } = fakeShare();
		const h = await startHarness({ interactive: { share }, columns: 140 });
		h.faux.setResponses([fauxAssistantMessage("hello back")]);
		expect(calls.sessions).toEqual([h.session().id]);
		await until(() => h.terminal.output().includes("· phone"));
		expect(handlers().submit("hello from the phone")).toBe("started");
		await until(() => calls.turns[0]?.ended !== undefined);
		expect(calls.turns[0]).toMatchObject({ text: "hello from the phone", source: "phone", ended: { status: "succeeded", returned: [] } });
		expect(calls.turns[0]?.events).toBeGreaterThan(0);
		await until(() => h.terminal.output().includes("hello back"));
		expect(h.terminal.output()).toContain("from your phone");
		expect(() => handlers().submit("!ls")).toThrow(/terminal only/);
		expect(() => handlers().submit("/help")).toThrow(/terminal only/);
		expect(() => handlers().submit("   ")).toThrow(/empty/);
		h.terminal.send(KEY.ctrlD);
		await h.done;
		expect(calls.closed).toBe(true);
		expect(calls.sessions.at(-1)).toBeNull();
	});

	it("steers from the phone, and Stop on the phone sends the waiting message to the phone, not the editor", async () => {
		const { share, calls, handlers } = fakeShare();
		const h = await startHarness({ interactive: { share }, columns: 140 });
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("first done");
			},
		]);
		expect(handlers().submit("first")).toBe("started");
		expect(handlers().submit("second")).toBe("steered");
		expect(calls.queues.at(-1)).toEqual([{ id: expect.any(String), text: "second", steered: true, source: "phone" }]);
		expect(handlers().stop()).toEqual({ stopped: true, returned: ["second"] });
		expect(calls.queues.at(-1)).toEqual([]);
		release();
		await until(() => calls.turns[0]?.ended !== undefined);
		expect(calls.turns[0]?.ended).toMatchObject({ status: "aborted", returned: ["second"] });
		await until(() => expect(h.terminal.output()).toContain("1 queued message moved to your phone"));
		expect(h.terminal.output()).toContain("from your phone");
		expect(handlers().stop()).toEqual({ stopped: false, returned: [] });
		h.terminal.send(KEY.ctrlD);
		await h.done;
	});

	it("tells the phone a steered message was taken before it leaves the chat's queue, so the phone knows who sent it", async () => {
		const { share, calls, handlers } = fakeShare();
		const h = await startHarness({ interactive: { share }, columns: 140 });
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("one");
			},
			fauxAssistantMessage("two"),
		]);
		expect(handlers().submit("first")).toBe("started");
		await until(() => h.faux.state.callCount === 1);
		expect(handlers().submit("second")).toBe("steered");
		release();
		await until(() => calls.turns[0]?.ended !== undefined);
		const queued = calls.log.indexOf("queue:1");
		const taken = calls.log.indexOf("steer_injected");
		const emptied = calls.log.indexOf("queue:0", queued);
		expect(queued).toBeGreaterThan(-1);
		expect(taken).toBeGreaterThan(queued);
		expect(emptied).toBeGreaterThan(taken);
		expect(calls.turns[0]?.ended).toMatchObject({ status: "succeeded", returned: [] });
		h.terminal.send(KEY.ctrlD);
		await h.done;
	});

	it("says in the approval box that the phone can answer it too", async () => {
		const { share, calls, handlers } = fakeShare();
		const h = await startHarness({ interactive: { share }, columns: 140, overrides: { ...FAUX_ROLES, tools: { policy: { bash: "ask" }, autoApprove: "off" } } });
		h.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })]), fauxAssistantMessage("done")]);
		handlers().submit("list the files");
		await until(() => h.terminal.output().includes("Approval needed"));
		expect(h.terminal.output()).toContain("or answer on your phone");
		// The box ignores keys for its first 400 ms.
		await new Promise((resolve) => setTimeout(resolve, 450));
		h.terminal.send(KEY.escape);
		await until(() => calls.turns[0]?.ended !== undefined);
		h.terminal.send(KEY.ctrlD);
		await h.done;
	});

	it("says in the resume picker where each session is open", () => {
		const now = Date.now();
		const at = new Date(now).toISOString();
		const items = sessionPickerItems(
			[
				{ id: "A", title: "on the phone", turns: 1, costUsd: 0, updatedAt: at, openIn: "phone" },
				{ id: "B", title: "in a terminal", turns: 1, costUsd: 0, updatedAt: at, openIn: "terminal" },
				{ id: "C", title: "nowhere", turns: 1, costUsd: 0, updatedAt: at, openIn: null },
			],
			now,
		);
		expect(items[0]?.description).toContain("open on your phone, moves here");
		expect(items[1]?.description).toContain("open in another terminal");
		expect(items[2]?.description).not.toContain("open");
	});
});
