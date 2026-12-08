import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve, sep } from "node:path";

/** A file path in a final answer that the user cannot rely on. */
export interface AnswerPathProblem {
	path: string;
	problem: "temporary" | "missing" | "scratch";
}

export interface AnswerPathContext {
	/** The nexo home: run folders under it are kept, so paths into it are not temporary even when it lives in a temp dir. */
	nexoHome: string;
	/** The run's per-turn scratch workspace; set only when the run has an outputs directory to use instead. */
	scratchWorkspace?: string;
	/** Where final files belong (a session's outputs directory). */
	outputsDir?: string;
	/** The directory nexo was launched in. */
	projectDir?: string;
	/** Injected for tests. */
	exists?: (path: string) => boolean;
	home?: string;
	tempRoots?: readonly string[];
}

const MAX_PROBLEMS = 8;

function within(path: string, dir: string): boolean {
	return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

function real(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolve(path);
	}
}

/** The system's temp directories, in both the spelling programs report and the one they resolve to. */
function defaultTempRoots(): string[] {
	const roots = new Set<string>(["/tmp", "/private/tmp", "/var/tmp", "/var/folders", "/private/var/folders"]);
	const tmp = tmpdir();
	roots.add(tmp);
	roots.add(real(tmp));
	return [...roots];
}

/** Absolute and `~/` paths written in `text`, in order, without the punctuation prose puts after them. */
export function absolutePathsIn(text: string, home: string = homedir()): string[] {
	const found = new Set<string>();
	// A path starts at the beginning, after whitespace, or after an opening quote, bracket or backtick; `file://` links count.
	const pattern = /(?:^|[\s`'"(\[<=])(?:file:\/\/)?((?:~\/|\/)[^\s`'"()\[\]<>]+)/g;
	for (const match of text.matchAll(pattern)) {
		let path = (match[1] as string).replace(/[.,;:!?*]+$/, "");
		if (path.startsWith("~/")) path = home + path.slice(1);
		try {
			path = decodeURI(path);
		} catch {
			// not a URI-encoded path
		}
		if (path.length > 1 && !path.startsWith("//")) found.add(path);
	}
	return [...found];
}

/**
 * The file paths in a final answer that the user cannot rely on:
 *
 * - `temporary`: inside a system temp directory (a provider CLI's throwaway folder), which is deleted;
 * - `scratch`: inside the run's per-turn workspace although the run has an outputs directory, so the path goes stale
 *   when the next turn works in a fresh copy;
 * - `missing`: under the user's home, the launch directory or the outputs directory, but not on disk.
 *
 * Paths elsewhere (URL routes such as `/api/v3/reports`, paths on other machines) are not judged.
 */
export function answerPathProblems(output: string, ctx: AnswerPathContext): AnswerPathProblem[] {
	const exists = ctx.exists ?? existsSync;
	const home = ctx.home ?? homedir();
	const nexoHome = real(ctx.nexoHome);
	const tempRoots = ctx.tempRoots ?? defaultTempRoots();
	const scratch = ctx.scratchWorkspace && ctx.outputsDir ? real(ctx.scratchWorkspace) : null;
	const local = [home, real(home), ...(ctx.projectDir ? [ctx.projectDir, real(ctx.projectDir)] : []), ...(ctx.outputsDir ? [ctx.outputsDir, real(ctx.outputsDir)] : []), nexoHome];
	const problems: AnswerPathProblem[] = [];
	for (const path of absolutePathsIn(output, home)) {
		if (problems.length >= MAX_PROBLEMS) break;
		const inNexoHome = within(path, nexoHome) || within(path, ctx.nexoHome);
		if (!inNexoHome && tempRoots.some((root) => within(path, root))) problems.push({ path, problem: "temporary" });
		else if (scratch && (within(path, scratch) || within(path, ctx.scratchWorkspace as string))) {
			// The workspace folder itself may be named as where the working files are; a file in it is what goes stale.
			if (path !== scratch && path !== ctx.scratchWorkspace) problems.push({ path, problem: "scratch" });
		} else if (local.some((root) => within(path, root)) && !exists(path)) problems.push({ path, problem: "missing" });
	}
	return problems;
}

const WHY: Record<AnswerPathProblem["problem"], string> = {
	temporary: "is in a temporary directory that is deleted",
	scratch: "is in this turn's scratch workspace, which the next turn replaces with a new folder",
	missing: "does not exist",
};

/** The message that sends the agent back once to put its final files where the user can open them. */
export function answerPathsPrompt(problems: readonly AnswerPathProblem[], outputsDir: string | undefined): string {
	return [
		"[nexo] Your answer names files the user cannot rely on:",
		...problems.map((p) => `- ${p.path} ${WHY[p.problem]}`),
		"",
		outputsDir
			? `Put every file the user is meant to open in the outputs directory ${outputsDir} (copy it there; changes to project files stay in the launch directory), check that it exists, and give your complete final answer again with the correct absolute paths. A path that was only working data can be dropped from the answer.`
			: "Write each file the user is meant to open to a directory that is kept (the workspace, or where the user asked), check that it exists, and give your complete final answer again with the correct absolute paths. A path that was only working data can be dropped from the answer.",
	].join("\n");
}
