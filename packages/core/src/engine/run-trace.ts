import type { AfterToolCallContext, AfterToolCallResult, AgentEvent } from "@earendil-works/pi-agent-core";
import { usageCredits } from "../cost/credits.ts";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { RunDir } from "@nexo/store";
import type { Redactor } from "@nexo/telemetry";
import { TOOL_OUTPUT_PREFIX } from "@nexo/tools";
import type { PricedUsage } from "../cost/pricing.ts";
import type { ActiveModel } from "./escalation.ts";
import { contentText, recordedContent } from "./messages.ts";
import type { Recorder } from "./recorder.ts";
import type { EngineEvent } from "./run.ts";

/** Longest tool result or model reply kept inline; larger ones are saved under `tool_outputs/`. */
const INLINE_LIMIT = 32_768;
const TOOL_RESULT_EXCERPT_CHARS = 8_000;

/** Longest tool result text carried by a `tool_end` preview (`output` carries all of it). */
export const TOOL_END_PREVIEW_CHARS = 2_000;

/** The head and tail of a large tool result, with a note pointing at the saved full text. */
function toolOutputExcerpt(text: string, pointer: string): string {
	const omitted = text.length - 2 * TOOL_RESULT_EXCERPT_CHARS;
	const note = `[${omitted} characters omitted. The full output is saved; read it with read({ path: "${pointer}", offset, limit }), where offset and limit count lines.]`;
	return `${text.slice(0, TOOL_RESULT_EXCERPT_CHARS)}\n\n${note}\n\n${text.slice(-TOOL_RESULT_EXCERPT_CHARS)}`;
}

const IMAGE_FILE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** Saves images into the run directory as `<prefix>-<n>.<ext>` and returns their relative paths; a failed write is skipped. */
export function saveImages(runDir: RunDir, prefix: string, images: readonly { data: string; mimeType: string }[]): string[] {
	return images.flatMap((image, i) => {
		try {
			return [runDir.writeImage(`${prefix}-${i + 1}.${IMAGE_FILE_EXTENSIONS[image.mimeType] ?? "png"}`, image.data)];
		} catch {
			return [];
		}
	});
}

/** `{ images: [paths] }` for a tool result that returned images (saved under `prefix`), else nothing. */
function imagesAttr(runDir: RunDir, prefix: string, content: unknown): { images?: string[] } {
	if (!Array.isArray(content)) return {};
	const images = content.filter((b): b is { type: "image"; data: string; mimeType: string } => b?.type === "image" && typeof b.data === "string");
	if (images.length === 0) return {};
	const paths = saveImages(runDir, prefix, images);
	return paths.length > 0 ? { images: paths } : {};
}

export interface RunTraceDeps {
	recorder: Recorder;
	runDir: RunDir;
	runId: string;
	depth: number;
	/** The run span; turn spans hang under it. */
	rootSpan: string;
	now: () => Date;
	redact: Redactor;
	/** The model requests currently go to; its call spans name it. */
	active: () => ActiveModel;
	/** Charges one finished model call to the run and returns its price. */
	charge: (model: Model<Api>, msg: AssistantMessage) => PricedUsage;
	/** How a tool call was approved, recorded on its span. */
	approvedBy: (toolCallId: string) => string | undefined;
	emit: (event: EngineEvent) => void;
}

/**
 * Records one run's agent loop from pi's events: a span per turn, model call and tool call, the run's streaming events
 * (`text_delta`, `thinking_delta`, `tool_start`, `tool_end`), and large tool results saved to `tool_outputs/`. Each
 * finished model call is charged here, since its span carries the price.
 */
export class RunTrace {
	private readonly deps: RunTraceDeps;
	private turnIndex = 0;
	private turnSpan: string | null = null;
	private llmSpan: string | null = null;
	/** When the open model call started, and how long its first output and first answer text took (null until seen). */
	private llmStartedAt = 0;
	private firstChunkMs: number | null = null;
	private firstTextMs: number | null = null;
	private readonly toolSpans = new Map<string, string>();
	private readonly payloadRefs = new Map<string, string>();
	private completed = 0;

	constructor(deps: RunTraceDeps) {
		this.deps = deps;
	}

	/** Model calls of the run that ended without an error. */
	get completedCalls(): number {
		return this.completed;
	}

	toolSpanId(toolCallId: string): string | null {
		return this.toolSpans.get(toolCallId) ?? null;
	}

	/** The span work done for a tool call hangs under: its tool span, else the open turn, else the run. */
	spanFor(toolCallId: string): string {
		return this.toolSpans.get(toolCallId) ?? this.turnSpan ?? this.deps.rootSpan;
	}

	/** The model call and turn spans still open, for the run's end to close. */
	openSpans(): string[] {
		return [this.llmSpan, this.turnSpan].filter((id): id is string => id !== null);
	}

