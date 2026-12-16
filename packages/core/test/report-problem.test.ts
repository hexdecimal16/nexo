import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { listSpans } from "@nexo/store";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/index.ts";
import { makeEnv } from "./helpers.ts";

describe("report_problem", () => {
	it("records the agent's report as a problem_report span under its tool call in a headless run", async () => {
		const env = makeEnv();
		const description = "The staging token in STAGING_TOKEN is rejected with 401";
		env.faux.setResponses([fauxAssistantMessage([fauxToolCall("report_problem", { kind: "credential", description })]), fauxAssistantMessage("Could not reach staging.")]);
		const result = await createEngine(env.deps).run({ instruction: "Check staging" });
		expect(result.status).toBe("succeeded");
		const spans = listSpans(env.deps.db, result.trajectoryId as string);
		const report = spans.find((s) => s.kind === "problem_report");
		expect(report).toMatchObject({ name: "credential", status: "ok", attrs: { kind: "credential", description } });
		const call = spans.find((s) => s.kind === "tool_call" && s.name === "report_problem");
		expect(call?.status).toBe("ok");
		expect(report?.parentSpanId).toBe(call?.id);
	});
});
