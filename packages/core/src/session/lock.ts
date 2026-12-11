import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPidAlive, readLockPid, SESSION_LOCK_FILE, SESSION_OWNER_FILE, type SessionApp, type SessionOpenIn, sessionOwnerApp } from "@nexo/store";
import { NexoError } from "@nexo/telemetry";

// Reading where a session is open lives in the store, so `nexo ui` can show it too; core keeps exporting it.
export { type SessionApp, type SessionOpenIn, sessionLockHolder, sessionOpenIn } from "@nexo/store";

/** How error messages say where a session is open. */
const WHERE: Record<SessionOpenIn, string> = {
	terminal: "in another terminal",
	phone: "on your phone through nexo remote",
	app: "in another app",
	unknown: "in an older nexo",
};

const held = new Set<string>();
let exitHookInstalled = false;

/** Removes the owner file when it is this process's (another process may own the session by now). */
function removeOwner(sessionDir: string): void {
	const file = join(sessionDir, SESSION_OWNER_FILE);
	try {
		const owner = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
		if (owner.pid === process.pid) unlinkSync(file);
	} catch {
		// already gone, or not ours
	}
}

/** What to do about a session that is open elsewhere, in the words every surface uses. */
function conflictHint(openIn: SessionOpenIn, lockFile: string): string {
	switch (openIn) {
		case "terminal":
			return "Quit nexo in that terminal first. Your phone can use it meanwhile through nexo remote.";
		case "phone":
			return "Resume it in a terminal chat to move it there, or leave it on the phone; nexo remote lets go of it 2 minutes after the phone leaves it.";
		case "app":
			return "Close it in that app first.";
		default:
			return `Quit that nexo, or update it so it can share the session. If no nexo process is using it, delete ${lockFile}.`;
	}
}

function releaseAllOnExit(): void {
	for (const file of held) {
		try {
			unlinkSync(file);
		} catch {
			// already gone
		}
		removeOwner(dirname(file));
	}
	held.clear();
}

/**
 * Exclusive ownership of an open session across processes: `session.lock` in the session directory, created with
 * O_EXCL and holding the owner's pid, with `session.owner` beside it naming the kind of program. A lock whose pid is
 * dead is taken over. Released by `release()` or at process exit.
 */
export class SessionLock {
	readonly file: string;
	private released = false;

	private constructor(file: string) {
		this.file = file;
	}

	/** Throws CONFLICT, naming where the session is open, when a live process (this one included) holds the lock. */
	static acquire(sessionDir: string, sessionId: string, app: SessionApp = "app"): SessionLock {
		const file = join(sessionDir, SESSION_LOCK_FILE);
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				writeFileSync(file, String(process.pid), { flag: "wx" });
				held.add(file);
				if (!exitHookInstalled) {
					process.on("exit", releaseAllOnExit);
					exitHookInstalled = true;
				}
				try {
					writeFileSync(join(sessionDir, SESSION_OWNER_FILE), JSON.stringify({ pid: process.pid, app }));
				} catch {
					// Best effort: without it the session shows as open in an older nexo.
				}
				return new SessionLock(file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
					throw new NexoError({ code: "STORE_IO", message: `Cannot create ${file}`, cause: error });
				}
			}
			const pid = readLockPid(file);
			if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
				const openIn = sessionOwnerApp(sessionDir, pid);
				throw new NexoError({
					code: "CONFLICT",
					message: `Session ${sessionId} is open ${WHERE[openIn]} (pid ${pid})`,
					hint: conflictHint(openIn, file),
					context: { sessionId, pid, openIn },
				});
			}
			try {
				unlinkSync(file);
			} catch {
				// another process may have taken it over; the next attempt decides
			}
		}
		throw new NexoError({
			code: "CONFLICT",
			message: `Session ${sessionId} was locked by another process while opening it`,
			hint: "Retry",
			context: { sessionId },
		});
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		held.delete(this.file);
		try {
			unlinkSync(this.file);
		} catch {
			// already gone
		}
		removeOwner(dirname(this.file));
	}
}
