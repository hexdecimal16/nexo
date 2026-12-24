import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { createConfiguredMcpHub, createSession, createSettings, nexoModels, resumeSession, type SessionDeps } from "@nexo/core";
import type { McpHub } from "@nexo/mcp";
import {
	type BridgeServer,
	bridgeSocketPath,
	type ChildHandle,
	checkPassword,
	DEFAULT_REMOTE_PORT,
	detectTailscale,
	PASSWORD_MIN_CHARS,
	RemoteAuth,
	RemoteHub,
	type RemoteServer,
	sessionTurnRuns,
	startChild,
	startBridgeServer,
	startRemoteServer,
	startTailscaleServe,
	tailscaleSetupSteps,
} from "@nexo/remote";
import { BUNDLED_SKILLS_DIR, loadSkills } from "@nexo/skills";
import { ensureNexoDirs, isPidAlive, openDb, recoverCrashedRuns, resolveNexoPaths, SessionDir } from "@nexo/store";
import { NexoError } from "@nexo/telemetry";
import type { Prompter } from "@nexo/tools";
import type { CliIO, CliOptions, CliStdio } from "./common.ts";
import { ensureNamedModels, refreshCliModelsInBackground } from "./cli-models.ts";
import { openLogger } from "./runtime.ts";
import { readHiddenLine, readPipedKey } from "./settings.ts";
import { parsePort } from "./ui.ts";

