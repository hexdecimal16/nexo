import { homeCommand } from "./home-migrate.ts";
import { areasCommand } from "./areas.ts";
import { parseArgs } from "node:util";
import { createSettings, judgeFamilyWarnings, nexoModels, type RunResult } from "@nexo/core";
import { EFFORTS, type Effort } from "@nexo/router";
import { parseSkillInvocation } from "@nexo/skills";
import { type CostReport, costReport, ensureNexoDirs, openDb, reindex, resolveNexoPaths } from "@nexo/store";
import { NexoError, toErrorPayload } from "@nexo/telemetry";
import { describeImage, loadImageFile, nonInteractivePrompter, type Prompter, withAttachedImagesNote } from "@nexo/tools";
import type { ImageContent } from "@earendil-works/pi-ai";
import { basename, resolve as resolvePath } from "node:path";
import { type CliIO, type CliOptions, EXIT_SIGINT, EXIT_SIGTERM, exitCodeFor, printError, USAGE, usageError } from "./common.ts";
import { learnCommand, learnEventLine, memoryCommand, playbookCommand } from "./learn.ts";
import { createTtyPrompter } from "./prompter.ts";
import { reviewQueueCommand } from "./review-queue.ts";
import { createTtyLineAsker, isInteractiveTerminal, type LineAsker, promptReview } from "./review.ts";
import { ensureNamedModels } from "./cli-models.ts";
import { createRuntime } from "./runtime.ts";
import { interactiveCommand, settingsScreenCommand } from "./interactive.ts";
import { historyCommand } from "./history.ts";
import { sessionsCommand } from "./sessions.ts";
import { doctorCommand } from "./doctor.ts";
import { initCommand } from "./init.ts";
import { updateCommand } from "./update.ts";
import { nexoVersion } from "./version.ts";
import { searchCommand } from "./search.ts";
import { settingsCommand } from "./settings.ts";
import { escapeControl } from "@nexo/tui";
import { runUi } from "./ui.ts";
import { remoteCommand } from "./remote.ts";

export { type CliIO, type CliOptions, EXIT_SIGINT, EXIT_SIGTERM, exitCodeFor };

type NexoSignal = "SIGINT" | "SIGTERM";

interface SignalSource {
	on(signal: NexoSignal, listener: () => void): unknown;
	off(signal: NexoSignal, listener: () => void): unknown;
}

/**
 * Aborts `controller` on the first SIGINT or SIGTERM and exits the process on any later one. The exit goes through
 * `exit` (process.exit by default) so exit handlers still run; `received()` names the first signal.
 */
export function abortOnSignals(
	source: SignalSource,
	controller: AbortController,
	exit: (code: number) => void = (code) => process.exit(code),
): { received: () => NexoSignal | undefined; dispose: () => void } {
	let first: NexoSignal | undefined;
	const handlers = (["SIGINT", "SIGTERM"] as const).map((name) => {
		const handler = () => {
			if (first) return exit(name === "SIGINT" ? EXIT_SIGINT : EXIT_SIGTERM);
			first = name;
			controller.abort();
		};
		source.on(name, handler);
		return [name, handler] as const;
	});
	return { received: () => first, dispose: () => handlers.forEach(([name, handler]) => source.off(name, handler)) };
}

/**
 * Ctrl-C at a prompt is consumed by readline, so it is re-raised as SIGINT and aborts the run through the same handler
 * as a Ctrl-C anywhere else.
 */
function defaultPrompter(): Prompter {
	if (!process.stdin.isTTY) return nonInteractivePrompter;
	return createTtyPrompter(process.stdin, process.stdout, { onInterrupt: () => process.kill(process.pid, "SIGINT") });
}

/** The review prompt runs only when a person is at the terminal; piped, redirected or scripted runs never block on it. */
function defaultReviewAsker(): LineAsker | null {
	if (!isInteractiveTerminal(process)) return null;
	return createTtyLineAsker(process.stdin, process.stderr);
}

/** The line printed when a run escalates to S2; the reason is model-influenced text, so it is control-escaped. */
export function escalationLine(depth: number, model: string, trigger: string, reason: string): string {
	return `\n${"  ".repeat(depth)}  ↑ escalating to ${escapeControl(model)} (${trigger}: ${escapeControl(reason)})\n`;
}

