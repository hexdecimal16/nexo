import { type ChildProcess, execFile, spawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/** Where the macOS app keeps its CLI when `tailscale` is not on PATH. */
export const TAILSCALE_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

const STATUS_TIMEOUT_MS = 5000;
const OUTPUT_TAIL_CHARS = 2000;

export interface CommandResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** How Tailscale is looked for; tests pass fakes for all three. */
export interface TailscaleProbe {
	env?: NodeJS.ProcessEnv;
	isExecutable?: (path: string) => boolean;
	run?: (cli: string, args: string[]) => Promise<CommandResult>;
}

export type TailscaleState =
	/** Signed in: `dnsName` is this Mac's name in the tailnet, without the trailing dot. */
	| { state: "ready"; cli: string; dnsName: string }
	| { state: "missing" }
	| { state: "logged_out"; cli: string; backendState: string }
	| { state: "error"; cli: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultIsExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function defaultRun(cli: string, args: string[]): Promise<CommandResult> {
	return new Promise((resolve) => {
		execFile(cli, args, { timeout: STATUS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
			resolve({ code, stdout: String(stdout), stderr: error && !stderr ? error.message : String(stderr) });
		});
	});
}

/** The Tailscale CLI: `tailscale` on PATH, else the macOS app's binary, else null. */
export function findTailscaleCli(probe: TailscaleProbe = {}): string | null {
	const isExecutable = probe.isExecutable ?? defaultIsExecutable;
	for (const dir of ((probe.env ?? process.env).PATH ?? "").split(delimiter)) {
		if (dir && isExecutable(join(dir, "tailscale"))) return join(dir, "tailscale");
	}
	return isExecutable(TAILSCALE_APP_CLI) ? TAILSCALE_APP_CLI : null;
}

/** Finds the CLI and reads `tailscale status --json`: ready with this Mac's DNS name only when a signed-in node is running. */
export async function detectTailscale(probe: TailscaleProbe = {}): Promise<TailscaleState> {
	const cli = findTailscaleCli(probe);
	if (!cli) return { state: "missing" };
	let result: CommandResult;
	try {
		result = await (probe.run ?? defaultRun)(cli, ["status", "--json"]);
	} catch (error) {
		return { state: "error", cli, message: error instanceof Error ? error.message : String(error) };
	}
	let status: unknown;
	try {
		status = JSON.parse(result.stdout);
	} catch {
		const line = (result.stderr || result.stdout).trim().split("\n")[0] ?? "";
		return { state: "error", cli, message: line || `tailscale status exited with code ${result.code ?? "unknown"}` };
	}
	const backendState = isRecord(status) && typeof status.BackendState === "string" ? status.BackendState : "unknown";
	const self = isRecord(status) && isRecord(status.Self) ? status.Self : null;
	const dnsName = self && typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "").toLowerCase() : "";
	if (backendState !== "Running" || !dnsName) return { state: "logged_out", cli, backendState };
	if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(dnsName)) return { state: "error", cli, message: "tailscale reported a DNS name that is not a host name" };
	return { state: "ready", cli, dnsName };
}

/** What to print when the phone cannot reach the Mac through Tailscale yet; empty when it can. */
export function tailscaleSetupSteps(state: TailscaleState): string[] {
	if (state.state === "ready") return [];
	const tail = ["Install Tailscale on the phone and sign in with the same account.", "Run nexo remote again."];
	const [first, steps] =
		state.state === "missing"
			? ["Tailscale is not installed on this Mac.", ["Install Tailscale on the Mac (https://tailscale.com/download) and sign in.", "Turn on HTTPS certificates for your tailnet (admin console, DNS page).", ...tail]]
			: state.state === "logged_out"
				? [`Tailscale is installed but not connected (state: ${state.backendState}).`, ["Open Tailscale on the Mac and sign in, or run `tailscale up`.", "Turn on HTTPS certificates for your tailnet (admin console, DNS page).", ...tail]]
				: [`Tailscale could not be checked: ${state.message}`, ["Check that `tailscale status` works in a terminal on the Mac.", "Run nexo remote again."]];
	return [first, "Until then nexo remote serves on this Mac only (127.0.0.1). To reach it from the phone:", ...steps.map((step, i) => `  ${i + 1}. ${step}`)];
}

/** `node:child_process` spawn, narrowed to what the helpers use; tests pass a fake. */
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface ChildHandle {
	/** Resolves when the child exits or fails to start, with the tail of what it printed. */
	readonly exited: Promise<{ code: number | null; output: string }>;
	/** Ends the child (SIGTERM) if it is still running. */
	stop(): void;
}

/** Runs a child whose life is tied to nexo remote and keeps the tail of its output. */
export interface ChildOptions {
	spawn?: SpawnFn;
	/** Called with each chunk the child prints (stdout and stderr), for example to show it in the terminal. */
	onOutput?: (text: string) => void;
}

export function startChild(command: string, args: string[], options: ChildOptions = {}): ChildHandle {
	const spawnFn = options.spawn ?? spawn;
	let output = "";
	let child: ChildProcess;
	try {
		child = spawnFn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		return { exited: Promise.resolve({ code: null, output: error instanceof Error ? error.message : String(error) }), stop: () => {} };
	}
	const collect = (chunk: Buffer | string): void => {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		output = `${output}${text}`.slice(-OUTPUT_TAIL_CHARS);
		options.onOutput?.(text);
	};
	child.stdout?.on("data", collect);
	child.stderr?.on("data", collect);
	const exited = new Promise<{ code: number | null; output: string }>((resolve) => {
		child.once("error", (error) => resolve({ code: null, output: error.message }));
		child.once("exit", (code) => resolve({ code, output: output.trim() }));
	});
	return {
		exited,
		stop: () => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		},
	};
}

/**
 * Starts `tailscale serve <port>` in the foreground, so the HTTPS address forwards to the loopback port only while
 * this child runs: stopping it (or nexo remote) stops Serve.
 */
export function startTailscaleServe(cli: string, port: number, options: ChildOptions = {}): ChildHandle {
	return startChild(cli, ["serve", String(port)], options);
}
