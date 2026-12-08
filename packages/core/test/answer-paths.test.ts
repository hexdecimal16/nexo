import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { absolutePathsIn, answerPathProblems, answerPathsPrompt } from "../src/engine/answer-paths.ts";
import { createEngine } from "../src/index.ts";
import { KIRO_CWD_NOTE } from "../src/providers/kiro-p.ts";
import { environmentBlock } from "../src/engine/environment.ts";
import { makeEnv } from "./helpers.ts";

const lastUserText = (context: TranscriptContext): string => {
	const msg = [...context.messages].reverse().find((m) => m.role === "user");
	return typeof msg?.content === "string" ? msg.content : (msg?.content.map((b) => ("text" in b ? b.text : "")).join("") ?? "");
};
const systemText = (context: TranscriptContext): string => context.messages.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");

describe("absolutePathsIn", () => {
	it("finds absolute, home and file:// paths and drops trailing punctuation", () => {
		const text = "The report is at `/Users/me/out/rca.md`. See also ~/notes/a.txt, [link](file:///Users/me/out/b%20c.md) and (/tmp/x/y.json).";
		expect(absolutePathsIn(text, "/Users/me")).toEqual(["/Users/me/out/rca.md", "/Users/me/notes/a.txt", "/Users/me/out/b c.md", "/tmp/x/y.json"]);
	});

	it("ignores relative paths, URLs and prose slashes", () => {
		expect(absolutePathsIn("src/app/router.tsx:100 and https://example.com/a/b and either/or and 3/4", "/Users/me")).toEqual([]);
	});
});

describe("answerPathProblems", () => {
	const ctx = {
		nexoHome: "/Users/me/.nexo",
		home: "/Users/me",
		tempRoots: ["/tmp", "/var/folders"],
		projectDir: "/Users/me/proj",
		exists: (path: string) => !path.includes("gone"),
	};

	it("flags temp folders, missing local files and, with an outputs directory, files in the per-turn workspace", () => {
		const output = [
			"RCA: /var/folders/7k/T/nexo-kiro-p-Av2UBd/rca.md",
			"Old cut: /Users/me/proj/gone.mp4",
			"Notes: /Users/me/.nexo/runs/R1/workspace/notes.md",
			"Final: /Users/me/.nexo/sessions/S1/outputs/final.md",
			"Route: /api/v3/reports and /admin?tab=users",
			"Server file: /etc/nginx/gone.conf",
		].join("\n");
		expect(
			answerPathProblems(output, { ...ctx, scratchWorkspace: "/Users/me/.nexo/runs/R1/workspace", outputsDir: "/Users/me/.nexo/sessions/S1/outputs" }),
		).toEqual([
			{ path: "/var/folders/7k/T/nexo-kiro-p-Av2UBd/rca.md", problem: "temporary" },
			{ path: "/Users/me/proj/gone.mp4", problem: "missing" },
			{ path: "/Users/me/.nexo/runs/R1/workspace/notes.md", problem: "scratch" },
		]);
	});

	it("accepts workspace files when the run has no outputs directory, and the workspace folder itself", () => {
		expect(answerPathProblems("See /Users/me/.nexo/runs/R1/workspace/notes.md", ctx)).toEqual([]);
		expect(
			answerPathProblems("Working files are in /Users/me/.nexo/runs/R1/workspace.", { ...ctx, scratchWorkspace: "/Users/me/.nexo/runs/R1/workspace", outputsDir: "/Users/me/.nexo/sessions/S1/outputs" }),
		).toEqual([]);
	});

	it("names each problem and the outputs directory in the correction", () => {
		const prompt = answerPathsPrompt([{ path: "/tmp/a.md", problem: "temporary" }], "/Users/me/.nexo/sessions/S1/outputs");
		expect(prompt).toContain("/tmp/a.md is in a temporary directory that is deleted");
		expect(prompt).toContain("outputs directory /Users/me/.nexo/sessions/S1/outputs");
	});
});

describe("final files", () => {
	it("tells the agent about the outputs directory and lets it write there", async () => {
		const env = makeEnv();
		const outputsDir = join(env.home, "sessions", "S1", "outputs");
		mkdirSync(outputsDir, { recursive: true });
		const target = join(outputsDir, "report.md");
		let system = "";
		env.faux.setResponses([
			async (context) => {
				system = systemText(context);
				return fauxAssistantMessage([fauxToolCall("write", { path: target, content: "# report" })]);
			},
			fauxAssistantMessage(`The report is at ${target}.`),
		]);
		const result = await createEngine(env.deps).run({ instruction: "Write a report", outputsDir, projectDir: env.home });
		expect(result).toMatchObject({ status: "succeeded", output: `The report is at ${target}.` });
		expect(readFileSync(target, "utf8")).toBe("# report");
		expect(system).toContain(`Outputs directory: ${outputsDir}`);
	});

	it("sends an answer that points into the per-turn workspace back once, and keeps the corrected answer", async () => {
		const env = makeEnv();
		const outputsDir = join(env.home, "sessions", "S1", "outputs");
		mkdirSync(outputsDir, { recursive: true });
		let correction = "";
		let scratch = "";
		env.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "rca.md", content: "rca" })]),
			async (context) => {
				// The agent names the file by its path in this turn's workspace, which the system prompt gave it.
				const workspace = /workspace directory is (\S+?)\. /.exec(systemText(context))?.[1] ?? "";
				scratch = workspace ? join(workspace, "rca.md") : "";
				return fauxAssistantMessage(`The RCA is at ${scratch}.`);
			},
			async (context) => {
				correction = lastUserText(context);
				return fauxAssistantMessage([fauxToolCall("write", { path: join(outputsDir, "rca.md"), content: "rca" })]);
			},
			fauxAssistantMessage(`The RCA is at ${join(outputsDir, "rca.md")}.`),
		]);
		const result = await createEngine(env.deps).run({ instruction: "Write the RCA", outputsDir });
		expect(scratch).not.toBe("");
		expect(correction).toContain("scratch workspace");
		expect(correction).toContain(scratch);
		expect(result).toMatchObject({ status: "succeeded", output: `The RCA is at ${join(outputsDir, "rca.md")}.` });
		expect(existsSync(join(outputsDir, "rca.md"))).toBe(true);
	});

	it("keeps the first answer when the correction turn fails", async () => {
		const env = makeEnv();
		env.faux.setResponses([
			fauxAssistantMessage("Saved to /tmp/nexo-kiro-p-abc123/report.md."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 Bad Request" }),
		]);
		const result = await createEngine(env.deps).run({ instruction: "Report" });
		expect(result).toMatchObject({ status: "succeeded", output: "Saved to /tmp/nexo-kiro-p-abc123/report.md." });
	});

	it("leaves an answer without file problems alone", async () => {
		const env = makeEnv();
		env.faux.setResponses([fauxAssistantMessage("The route is /api/v3/reports; nothing was written."), fauxAssistantMessage("never reached")]);
		expect(await createEngine(env.deps).run({ instruction: "Explain" })).toMatchObject({ output: "The route is /api/v3/reports; nothing was written." });
	});

	it("describes the outputs directory in the environment block and warns Kiro off its own folder", () => {
		expect(environmentBlock({ now: new Date(), outputsDir: "/o" })).toContain("- Outputs directory: /o.");
		expect(environmentBlock({ now: new Date() })).not.toContain("Outputs directory");
		expect(KIRO_CWD_NOTE).toContain("never write files there");
	});
});