/**
 * One line per scorer of the latest scoring round, then the escalation count and how a failed S2 continuation ended.
 * Scorer and error text is model-influenced, so it is control-escaped.
 */
export function scoreLines(result: Pick<RunResult, "scores" | "escalations" | "continuationError">): string[] {
	const lines = (result.scores ?? []).map((s) => {
		const name = escapeControl(s.scorerName);
		if (s.status === "failed") return `  score ${name}: failed [${s.error?.code ?? "SCORER_FAILED"}] ${escapeControl(s.error?.message ?? "")}`.trimEnd();
		const value = s.value === null ? "–" : s.value.toFixed(2);
		const family = Array.isArray(s.details.sameFamily) && s.details.sameFamily.length > 0 ? " (same-family judge)" : "";
		const verdict = s.passed === null ? "–" : s.passed ? "✓ pass" : "✗ fail";
		return `  score ${name}: ${value} ${verdict}${family}`;
	});
	if (result.escalations) lines.push(`  escalated to s2 ${result.escalations === 1 ? "once" : `${result.escalations} times`}`);
	const failed = result.continuationError;
	if (failed) lines.push(`  ✗ s2 continuation failed [${escapeControl(failed.code)}] ${escapeControl(failed.message)}; kept the previous answer`);
	return lines;
}

