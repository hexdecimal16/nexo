import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionLock, sessionOpenIn } from "../src/session/lock.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sessionDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nexo-owner-"));
	dirs.push(dir);
	return dir;
}

function conflictOf(fn: () => unknown): { code: string; message: string; hint?: string; context?: Record<string, unknown> } {
	try {
		fn();
	} catch (error) {
		return error as { code: string; message: string; hint?: string; context?: Record<string, unknown> };
	}
	throw new Error("expected a CONFLICT");
}

describe("where a session is open", () => {
	it("records which kind of program holds the lock, next to a pid-only lock file, and removes it on release", () => {
		const dir = sessionDir();
		const lock = SessionLock.acquire(dir, "S1", "terminal");
		// Older nexo versions read the lock as a bare pid, so it must stay one.
		expect(readFileSync(join(dir, "session.lock"), "utf8")).toBe(String(process.pid));
		expect(sessionOpenIn(dir)).toEqual({ pid: process.pid, openIn: "terminal" });
		lock.release();
		expect(existsSync(join(dir, "session.owner"))).toBe(false);
		expect(sessionOpenIn(dir)).toBeNull();
	});

	it("names where the session is open, and what to do, when it is taken", () => {
		const dir = sessionDir();
		const lock = SessionLock.acquire(dir, "S1", "phone");
		const error = conflictOf(() => SessionLock.acquire(dir, "S1", "terminal"));
		expect(error.code).toBe("CONFLICT");
		expect(error.message).toBe(`Session S1 is open on your phone through nexo remote (pid ${process.pid})`);
		expect(error.hint).toContain("Resume it in a terminal chat");
		expect(error.context).toMatchObject({ sessionId: "S1", pid: process.pid, openIn: "phone" });
		lock.release();
		const app = SessionLock.acquire(dir, "S1");
		expect(conflictOf(() => SessionLock.acquire(dir, "S1")).message).toContain("open in another app");
		app.release();
	});

	it("says an older nexo has it when the live holder records no owner, or the owner is another pid", () => {
		const dir = sessionDir();
		writeFileSync(join(dir, "session.lock"), String(process.pid));
		expect(sessionOpenIn(dir)).toEqual({ pid: process.pid, openIn: "unknown" });
		writeFileSync(join(dir, "session.owner"), JSON.stringify({ pid: process.pid + 1, app: "terminal" }));
		expect(sessionOpenIn(dir)?.openIn).toBe("unknown");
		expect(conflictOf(() => SessionLock.acquire(dir, "S1")).message).toBe(`Session S1 is open in an older nexo (pid ${process.pid})`);
	});

	it("takes over a lock left by a process that has exited", () => {
		const dir = sessionDir();
		writeFileSync(join(dir, "session.lock"), "999999999");
		writeFileSync(join(dir, "session.owner"), JSON.stringify({ pid: 999999999, app: "phone" }));
		expect(sessionOpenIn(dir)).toBeNull();
		const lock = SessionLock.acquire(dir, "S1", "terminal");
		expect(sessionOpenIn(dir)).toEqual({ pid: process.pid, openIn: "terminal" });
		lock.release();
	});
});
