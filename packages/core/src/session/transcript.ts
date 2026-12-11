import type { Message } from "@earendil-works/pi-ai";
import type { TranscriptLine } from "@nexo/store";
import { MENTIONED_FILES_HEADER } from "./mentions.ts";
import { SHELL_NOTES_HEADER, SHELL_NOTES_MESSAGE_LABEL } from "./shell.ts";

/** Turns kept verbatim when older turns are compacted. */
export const KEEP_VERBATIM_TURNS = 2;

/**
 * The user's own messages from compacted turns are kept word for word instead of only through the summary: LLM
 * summaries drop most recurring details (Compact-Bench, arXiv 2610.31710), and rules lost that way are broken more
 * often after each compaction (arXiv 2612.09551). Each message is cut to VERBATIM_MESSAGE_CHARS, and the newest that
 * fit in VERBATIM_TOTAL_CHARS are kept; the summary still covers the rest.
 */
export const VERBATIM_MESSAGE_CHARS = 2_000;
export const VERBATIM_TOTAL_CHARS = 12_000;

const ASK_USER_TOOL = "ask_user";

/** Longest session title, in characters. */
export const TITLE_CHARS = 60;

/** Per-message cap on the text sent to the compaction call; tool results get the smaller cap. */
const SUMMARY_MESSAGE_CHARS = 8_000;
const SUMMARY_TOOL_RESULT_CHARS = 2_000;

export const COMPACTION_SYSTEM_PROMPT = `You compress the earlier part of a conversation between a user and nexo, an agent that works with tools in the user's workspace.
Write a concise summary that the agent will read instead of those turns. Keep:
- the user's goals, preferences and constraints;
- decisions made and their reasons;
- files created, changed or read, with their paths;
- important tool results and facts learned;
- open questions and the current state of the work.
The user's own messages are kept word for word next to your summary, so you need not quote them.
Use short bullets. No preamble.`;

/** The user-role message that stands in for compacted turns: the summary, then the user's messages from them word for word. */
export function summaryMessage(summary: string, timestamp: number, userMessages: readonly string[] = []): Message {
	const words = userMessages.length > 0 ? `\n\n[nexo] The user's messages from those turns, word for word, oldest first:\n\n${numbered(userMessages)}` : "";
	return { role: "user", content: `[nexo] Summary of the earlier conversation (older turns were compacted):\n\n${summary}${words}`, timestamp };
}

export function latestCompaction(lines: readonly TranscriptLine[]): Extract<TranscriptLine, { type: "compaction" }> | undefined {
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line?.type === "compaction") return line;
	}
	return undefined;
}

/** Message lines still in the active conversation: those after the latest compaction's replaced turns. */
export function activeMessageLines(lines: readonly TranscriptLine[]): Extract<TranscriptLine, { type: "message" }>[] {
	const through = latestCompaction(lines)?.replacedThroughTurn ?? 0;
	return lines.filter((l): l is Extract<TranscriptLine, { type: "message" }> => l.type === "message" && l.turnIndex > through);
}

/** The history the next turn starts from: the latest compaction summary (if any) and every active message. */
export function buildHistory(lines: readonly TranscriptLine[], timestamp: number): Message[] {
	const marker = latestCompaction(lines);
	const messages = activeMessageLines(lines).map((l) => l.message as Message);
	return marker?.summary ? [summaryMessage(marker.summary, timestamp, marker.userMessages), ...messages] : messages;
}

/** First non-empty line of the first user message, at most TITLE_CHARS characters. */
export function titleFrom(instruction: string): string {
	const line = instruction.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
	return line.length > TITLE_CHARS ? line.slice(0, TITLE_CHARS) : line;
}

