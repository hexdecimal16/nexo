// Finds file paths in nexo's answers that nexo remote can open: absolute or `~/` paths inside a session's served
// folders (its outputs and project folders). No DOM use, so the tests run it under Node.

/** A served folder, written absolute (`path`) and with the home directory as `~` (`label`). */
export interface PathRoot {
	path: string;
	label: string;
}

/** A path found in text, with where it starts and ends. */
export interface PathSpan {
	start: number;
	end: number;
	path: string;
}

/** A run of characters that may be a path: `/` or `~/`, then no space, quote, bracket or backtick. */
const CANDIDATE = /(?:~\/|\/)[^\s"'<>`()[\]{}|]+/g;
/** Punctuation that ends a sentence rather than a path. */
const TRAILING = /[.,;:!?]+$/;
/** A character that, before a `/`, means the slash is inside a word, a URL or another path. */
const JOINED = /[\w/.~:-]/;

function under(path: string, dir: string): boolean {
	const base = dir.replace(/\/+$/, "");
	return base !== "" && (path === base || path.startsWith(`${base}/`));
}

/** True when `path` is one of the roots or inside one, with no `.` or `..` segment and no empty one. */
export function servable(path: string, roots: readonly PathRoot[]): boolean {
	if (/(^|\/)\.\.?(\/|$)/.test(path) || path.includes("//")) return false;
	const tilde = path.startsWith("~/");
	return roots.some((root) => under(path, tilde ? root.label : root.path));
}

/** Every servable path in `text`, in order. A path starts the text or follows a character that cannot join it to a word. */
export function pathSpans(text: string, roots: readonly PathRoot[]): PathSpan[] {
	if (roots.length === 0) return [];
	const spans: PathSpan[] = [];
	for (const m of text.matchAll(CANDIDATE)) {
		const start = m.index ?? 0;
		if (start > 0 && JOINED.test(text.charAt(start - 1))) continue;
		const path = m[0].replace(TRAILING, "");
		if (servable(path, roots)) spans.push({ start, end: start + path.length, path });
	}
	return spans;
}

/** The files page for a file or folder of the session; without a path, the list of its served folders. */
export function fileHref(sessionId: string, path?: string): string {
	const query = `id=${encodeURIComponent(sessionId)}`;
	return path ? `/files.html?${query}&path=${encodeURIComponent(path)}` : `/files.html?${query}`;
}