async function runCommand(args: string[], io: CliIO, options: CliOptions): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			skill: { type: "string" },
			model: { type: "string" },
			effort: { type: "string" },
			workspace: { type: "string" },
			budget: { type: "string" },
			"no-review": { type: "boolean" },
			"allow-all": { type: "boolean" },
			image: { type: "string", multiple: true },
		},
	});
	const instruction = positionals.join(" ").trim();
	if (!instruction) throw usageError("nexo run needs an instruction");
	const images: ImageContent[] = [];
	const imageLabels: string[] = [];
	for (const path of values.image ?? []) {
		try {
			const loaded = loadImageFile(resolvePath(options.cwd ?? process.cwd(), path));
			images.push(loaded.image);
			imageLabels.push(describeImage(basename(path), loaded));
		} catch (error) {
			throw usageError(`--image ${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (values.effort !== undefined && !(EFFORTS as readonly string[]).includes(values.effort)) {
		throw usageError(`--effort must be one of ${EFFORTS.join(", ")}`);
	}
	const budgetUsd = values.budget === undefined ? undefined : Number(values.budget);
	if (budgetUsd !== undefined && !(Number.isFinite(budgetUsd) && budgetUsd > 0)) throw usageError("--budget must be a positive number of USD");

	// The root run's thinking goes to stderr, dimmed, one line at a time: a secret split across deltas is whole within its
	// line when the line is redacted. `thinkingLine` holds the unfinished line, null when the model is not thinking.
	let thinkingLine: string | null = null;
	const writeThinking = (line: string): void => {
		const shown = line.replace(/\t/g, "  ").replace(/\*\*([^*]+)\*\*/g, "$1");
		if (shown.trim()) io.stderr.write(`\x1b[2m  ✻ ${escapeControl(runtime.redact(shown))}\x1b[22m\n`);
	};
	const endThinking = (): void => {
		if (thinkingLine !== null) writeThinking(thinkingLine);
		thinkingLine = null;
	};

	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const paths = resolveNexoPaths(env);
	const models = options.models ?? nexoModels(paths);
	await ensureNamedModels(models, createSettings({ paths, cwd, env, models }), io, { model: values.model, signal: options.signal });
	const runtime = createRuntime({
		env,
		cwd,
		prompter: options.prompter ?? defaultPrompter(),
		models,
		onEvent: (event) => {
			if (event.type === "thinking_delta" && event.depth === 0) {
				const lines = `${thinkingLine ?? ""}${event.delta}`.split("\n");
				thinkingLine = lines.pop() ?? "";
				for (const line of lines) writeThinking(line);
				return;
			}
			if (event.depth === 0) endThinking();
			if (event.type === "text_delta" && event.depth === 0) io.stdout.write(event.delta);
			if (event.type === "run_start" && event.depth > 0) io.stderr.write(`  ↳ subagent ${event.runId.slice(-6)}: ${event.instruction.split("\n")[0]?.slice(0, 80)}\n`);
			if (event.type === "tool_start") io.stderr.write(`${"  ".repeat(event.depth)}  · ${event.toolName}\n`);
			if (event.type === "approval") io.stderr.write(`\x1b[2m${"  ".repeat(event.depth)}    auto-allowed: ${escapeControl(event.reason)}\x1b[22m\n`);
			if (event.type === "escalation" && event.applied) io.stderr.write(escalationLine(event.depth, event.model, event.trigger, event.reason));
			if (event.type === "loop_guard") {
				const what = event.kind === "max_tool_calls" ? `tool-call cap reached (loop.maxToolCalls ${event.limit}); asked the agent to report` : `blocked ${escapeControl(event.toolName)}: ${event.count} identical calls in a row (loop.repeatLimit ${event.limit})`;
				io.stderr.write(`${"  ".repeat(event.depth)}  ⚠ ${what}\n`);
			}
			if (event.type === "context_trim" && event.depth === 0) io.stderr.write(`  · context nearly full: cleared ${event.cleared} old tool outputs (~${event.tokensBefore} → ~${event.tokensAfter} tokens)\n`);
		},
		onLearnEvent: (event) => {
			const line = learnEventLine(event);
			if (line) io.stderr.write(`learn${line.slice(1)}\n`);
		},
	});

	for (const warning of judgeFamilyWarnings(runtime.config)) io.stderr.write(`warning: ${escapeControl(warning)}\n`);
	// `nexo run "/impeccable init"` reads like `nexo run --skill impeccable init`, matching the TUI and SDK sessions.
	const invoked = values.skill ? null : parseSkillInvocation(instruction, runtime.skills.skills.keys());
	let result: Awaited<ReturnType<typeof runtime.engine.run>>;
	try {
		result = await runtime.engine.run(
			{
				instruction: withAttachedImagesNote(invoked?.instruction ?? instruction, imageLabels),
				...(images.length > 0 ? { images } : {}),
				skill: values.skill ?? invoked?.skill,
				model: values.model,
				effort: values.effort as Effort | undefined,
				workspace: values.workspace,
				projectDir: options.cwd ?? process.cwd(),
				budgetUsd,
				allowAll: values["allow-all"] === true,
			},
			options.signal,
		);
	} finally {
		endThinking();
		await runtime.mcp?.close();
	}
	io.stdout.write("\n");
	const mark = result.status === "succeeded" ? "✓" : "✗";
	const unknown = result.costUnknown ? " (some calls unpriced)" : "";
	io.stderr.write(`${mark} ${result.status} · $${result.costUsd.toFixed(4)}${unknown} · trajectory ${result.trajectoryId ?? "-"}${result.runDir ? ` · ${result.runDir}` : ""}\n`);
	for (const line of scoreLines(result)) io.stderr.write(`${line}\n`);
	if (result.error) printError(io, result.error);
	if (result.status === "aborted") return EXIT_SIGINT;
	const asker = values["no-review"] ? null : options.reviewAsker === undefined ? defaultReviewAsker() : options.reviewAsker;
	if (asker && result.trajectoryId) {
		if (options.signal?.aborted) return EXIT_SIGINT;
		try {
			await promptReview({ asker, db: runtime.db, runId: result.trajectoryId, redact: runtime.redact, io, signal: options.signal, learn: runtime.config.learning.enabled });
		} catch (error) {
			if (!(error instanceof NexoError)) throw error;
			printError(io, error.toPayload());
		}
		if (options.signal?.aborted) return EXIT_SIGINT;
	}
	// Learn from this run now, bounded by learning.drainAfterRunMs; a learning failure never changes the exit code.
	const drainMs = runtime.config.learning.enabled ? runtime.config.learning.drainAfterRunMs : 0;
	if (drainMs > 0) {
		try {
			await runtime.learner.drain({ deadlineMs: drainMs, signal: options.signal });
		} catch (error) {
			runtime.logger.warn("learning after the run failed", { error });
		}
	}
	if (result.status === "succeeded") return 0;
	return result.error ? exitCodeFor(result.error.code) : 1;
}

function costCommand(args: string[], io: CliIO, options: CliOptions): number {
	const { values } = parseArgs({ args, options: { by: { type: "string" }, since: { type: "string" } } });
	const paths = resolveNexoPaths(options.env ?? process.env);
	ensureNexoDirs(paths);
	let report: CostReport;
	try {
		report = costReport(openDb(paths.db), { by: values.by ?? "model", since: values.since });
	} catch (error) {
		if (error instanceof NexoError && error.code === "INVALID_REQUEST") throw usageError(error.message);
		throw error;
	}
	io.stdout.write(`Cost by ${report.by} since ${report.since}\n`);
	for (const r of report.rows) {
		io.stdout.write(`  ${r.key.padEnd(40)} $${r.costUsd.toFixed(4).padStart(10)}  ${r.calls} calls${r.unknownCalls ? `  (${r.unknownCalls} unpriced)` : ""}\n`);
	}
	io.stdout.write(`  ${"total".padEnd(40)} $${report.totalUsd.toFixed(4).padStart(10)}\n`);
	return 0;
}

function reindexCommand(io: CliIO, options: CliOptions): number {
	const paths = resolveNexoPaths(options.env ?? process.env);
	ensureNexoDirs(paths);
	const result = reindex(openDb(paths.db), paths.runs, paths.sessions);
	io.stdout.write(`Reindexed ${result.runs} runs, ${result.spans} spans, ${result.sessions} sessions\n`);
	for (const dir of result.skipped) io.stderr.write(`skipped unreadable directory: ${dir}\n`);
	return 0;
}

export async function runCli(argv: string[], io: CliIO, options: CliOptions = {}): Promise<number> {
	const [command, ...rest] = argv;
	const stdio = options.stdio ?? process;
	try {
		if (command === undefined || (command.startsWith("-") && command !== "--help" && command !== "-h" && command !== "--version" && command !== "-v")) {
			return await interactiveCommand(argv, io, options, stdio);
		}
		switch (command) {
			case "run":
				return await runCommand(rest, io, options);
			case "cost":
				return costCommand(rest, io, options);
			case "reindex":
				return reindexCommand(io, options);
			case "review-queue":
				return reviewQueueCommand(rest, io, options);
			case "learn":
				return await learnCommand(rest, io, options);
			case "memory":
				return memoryCommand(rest, io, options);
			case "playbook":
				return playbookCommand(rest, io, options);
			case "doctor":
				return doctorCommand(rest, io, options);
			case "search":
				return await searchCommand(rest, io, options);
			case "init":
				return await initCommand(rest, io, options, stdio);
			case "update":
				return await updateCommand(io, options);
			case "home":
				return homeCommand(rest, io, options);
			case "areas":
				return areasCommand(rest, io, options);
			case "sessions":
				return sessionsCommand(rest, io, options);
			// Read-only listing of the same file the TUI's Up key uses.
			case "history":
				return historyCommand(rest, io, options);
			case "settings":
				return rest.length === 0 ? await settingsScreenCommand(io, options, stdio) : await settingsCommand(rest, io, options, stdio);
			case "ui": {
				const { values } = parseArgs({ args: rest, options: { port: { type: "string" } } });
				return await runUi({ env: options.env ?? process.env, cwd: options.cwd ?? process.cwd(), port: values.port, io, signal: options.signal, models: options.models });
			}
			case "remote":
				return await remoteCommand(rest, io, options, stdio);
			case "help":
			case "--help":
			case "-h":
				io.stdout.write(USAGE);
				return 0;
			case "--version":
			case "-v":
				io.stdout.write(`${nexoVersion()}\n`);
				return 0;
			default:
				throw usageError(`Unknown command "${command}"`);
		}
	} catch (error) {
		const payload = error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS")
			? usageError(error.message).toPayload()
			: toErrorPayload(error);
		printError(io, payload);
		return exitCodeFor(payload.code);
	}
}
