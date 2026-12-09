import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** How long a process group gets between SIGTERM and SIGKILL after an abort. */
const KILL_GRACE_MS = 2_000;

/** One CLI invocation: the arguments after the executable, the prompt on stdin and the working directory. */
export interface SpawnRequest {
	args: string[];
	stdin: string;
	cwd: string;
	signal?: AbortSignal;
	/** Receives stderr as it arrives. */
	onStderr?: (chunk: string) => void;
}

/** A running invocation: its stdout lines and its exit. */
export interface SpawnedProcess {
	lines: AsyncIterable<string>;
	exit: Promise<{ code: number | null; stderr: string }>;
}

const isWindows = process.platform === "win32";
const liveGroups = new Set<number>();
let exitHandlerRegistered = false;

function killLiveGroups(): void {
	for (const pgid of liveGroups) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// the process group already exited
		}
	}
	liveGroups.clear();
}

function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
	try {
		if (!isWindows && child.pid !== undefined) process.kill(-child.pid, sig);
		else child.kill(sig);
	} catch {
		// the process group already exited
	}
}

/**
 * Spawns `command` in its own process group. On abort the whole group gets SIGTERM (SIGKILL after a grace period), and
 * `lines` and `exit` settle at once instead of waiting for the pipes to close: the CLIs we run start helpers of their
 * own, and one that outlives the signal would otherwise hold the pipes open and keep the caller waiting. The groups
 * are also killed when the host exits.
 */
/** Records a process group to kill when the host exits. */
function trackGroup(pgid: number | undefined): void {
	if (pgid === undefined || isWindows) return;
	if (!exitHandlerRegistered) {
		exitHandlerRegistered = true;
		process.on("exit", killLiveGroups);
	}
	liveGroups.add(pgid);
}

export function spawnGroup(command: string, request: SpawnRequest): SpawnedProcess {
	const { args, stdin, cwd, signal, onStderr } = request;
	const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows });
	const pgid = child.pid;
	trackGroup(pgid);

	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		if (stderr.length < 16_384) stderr += chunk;
		onStderr?.(chunk);
	});
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

	let finish!: (result: { code: number | null; stderr: string }) => void;
	const exit = new Promise<{ code: number | null; stderr: string }>((resolve) => {
		finish = resolve;
	});
	let killTimer: NodeJS.Timeout | undefined;
	const cleanup = () => {
		if (pgid !== undefined) liveGroups.delete(pgid);
		if (killTimer) clearTimeout(killTimer);
		signal?.removeEventListener("abort", onAbort);
	};
	const onAbort = () => {
		signalGroup(child, "SIGTERM");
		killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
		killTimer.unref();
		child.stdout.destroy();
		child.stderr.destroy();
		lines.close();
		finish({ code: null, stderr });
	};
	child.on("error", (error) => {
		cleanup();
		finish({ code: null, stderr: stderr || error.message });
	});
	child.on("close", (code) => {
		cleanup();
		finish({ code, stderr });
	});
	child.stdin.on("error", () => {});
	child.stdin.end(stdin);
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });

	return { lines, exit };
}

/** One long-lived server launch: the arguments after the executable and the working directory. */
export interface ServerRequest {
	args: string[];
	cwd: string;
}

/** A running server that speaks newline-delimited JSON over its stdio. */
export interface ServerProcess {
	/** Sends one message (no trailing newline). */
	write(line: string): void;
	/** Lines the server writes to stdout. */
	lines: AsyncIterable<string>;
	/** Settles when the process exits, with the tail of its stderr. */
	exit: Promise<{ code: number | null; stderr: string }>;
	/** Stops the process and its helpers. */
	kill(): void;
	/** Keeps the host alive while work is in flight (`true`), or lets it exit while the server is idle (`false`). */
	hold?(on: boolean): void;
}

/**
 * Spawns a long-lived server in its own process group, killed when the host exits. It holds the host open until
 * `hold(false)` unrefs the process and its pipes, so an idle server does not keep the host running.
 */
export function spawnServer(command: string, request: ServerRequest): ServerProcess {
	const child = spawn(command, request.args, { cwd: request.cwd, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows });
	const pgid = child.pid;
	trackGroup(pgid);

	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		// The latest output says why a long-lived server stopped, so the tail is kept.
		stderr = (stderr + chunk).slice(-16_384);
	});
	child.stdin.on("error", () => {});
	const exit = new Promise<{ code: number | null; stderr: string }>((resolve) => {
		child.on("error", (error) => {
			if (pgid !== undefined) liveGroups.delete(pgid);
			resolve({ code: null, stderr: stderr || error.message });
		});
		child.on("close", (code) => {
			if (pgid !== undefined) liveGroups.delete(pgid);
			resolve({ code, stderr });
		});
	});
	return {
		write: (line) => {
			child.stdin.write(`${line}\n`);
		},
		lines: createInterface({ input: child.stdout, crlfDelay: Infinity }),
		exit,
		kill: () => signalGroup(child, "SIGKILL"),
		hold: (on) => {
			const method = on ? "ref" : "unref";
			child[method]();
			for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as Record<string, (() => void) | undefined>)[method]?.();
		},
	};
}