/** The Mac's name as people know it ("Alex's MacBook Air"), for the sign-in page; the host name on other systems. */
function computerName(): string {
	if (process.platform === "darwin") {
		try {
			const name = execFileSync("scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
			if (name) return name;
		} catch {
			// Falls back to the host name.
		}
	}
	return hostname().replace(/\.local$/, "");
}

/**
 * A new password: typed twice at a hidden prompt in a terminal, or one line of piped stdin for scripts. Null when the
 * prompt is cancelled. Throws INVALID_REQUEST for a password that is too short or two entries that differ.
 */
async function choosePassword(stdio: CliStdio, io: CliIO, file: string, replacing: boolean, signal: AbortSignal | undefined): Promise<string | null> {
	if (!stdio.stdin.isTTY) {
		const piped = await readPipedKey(stdio.stdin, signal);
		if (!piped) {
			throw new NexoError({
				code: "CONFIG_INVALID",
				message: "No remote password was given",
				hint: "Run nexo remote in a terminal to choose one, or pipe it in: printf '%s\\n' \"$PASSWORD\" | nexo remote --password",
			});
		}
		checkPassword(piped);
		return piped;
	}
	io.stderr.write(replacing ? "Choose a new password for signing in from your phone.\n" : "No remote password yet. Choose one for signing in from your phone.\n");
	io.stderr.write(`At least ${PASSWORD_MIN_CHARS} characters. nexo keeps only a scrypt hash, in ${file} (mode 600).\n\n`);
	const first = await readHiddenLine(stdio.stdin, io.stderr, "Password: ", signal);
	if (first === null) return null;
	checkPassword(first);
	const again = await readHiddenLine(stdio.stdin, io.stderr, "Again: ", signal);
	if (again === null) return null;
	if (again !== first) throw new NexoError({ code: "INVALID_REQUEST", message: "The two passwords differ", hint: "Run nexo remote --password and type the same password twice" });
	return first;
}

/**
 * `nexo remote [--port <n>] [--password] [--no-tailscale] [--no-caffeinate]`: serves the phone pages on 127.0.0.1, puts
 * them on this Mac's Tailscale address with `tailscale serve`, keeps the Mac awake while plugged in, and runs until the
 * abort signal (Ctrl-C). On the way out, running turns are aborted (each partial turn is recorded) and sessions closed.
 */
export async function remoteCommand(args: string[], io: CliIO, options: CliOptions, stdio: CliStdio): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { port: { type: "string" }, password: { type: "boolean" }, "no-tailscale": { type: "boolean" }, "no-caffeinate": { type: "boolean" } },
	});
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const paths = resolveNexoPaths(env);
	ensureNexoDirs(paths);
	const models = options.models ?? nexoModels(paths);
	const settings = createSettings({ paths, cwd, env, models });
	const { config } = settings.loadConfig();
	const configPort = (config as unknown as { remote?: { port?: number } }).remote?.port;
	const port = values.port !== undefined ? parsePort(values.port, DEFAULT_REMOTE_PORT) : (configPort ?? DEFAULT_REMOTE_PORT);

	const auth = new RemoteAuth({ file: paths.remote });
	if (values.password === true || !auth.hasPassword()) {
		const replacing = auth.hasPassword();
		const password = await choosePassword(stdio, io, paths.remote, replacing, options.signal);
		if (password === null) {
			io.stderr.write("\nCancelled; the password was not changed.\n");
			return 1;
		}
		await auth.setPassword(password);
		io.stderr.write(replacing ? "Password changed. Every phone that was signed in is signed out.\n\n" : "Password saved.\n\n");
	}

	const db = openDb(paths.db);
	const recovered = recoverCrashedRuns(db, isPidAlive, new Date().toISOString());
	if (recovered.length > 0) io.stderr.write(`Marked ${recovered.length} run(s) left by a crashed process as aborted\n`);
	const logger = openLogger(settings, paths, "remote");
	// Started with the first session and kept for the next ones, as in the chat.
	let mcp: McpHub | null | undefined;
	const buildDeps = (prompter: Prompter): SessionDeps => {
		const { config: current, hash } = settings.loadConfig();
		const skills = loadSkills([BUNDLED_SKILLS_DIR, ...current.skills.dirs]);
		for (const d of skills.diagnostics) logger.warn("invalid skill skipped", { path: d.path, error: d.error });
		if (mcp === undefined) mcp = createConfiguredMcpHub(current, { cwd, logger });
		return {
			config: current,
			configHash: hash,
			paths,
			db,
			models,
			logger,
			redact: settings.redact,
			prompter,
			skills,
			resolveApiKey: settings.resolveApiKey,
			reloadConfig: () => settings.reloadConfig(),
			refreshKeys: () => settings.refreshKeys(),
			...(mcp ? { mcp } : {}),
			app: "phone",
		};
	};

	const out = (line = ""): void => {
		io.stdout.write(`${line}\n`);
	};
	const log = (line: string): void => {
		const time = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
		out(`${time}  ${line}`);
	};
	const hub = new RemoteHub({
		redact: settings.redact,
		openSession: (id, prompter) => resumeSession(buildDeps(prompter), id),
		createSession: (dir, prompter) => createSession(buildDeps(prompter), { cwd: dir }),
		turnRuns: (id) => sessionTurnRuns(db, id),
		// A session a terminal chat shares stays open in the chat; its recorded turns are read from disk.
		readTranscript: (id) => {
			try {
				return SessionDir.open(paths.sessions, id, settings.redact).readTranscript();
			} catch {
				return [];
			}
		},
		log,
	});
	const children: ChildHandle[] = [];
	let server: RemoteServer | null = null;
	let bridge: BridgeServer | null = null;
	let stopping = false;
	await ensureNamedModels(models, settings, io, { signal: options.signal });
	const stopModelRefresh = refreshCliModelsInBackground(models, logger);
	try {
		const tailscale = values["no-tailscale"] === true ? null : await detectTailscale({ env });
		const extraHosts = tailscale?.state === "ready" ? [tailscale.dnsName, `${tailscale.dnsName}:443`] : [];
		server = await startRemoteServer({ hub, auth, db, redact: settings.redact, port, extraHosts, hostName: computerName(), log });
		out(`nexo remote: listening on 127.0.0.1:${server.port}`);
		bridge = await startBridgeServer({ path: bridgeSocketPath(paths.home), hub });
		out("Terminal chats share their open session with the phone while this runs.");
		if (tailscale?.state === "ready") {
			// Foreground `tailscale serve`: the HTTPS address forwards here only while this child runs.
			const serve = startTailscaleServe(tailscale.cli, server.port, {
				onOutput: (text) => {
					for (const line of text.split("\n")) if (line.trim()) out(`  tailscale: ${line.trimEnd()}`);
				},
			});
			children.push(serve);
			out(`Phone:  https://${tailscale.dnsName}`);
			void serve.exited.then(({ code }) => {
				if (!stopping) log(`tailscale serve stopped (exit code ${code ?? "none"}); the phone cannot reach the Mac until nexo remote restarts`);
			});
		} else if (tailscale) {
			for (const line of tailscaleSetupSteps(tailscale)) out(line);
		} else {
			out("Tailscale is off (--no-tailscale), so the pages are on this Mac only.");
		}
		out(`On this Mac: ${server.url}`);
		if (values["no-caffeinate"] !== true && process.platform === "darwin") {
			children.push(startChild("caffeinate", ["-s", "-w", String(process.pid)]));
			out("Keeping the Mac awake while it is plugged in (caffeinate -s); --no-caffeinate lets it sleep.");
		}
		out("Change the password: nexo remote --password (signs out every phone)");
		out("Press Ctrl-C to stop.");
		out();
		await new Promise<void>((resolve) => {
			if (!options.signal || options.signal.aborted) return resolve();
			options.signal.addEventListener("abort", () => resolve(), { once: true });
		});
		io.stderr.write("Stopping: ending running turns and closing sessions…\n");
	} finally {
		stopping = true;
		stopModelRefresh();
		for (const child of children) child.stop();
		await server?.close();
		await bridge?.close();
		await hub.close();
		await mcp?.close();
		db.close();
	}
	io.stderr.write("nexo remote stopped\n");
	return 0;
}
