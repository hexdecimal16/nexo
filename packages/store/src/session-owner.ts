import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive } from "./runs.ts";

/** The lock of an open session, holding only the owner's pid: older nexo versions read it as a bare number. */
export const SESSION_LOCK_FILE = "session.lock";
/** Next to the lock: which kind of program holds it, as `{"pid":…,"app":…}`. */
export const SESSION_OWNER_FILE = "session.owner";

/** The kind of program that opens a session: a terminal chat, `nexo remote` for the phone, or another app on the SDK. */
export type SessionApp = "terminal" | "phone" | "app";
/** Where a session is open: one of the apps, or `unknown` for a live nexo that records no owner (one older than 0.4.33). */
export type SessionOpenIn = SessionApp | "unknown";

const APPS: ReadonlySet<string> = new Set<SessionApp>(["terminal", "phone", "app"]);

/** The pid in a lock file; NaN when it is missing or not a number. */
export function readLockPid(file: string): number {
	try {
		return Number(readFileSync(file, "utf8").trim());
	} catch {
		return Number.NaN;
	}
}

/**
 * The pid of the live process that has the session in `sessionDir` open, read from its lock; null when no live process
 * holds it (no lock file, an unreadable one, or one left by a process that has exited).
 */
export function sessionLockHolder(sessionDir: string): number | null {
	const pid = readLockPid(join(sessionDir, SESSION_LOCK_FILE));
	return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) ? pid : null;
}

/** The app recorded for `pid` in the session directory; `unknown` when none is recorded for that pid. */
export function sessionOwnerApp(sessionDir: string, pid: number): SessionOpenIn {
	try {
		const owner = JSON.parse(readFileSync(join(sessionDir, SESSION_OWNER_FILE), "utf8")) as { pid?: unknown; app?: unknown };
		if (owner.pid === pid && typeof owner.app === "string" && APPS.has(owner.app)) return owner.app as SessionApp;
	} catch {
		// No owner file, or an unreadable one: a nexo that does not record its kind.
	}
	return "unknown";
}

/** Where the session in `sessionDir` is open, and by which process; null when no live process has it open. */
export function sessionOpenIn(sessionDir: string): { pid: number; openIn: SessionOpenIn } | null {
	const pid = sessionLockHolder(sessionDir);
	return pid === null ? null : { pid, openIn: sessionOwnerApp(sessionDir, pid) };
}