function cap(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)} […${text.length - max} characters cut]` : text;
}

function blockText(content: Message["content"]): string {
	if (typeof content === "string") return content;
	return content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).join("");
}

/**
 * Plain-text rendering of turns for the compaction call, at most `maxChars` long: when the turns do not fit, the oldest
 * lines are dropped first (the previous summary is kept, cut to half of `maxChars` if needed).
 */
export function renderForSummary(previousSummary: string, messages: readonly Message[], maxChars = Number.POSITIVE_INFINITY): string {
	const head = previousSummary ? `Summary of the conversation before these turns:\n${cap(previousSummary, Math.floor(maxChars / 2))}\n\n` : "";
	const lines: string[] = [];
	for (const m of messages) {
		if (m.role === "user") lines.push(`[user] ${cap(blockText(m.content), SUMMARY_MESSAGE_CHARS)}`);
		else if (m.role === "toolResult") lines.push(`[tool result ${m.toolName}${m.isError ? " (error)" : ""}] ${cap(blockText(m.content), SUMMARY_TOOL_RESULT_CHARS)}`);
		else if (m.role === "assistant") {
			for (const block of m.content) {
				if (block.type === "text" && block.text) lines.push(`[assistant] ${cap(block.text, SUMMARY_MESSAGE_CHARS)}`);
				if (block.type === "toolCall") lines.push(`[assistant calls ${block.name}] ${cap(JSON.stringify(block.arguments), SUMMARY_TOOL_RESULT_CHARS)}`);
			}
		}
	}
	const dropped = "[earlier lines omitted]\n";
	let label = "Turns to summarize:\n";
	let size = head.length + label.length + lines.reduce((sum, l) => sum + l.length + 1, 0);
	let start = 0;
	while (size > maxChars && start < lines.length) {
		size -= (lines[start]?.length ?? 0) + 1;
		start++;
		if (start === 1) {
			label += dropped;
			size += dropped.length;
		}
	}
	return `${head}${label}${lines.slice(start).join("\n")}`.slice(0, Number.isFinite(maxChars) ? maxChars : undefined);
}

const RESTATED_HEADER =
	"[nexo] Older turns of this session were compacted. The user's messages from them follow word for word, oldest first, so the rules and preferences in them stay in view. The tasks in them may already be done; act on the new message below.";
const NEW_MESSAGE_LABEL = "[nexo] The user's new message:";

function numbered(messages: readonly string[]): string {
	return messages.map((m, i) => `(${i + 1}) ${m}`).join("\n\n");
}

/** What `withRestatedMessages` puts before a message; empty when there is nothing to restate. */
export function restatementPrefix(userMessages: readonly string[]): string {
	return userMessages.length === 0 ? "" : `${RESTATED_HEADER}\n\n${numbered(userMessages)}\n\n${NEW_MESSAGE_LABEL}\n`;
}

/**
 * The message for a turn after a compaction: the user's messages from the compacted turns word for word, then what the
 * user sent now. A rule restated next to the task is broken far less often than one left far back in the context
 * (under 2% against 33 to 38% in arXiv 2612.09551). The restatement is recorded with the turn, so later requests and
 * kept CLI sessions see the same history.
 */
export function withRestatedMessages(userMessages: readonly string[], instruction: string): string {
	return `${restatementPrefix(userMessages)}${instruction}`;
}

/** The prefixes `withRestatedMessages` may have put on recorded messages, newest compaction first. */
export function restatementPrefixes(lines: readonly TranscriptLine[]): string[] {
	const prefixes: string[] = [];
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line?.type === "compaction" && line.userMessages?.length) prefixes.push(restatementPrefix(line.userMessages));
	}
	return prefixes;
}

function stripPrefix(text: string, prefixes: readonly string[]): string {
	for (const prefix of prefixes) if (text.startsWith(prefix)) return text.slice(prefix.length);
	return text;
}

/** `messages` with restated messages taken off the user messages, so a later compaction neither summarizes nor keeps them twice. */
export function withoutRestatements(messages: readonly Message[], prefixes: readonly string[]): Message[] {
	if (prefixes.length === 0) return [...messages];
	return messages.map((m): Message => {
		if (m.role !== "user") return m;
		if (typeof m.content === "string") return { ...m, content: stripPrefix(m.content, prefixes) };
		let done = false;
		const content = m.content.map((b) => {
			if (done || b.type !== "text") return b;
			done = true;
			return { ...b, text: stripPrefix(b.text, prefixes) };
		});
		return { ...m, content };
	});
}

/** What the user typed in a recorded message, without nexo's `!` command notes and the contents of @-mentioned files. */
export function typedText(text: string): string {
	let typed = text;
	if (typed.startsWith(SHELL_NOTES_HEADER)) {
		// The last label: command output may contain the label too, what the user typed cannot come before the output.
		const at = typed.lastIndexOf(SHELL_NOTES_MESSAGE_LABEL);
		if (at >= 0) typed = typed.slice(at + SHELL_NOTES_MESSAGE_LABEL.length);
	}
	const files = typed.indexOf(`\n\n${MENTIONED_FILES_HEADER}`);
	if (files >= 0) typed = `${typed.slice(0, files)}\n\n[nexo] (The contents of the files mentioned with @ are left out here.)`;
	return typed.trim();
}

/**
 * The user's own words in `messages`, oldest first: every message they typed (steering included) and every ask_user
 * answer, each cut to VERBATIM_MESSAGE_CHARS. Messages nexo writes in the user role (continuations, answer checks) are
 * skipped. Pass messages through `withoutRestatements` first.
 */
export function userWords(messages: readonly Message[]): string[] {
	const words: string[] = [];
	for (const m of messages) {
		let text = "";
		if (m.role === "user") text = typedText(blockText(m.content));
		else if (m.role === "toolResult" && m.toolName === ASK_USER_TOOL && !m.isError) text = blockText(m.content).trim();
		if (!text || text.startsWith("[nexo]")) continue;
		words.push(cap(text, VERBATIM_MESSAGE_CHARS));
	}
	return words;
}

/** The newest of `words` that fit in VERBATIM_TOTAL_CHARS together, oldest first. */
export function keptUserWords(words: readonly string[]): string[] {
	let total = 0;
	let start = words.length;
	while (start > 0) {
		const size = words[start - 1]?.length ?? 0;
		if (total + size > VERBATIM_TOTAL_CHARS) break;
		total += size;
		start--;
	}
	return words.slice(start);
}
