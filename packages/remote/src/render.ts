import { homedir } from "node:os";
import { restatementPrefixes, typedText } from "@nexo/core";
import type { TranscriptLine } from "@nexo/store";
import type { Redactor } from "@nexo/telemetry";
import type { RemoteEvent, TurnsPage, TurnStatus } from "../public/lib/types.ts";

/** Most bytes of one tool's output sent to the phone. */
export const TOOL_OUTPUT_BYTES = 64 * 1024;
/** Characters of a tool's output shown under its collapsed row. */
export const TOOL_PREVIEW_CHARS = 2000;
/** Turns in a session snapshot and in each page of earlier turns. */
export const SNAPSHOT_TURNS = 3;
/** Most bytes of tool output in one snapshot or page; older tools beyond it keep only their preview. */
export const SNAPSHOT_OUTPUT_BYTES = 1024 * 1024;

const SUMMARY_CHARS = 200;
const ARGS_CHARS = 8000;
const CUT_NOTE_BYTES = 96;

type ToolEvent = Extract<RemoteEvent, { type: "tool" }>;

/** What the run index knows about one turn of a session, for the turn's footer. */
export interface TurnRunInfo {
	turnIndex: number;
	status: "running" | TurnStatus;
	costUsd: number;
	startedAt: string;
	endedAt: string | null;
	/** Id of the model the turn ended on. */
	model: string | null;
	error: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** `text` cut to at most `maxBytes` of UTF-8, with a note saying how much was left out. */
export function capOutput(text: string, maxBytes: number = TOOL_OUTPUT_BYTES): string {
	if (Buffer.byteLength(text) <= maxBytes) return text;
	const kept = Buffer.from(text)
		.subarray(0, Math.max(0, maxBytes - CUT_NOTE_BYTES))
		.toString("utf8")
		.replace(/�+$/, "");
	return `${kept}\n[output cut: ${text.length - kept.length} more characters are on the Mac]`;
}

/** A directory with the home directory written as `~`. */
export function homeLabel(dir: string, home: string = homedir()): string {
	const base = home.replace(/\/+$/, "");
	if (!base) return dir;
	if (dir === base) return "~";
	return dir.startsWith(`${base}/`) ? `~${dir.slice(base.length)}` : dir;
}

const SUBJECT_KEY: Record<string, string> = { bash: "command", read: "path", write: "path", edit: "path", web_fetch: "url", web_search: "query", load_skill: "name" };

function compactJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

/** One line that says what a tool call acts on: the command, path, URL or query. */
export function toolSummary(name: string, args: unknown): string {
	const rec = isRecord(args) ? args : {};
	const key = SUBJECT_KEY[name];
	const value = key ? rec[key] : undefined;
	let subject: string;
	if (typeof value === "string") subject = value;
	else if (name === "read" && Array.isArray(rec.paths)) subject = rec.paths.map((p) => (isRecord(p) && typeof p.path === "string" ? p.path : "")).filter(Boolean).join(", ");
	else if (name === "spawn" && Array.isArray(rec.tasks)) subject = `${rec.tasks.length} ${rec.tasks.length === 1 ? "task" : "tasks"}`;
	else if (name === "ask_user" && Array.isArray(rec.questions)) subject = `${rec.questions.length} ${rec.questions.length === 1 ? "question" : "questions"}`;
	else subject = Object.keys(rec).length > 0 ? compactJson(rec) : "";
	const line = oneLine(subject);
	return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS)}…` : line;
}

/** A tool call's arguments for its expanded row: the command for bash, pretty JSON otherwise. */
export function toolArgsText(name: string, args: unknown): string {
	let text: string;
	if (name === "bash" && isRecord(args) && typeof args.command === "string") text = `$ ${args.command}`;
	else {
		try {
			text = JSON.stringify(args ?? {}, null, 2) ?? "";
		} catch {
			text = "";
		}
	}
	return text.length > ARGS_CHARS ? `${text.slice(0, ARGS_CHARS)}\n[…${text.length - ARGS_CHARS} more characters]` : text;
}

/** Text of a pi message's content: the string itself, or its text blocks joined (images become `[image]`). */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (isRecord(block) ? (block.type === "text" && typeof block.text === "string" ? block.text : block.type === "image" ? "[image]" : "") : "")).join("");
}

function isoOf(timestamp: unknown): string | null {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return null;
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** What the user typed in a turn's first message: without restated older messages, `!` command notes and @-file contents. */
function userTyped(raw: string, prefixes: readonly string[]): string {
	let text = raw;
	for (const prefix of prefixes) {
		if (text.startsWith(prefix)) {
			text = text.slice(prefix.length);
			break;
		}
	}
	return typedText(text);
}

function durationBetween(startIso: string, endIso: string | null): number | null {
	if (!endIso) return null;
	const ms = Date.parse(endIso) - Date.parse(startIso);
	return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** One recorded turn as render items: the user's message, then thinking, tool calls with their results and the answer. */
function renderTurn(turnIndex: number, lines: readonly TranscriptLine[], prefixes: readonly string[], run: TurnRunInfo | undefined): RemoteEvent[] {
	const start: Extract<RemoteEvent, { type: "turn_start" }> = { type: "turn_start", turnIndex, text: "", at: null };
	const items: RemoteEvent[] = [start];
	const tools = new Map<string, ToolEvent>();
	let started = false;
	let count = 0;
	let model: string | null = null;
	for (const line of lines) {
		if (line.type === "compaction") {
			items.push({ type: "note", text: line.summary ? "Earlier turns were summarized to save context" : "The conversation was cleared here" });
			continue;
		}
		const message = line.message;
		if (!isRecord(message)) continue;
		if (message.role === "user") {
			const raw = textOf(message.content);
			if (!started) {
				started = true;
				start.text = userTyped(raw, prefixes);
				start.at = isoOf(message.timestamp);
				continue;
			}
			// Later user messages are steered ones; messages nexo writes in the user role (continuations) are left out.
			const typed = typedText(raw);
			if (typed && !typed.startsWith("[nexo]")) items.push({ type: "steer_injected", text: typed });
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			if (typeof message.model === "string" && message.model) model = message.model;
			for (const block of message.content as unknown[]) {
				if (!isRecord(block)) continue;
				count += 1;
				if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
					items.push({ type: "block", blockId: `h${turnIndex}-${count}`, runId: "", depth: 0, kind: "thinking", text: block.thinking, done: true, durationMs: null });
				} else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
					items.push({ type: "block", blockId: `h${turnIndex}-${count}`, runId: "", depth: 0, kind: "text", text: block.text, done: true, durationMs: null });
				} else if (block.type === "toolCall") {
					const name = typeof block.name === "string" ? block.name : "tool";
					const id = typeof block.id === "string" && block.id ? block.id : `h${turnIndex}-${count}`;
					const tool: ToolEvent = {
						type: "tool",
						toolCallId: id,
						runId: "",
						depth: 0,
						name,
						summary: toolSummary(name, block.arguments),
						args: toolArgsText(name, block.arguments),
						// Until its result line is seen, a call counts as unfinished (the turn stopped first).
						state: "error",
						durationMs: null,
						preview: "",
						output: "No result was recorded: the turn stopped first.",
					};
					tools.set(id, tool);
					items.push(tool);
				}
			}
		} else if (message.role === "toolResult") {
			const tool = typeof message.toolCallId === "string" ? tools.get(message.toolCallId) : undefined;
			if (!tool) continue;
			const output = textOf(message.content);
			tool.state = message.isError === true ? "error" : "ok";
			tool.output = capOutput(output);
			tool.preview = output.slice(0, TOOL_PREVIEW_CHARS);
		}
	}
	if (run && run.status === "running") return items;
	items.push({
		type: "turn_end",
		turnIndex,
		status: run ? (run.status as TurnStatus) : "succeeded",
		costUsd: run ? run.costUsd : null,
		durationMs: run ? durationBetween(run.startedAt, run.endedAt) : null,
		model: run?.model ?? model,
		error: run?.error ?? null,
		stoppedFromPhone: false,
		returned: null,
	});
	return items;
}

/**
 * `items` with tool output limited to `maxBytes` in total, newest tools first: an older tool beyond the limit keeps its
 * preview and a note, so a long session's snapshot stays small enough for a phone.
 */
export function fitOutputs(items: readonly RemoteEvent[], maxBytes: number = SNAPSHOT_OUTPUT_BYTES): RemoteEvent[] {
	let remaining = maxBytes;
	const out = [...items];
	for (let i = out.length - 1; i >= 0; i--) {
		const item = out[i];
		if (!item || item.type !== "tool") continue;
		const size = Buffer.byteLength(item.output);
		if (size <= remaining) remaining -= size;
		else {
			remaining = 0;
			out[i] = { ...item, output: `${item.preview}\n[The rest of this output is not loaded on the phone.]` };
		}
	}
	return out;
}

export interface TurnsPageOptions {
	redact: Redactor;
	/** Only turns with a lower index; absent means the newest turns. */
	beforeTurn?: number;
	/** Turns in the page (default SNAPSHOT_TURNS). */
	limit?: number;
	/** Run index rows of the session's turns, by turn index. */
	runs?: ReadonlyMap<number, TurnRunInfo>;
}

/**
 * The newest `limit` recorded turns (before `beforeTurn` when given) as render items, redacted. Turns come from the
 * transcript's message lines; a compaction marker shows as a note in the turn it happened in.
 */
export function turnsPage(lines: readonly TranscriptLine[], options: TurnsPageOptions): TurnsPage {
	const byTurn = new Map<number, TranscriptLine[]>();
	const recorded = new Set<number>();
	for (const line of lines) {
		const list = byTurn.get(line.turnIndex);
		if (list) list.push(line);
		else byTurn.set(line.turnIndex, [line]);
		if (line.type === "message") recorded.add(line.turnIndex);
	}
	const all = [...recorded].sort((a, b) => a - b);
	const before = options.beforeTurn;
	const candidates = before === undefined ? all : all.filter((turn) => turn < before);
	const shown = candidates.slice(-(options.limit ?? SNAPSHOT_TURNS));
	const prefixes = restatementPrefixes(lines);
	const items = shown.flatMap((turn) => renderTurn(turn, byTurn.get(turn) ?? [], prefixes, options.runs?.get(turn)));
	const earlierTurns = candidates.length - shown.length;
	return { items: options.redact(fitOutputs(items)), firstTurn: shown[0] ?? null, earlierTurns, hasEarlier: earlierTurns > 0 };
}