	/** pi's `afterToolCall`: a result over the inline limit is saved in full and the model gets its head and tail. */
	afterToolCall({ toolCall, result }: AfterToolCallContext): AfterToolCallResult | undefined {
		const text = contentText(result.content);
		const spanId = this.toolSpans.get(toolCall.id);
		if (text.length <= INLINE_LIMIT || !spanId) return undefined;
		const payloadRef = this.deps.runDir.writeToolOutput(spanId, text);
		this.payloadRefs.set(toolCall.id, payloadRef);
		const pointer = `${TOOL_OUTPUT_PREFIX}${payloadRef.slice("tool_outputs/".length)}`;
		const nonText = result.content.filter((block) => block.type !== "text");
		return { content: [{ type: "text", text: toolOutputExcerpt(text, pointer) }, ...nonText] };
	}

	onAgentEvent(event: AgentEvent): void {
		const { recorder, runDir, runId, depth, now, redact, emit } = this.deps;
		switch (event.type) {
			case "turn_start":
				this.turnSpan = recorder.start({ kind: "turn", name: `turn ${++this.turnIndex}`, parentSpanId: this.deps.rootSpan });
				break;
			case "message_start": {
				if (event.message.role !== "assistant") break;
				if (this.llmSpan) recorder.finish(this.llmSpan, { status: "error", attrs: { reason: "superseded by a new assistant message" } });
				const { model, resolved } = this.deps.active();
				this.llmStartedAt = now().getTime();
				this.firstChunkMs = null;
				this.firstTextMs = null;
				this.llmSpan = recorder.start({
					kind: "llm_call",
					name: model.id,
					parentSpanId: this.turnSpan ?? this.deps.rootSpan,
					model: model.id,
					provider: model.provider,
					tier: resolved.role ?? "custom",
					effort: resolved.effort,
					modelSource: resolved.source,
				});
				break;
			}
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta") this.firstChunkMs ??= now().getTime() - this.llmStartedAt;
				if (update.type === "thinking_delta" && update.delta) emit({ type: "thinking_delta", runId, depth, delta: update.delta });
				if (update.type === "text_delta") {
					this.firstTextMs ??= now().getTime() - this.llmStartedAt;
					emit({ type: "text_delta", runId, depth, delta: update.delta });
				}
				break;
			}
			case "message_end": {
				if (event.message.role !== "assistant" || !this.llmSpan) break;
				const msg = event.message as AssistantMessage;
				if (msg.stopReason !== "error" && msg.stopReason !== "aborted") this.completed++;
				const priced = this.deps.charge(this.deps.active().model, msg);
				const content = redact(recordedContent(msg));
				const contentJson = JSON.stringify(content);
				const contentRef = contentJson.length > INLINE_LIMIT ? runDir.writeToolOutput(this.llmSpan, contentJson) : null;
				recorder.finish(this.llmSpan, {
					status: msg.stopReason === "error" || msg.stopReason === "aborted" ? "error" : "ok",
					tokensIn: msg.usage.input,
					tokensOut: msg.usage.output,
					cacheRead: msg.usage.cacheRead,
					cacheWrite: msg.usage.cacheWrite,
					costUsd: priced.costUsd,
					costUnknown: priced.costUnknown,
					payloadRef: contentRef,
					attrs: {
						stopReason: msg.stopReason,
						errorMessage: msg.errorMessage,
						responseModel: msg.responseModel,
						// Time to the first streamed output (thinking included) and to the first answer text; absent when nothing streamed.
						firstChunkMs: this.firstChunkMs ?? undefined,
						firstTextMs: this.firstTextMs ?? undefined,
						// Plan credits the provider billed for the call (Kiro); absent for providers that bill by token.
						credits: usageCredits(msg.usage) || undefined,
						content: contentRef ? undefined : content,
					},
				});
				this.llmSpan = null;
				break;
			}
			case "tool_execution_start": {
				const kind = event.toolName === "load_skill" ? "skill_load" : "tool_call";
				this.toolSpans.set(event.toolCallId, recorder.start({ kind, name: event.toolName, parentSpanId: this.turnSpan ?? this.deps.rootSpan, attrs: { args: redact(event.args) } }));
				emit({ type: "tool_start", runId, depth, toolName: event.toolName, toolCallId: event.toolCallId, args: redact(event.args) });
				break;
			}
			case "tool_execution_end": {
				const resultContent = (event.result as { content?: unknown } | undefined)?.content;
				const output = redact(contentText(resultContent));
				emit({
					type: "tool_end",
					runId,
					depth,
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					isError: event.isError,
					durationMs: event.durationMs ?? 0,
					preview: output.slice(0, TOOL_END_PREVIEW_CHARS),
					output,
				});
				const spanId = this.toolSpans.get(event.toolCallId);
				if (!spanId) break;
				const payloadRef = this.payloadRefs.get(event.toolCallId) ?? null;
				recorder.finish(spanId, {
					status: event.isError ? "error" : "ok",
					payloadRef,
					attrs: {
						durationMs: event.durationMs,
						result: payloadRef ? undefined : output,
						approvedBy: this.deps.approvedBy(event.toolCallId),
						...imagesAttr(runDir, `tool_outputs/${spanId}-image`, resultContent),
					},
				});
				break;
			}
			case "turn_end":
				if (this.turnSpan) recorder.finish(this.turnSpan, { status: "ok" });
				this.turnSpan = null;
				break;
			default:
				break;
		}
	}
}
