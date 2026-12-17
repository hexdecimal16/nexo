import "../lib/icons.ts";
import { ApiError, api, errorText, goSignIn } from "../lib/api.ts";
import { $, el, icon } from "../lib/dom.ts";
import { ago, bytes } from "../lib/format.ts";
import { type MarkdownOptions, renderMarkdown } from "../lib/markdown.ts";
import { fileHref } from "../lib/paths.ts";
import type { ApiErrorBody, FileEntry, FileRootItem, FilesResponse } from "../lib/types.ts";

// The files page: a session's served folders, a folder's entries, or one file with a player or preview and a download.

type DirResponse = Extract<FilesResponse, { kind: "dir" }>;
type FileResponse = Extract<FilesResponse, { kind: "file" }>;

const params = new URLSearchParams(location.search);
const sessionId = params.get("id") ?? "";
if (!sessionId) location.replace("/");
const path = params.get("path") ?? "";
const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
const view = $("view");
const up = $<HTMLAnchorElement>("up");

const ROOT_NAME: Record<FileRootItem["kind"], string> = { outputs: "Outputs", project: "Project" };
const ROOT_NOTE: Record<FileRootItem["kind"], string> = { outputs: "Files nexo wrote for this session", project: "The folder this session works in" };
const MEDIA = /\.(mp3|m4a|wav|ogg|mp4|m4v|webm|mov|png|jpe?g|gif|webp)$/i;

const chatHref = `/chat.html?id=${encodeURIComponent(sessionId)}`;
$<HTMLAnchorElement>("chat").href = chatHref;
up.href = path ? fileHref(sessionId) : chatHref;

function rawUrl(file: string): string {
	return `${base}/raw?path=${encodeURIComponent(file)}`;
}

function setTitle(title: string, sub: string): void {
	$("title").textContent = title;
	$("where").textContent = sub;
	document.title = `nexo remote · ${title}`;
}

function showError(error: unknown): void {
	$("error").hidden = false;
	$("error-text").textContent = errorText(error);
	view.replaceChildren(el("a", { class: "btn block", href: fileHref(sessionId) }, icon("folder"), "This session’s files"));
}

function row(href: string, glyph: string, name: string, meta: readonly string[]): HTMLElement {
	return el("a", { class: "row list-proj file-row", href }, icon(glyph, 18, "proj-glyph"), el("span", { class: "ttl" }, name), icon("chev", 16, "chev"), el("span", { class: "meta" }, ...meta.map((part) => el("span", {}, part))));
}

function markdownOptions(roots: readonly FileRootItem[]): MarkdownOptions {
	return { files: { roots: roots.map(({ path: root, label }) => ({ path: root, label })), href: (file) => fileHref(sessionId, file) } };
}

function showRoots(roots: readonly FileRootItem[]): void {
	setTitle("Files", "");
	const panel = el("div", { class: "panel" });
	for (const root of roots) {
		const meta = [root.label, ...(root.exists ? [] : ["nothing yet"])];
		panel.append(row(fileHref(sessionId, root.path), "folder", ROOT_NAME[root.kind], meta));
	}
	const notes = roots.map((root) => `${ROOT_NAME[root.kind]}: ${ROOT_NOTE[root.kind].toLowerCase()}.`).join(" ");
	view.replaceChildren(el("p", { class: "lede" }, notes), panel);
}

function entryRow(entry: FileEntry): HTMLElement {
	const href = fileHref(sessionId, entry.path);
	if (entry.kind === "dir") return row(href, "folder", entry.name, [ago(entry.modifiedAt)]);
	return row(href, MEDIA.test(entry.name) ? "play" : "file", entry.name, [bytes(entry.size), ago(entry.modifiedAt)]);
}

function showDir(res: DirResponse): void {
	setTitle(res.parent === null ? ROOT_NAME[res.root.kind] : res.name, res.label);
	up.href = res.parent === null ? fileHref(sessionId) : fileHref(sessionId, res.parent);
	if (res.entries.length === 0) {
		view.replaceChildren(el("p", { class: "empty" }, "This folder is empty."));
		return;
	}
	const panel = el("div", { class: "panel" }, ...res.entries.map(entryRow));
	view.replaceChildren(panel, res.truncated ? el("p", { class: "formnote" }, `Showing the first ${res.entries.length} entries.`) : "");
}

/** A text file's body, and its full size when the server cut it. */
async function fetchText(url: string): Promise<{ text: string; fullSize: number | null }> {
	let res: Response;
	try {
		res = await fetch(url, { cache: "no-store", credentials: "same-origin" });
	} catch {
		throw new ApiError(0, "OFFLINE", "Cannot reach the Mac", "Check that nexo remote is running and Tailscale is on in this phone");
	}
	if (res.status === 401) {
		goSignIn();
		throw new ApiError(401, "UNAUTHORIZED", "Sign in on this phone first", null);
	}
	if (!res.ok) {
		const error = ((await res.json().catch(() => null)) as ApiErrorBody | null)?.error;
		throw new ApiError(res.status, error?.code ?? `HTTP_${res.status}`, error?.message ?? `The request failed (${res.status})`, error?.hint ?? null);
	}
	const cut = res.headers.get("x-nexo-truncated");
	return { text: await res.text(), fullSize: cut ? Number(cut) : null };
}

async function preview(res: FileResponse): Promise<Node[]> {
	const src = rawUrl(res.path);
	switch (res.view) {
		case "audio":
			return [el("audio", { controls: true, preload: "metadata", src })];
		case "video":
			return [el("video", { controls: true, playsinline: true, preload: "metadata", src })];
		case "image":
			return [el("img", { src, alt: res.name })];
		case "markdown":
		case "text": {
			const { text, fullSize } = await fetchText(src);
			const body = res.view === "markdown" ? el("div", { class: "msg assistant file-md" }, renderMarkdown(text, markdownOptions(res.roots))) : el("pre", { class: "file-text" }, text);
			if (fullSize === null) return [body];
			return [body, el("p", { class: "formnote" }, `Only the start of this ${bytes(fullSize)} file is shown. Download it for the rest.`)];
		}
		default:
			return [el("p", { class: "empty" }, "No preview for this kind of file. Download it to open it on this phone.")];
	}
}

async function showFile(res: FileResponse): Promise<void> {
	setTitle(res.name, res.label);
	up.href = fileHref(sessionId, res.parent ?? res.root.path);
	const changed = new Date(res.modifiedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
	const download = el("a", { class: "btn block", href: `${rawUrl(res.path)}&download=1`, download: res.name }, icon("download"), "Download");
	const meta = el("p", { class: "file-meta" }, `${bytes(res.size)} · changed ${changed}`);
	view.replaceChildren(el("p", { class: "empty" }, "Loading…"));
	const body = el("div", { class: "file-view" }, ...(await preview(res)));
	view.replaceChildren(body, meta, download);
}

async function load(): Promise<void> {
	try {
		const res = await api<FilesResponse>(path ? `${base}/files?path=${encodeURIComponent(path)}` : `${base}/files`);
		if (res.kind === "roots") showRoots(res.roots);
		else if (res.kind === "dir") showDir(res);
		else await showFile(res);
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) return;
		showError(error);
	}
}

void load();
