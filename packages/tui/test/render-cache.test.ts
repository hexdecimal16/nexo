import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { ChatLog, SafeContainer, ViewMode } from "../src/components.ts";

/** A chat row that counts its renders. */
class CountingRow implements Component {
	renders = 0;
	text: string;
	constructor(text: string) {
		this.text = text;
	}
	render(width: number): string[] {
		this.renders += 1;
		return ["", `${this.text} @${width}`];
	}
	invalidate(): void {}
}

describe("the chat's row cache", () => {
	it("renders a settled row once and reuses its lines until the width or the view mode changes", () => {
		const view = new ViewMode();
		const chat = new ChatLog(view);
		const row = new CountingRow("done");
		chat.addChild(row);
		const first = chat.render(80);
		expect(chat.render(80)).toEqual(first);
		expect(row.renders).toBe(1);
		expect(chat.render(60)).toContain("done @60");
		expect(row.renders).toBe(2);
		view.verbose = true;
		chat.render(60);
		expect(row.renders).toBe(3);
	});

	it("renders live rows on every frame, and caches a row once it stops being live", () => {
		const chat = new ChatLog(new ViewMode());
		const settled = new CountingRow("before");
		const live = new CountingRow("streaming");
		chat.addChild(settled);
		chat.addChild(live);
		chat.setLive(live, true);
		chat.render(80);
		chat.render(80);
		expect(live.renders).toBe(2);
		expect(settled.renders).toBe(1);
		expect(chat.liveStart).toBe(2);
		// The last change comes before the row stops being live, as with a finished answer or thinking block.
		live.text = "final";
		chat.setLive(live, false);
		expect(chat.render(80)).toContain("final @80");
		chat.render(80);
		expect(live.renders).toBe(3);
		expect(chat.liveStart).toBeNull();
	});

	it("renders every row again after invalidate, and forgets rows on clear", () => {
		const chat = new ChatLog(new ViewMode());
		const row = new CountingRow("row");
		chat.addChild(row);
		chat.render(80);
		chat.invalidate();
		chat.render(80);
		expect(row.renders).toBe(2);
		chat.clear();
		expect(chat.render(80)).toEqual([]);
		chat.addChild(row);
		chat.render(80);
		expect(row.renders).toBe(3);
	});

	it("does not render rows again for a pointer event over the chat", () => {
		const chat = new ChatLog(new ViewMode());
		const row = new CountingRow("row");
		chat.addChild(row);
		const root = new SafeContainer();
		root.addChild(chat);
		root.render(80);
		const move = { type: "move", x: 3, y: 1, width: 80, height: 2 } as unknown as Parameters<SafeContainer["handleMouse"]>[0];
		expect(root.handleMouse(move)).toBeUndefined();
		expect(row.renders).toBe(1);
	});

	it("cuts every row to the width once, and a SafeContainer does not check the chat's lines again", () => {
		const chat = new ChatLog(new ViewMode());
		chat.addChild(new CountingRow("x".repeat(200)));
		const root = new SafeContainer();
		root.addChild(chat);
		root.addChild({ render: () => ["y".repeat(200)], invalidate: () => {} });
		const lines = root.render(40);
		expect(lines).toHaveLength(3);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		// A child that declares it fits is passed through unchecked.
		const trusting = new SafeContainer();
		trusting.addChild({ fitsWidth: true, render: () => ["z".repeat(50)], invalidate: () => {} } as Component);
		expect(trusting.render(40)).toEqual(["z".repeat(50)]);
	});
});
