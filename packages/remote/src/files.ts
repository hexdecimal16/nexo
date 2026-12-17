import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, type Stats, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionRow } from "@nexo/store";
import { NexoError, type Redactor } from "@nexo/telemetry";
import { resolveConfined, SECRET_PATH } from "@nexo/tools";
import { mediaType, pipeFileRange, SECURITY_HEADERS, serveMedia } from "@nexo/web";
import type { FileEntry, FileRootItem, FilesResponse, FileView } from "../public/lib/types.ts";
import { homeLabel } from "./render.ts";

/** Most bytes of a text file sent to the phone; a longer file is cut and the response carries `x-nexo-truncated: <size>`. */
export const TEXT_FILE_BYTES = 2 * 1024 * 1024;
/** Most entries in one folder listing. */
export const LISTING_ENTRIES = 1000;

const SAMPLE_BYTES = 8192;
const MARKDOWN = new Set([".md", ".markdown"]);
const BODY_CSP = "sandbox; default-src 'none'";

/** A folder files are served from: `real` is its realpath, null when it does not exist. */
interface Root {
	kind: FileRootItem["kind"];
	path: string;
	real: string | null;
}

/** A requested path inside a root: `path` keeps the root as nexo writes it, `real` is resolved through symlinks. */
interface Located {
	root: Root;
	path: string;
	real: string;
	rel: string;
}

export interface FileOptions {
	/** Home directory: `~/` paths start here, and labels write it as `~`. */
	home: string;
	redact: Redactor;
}

function isWithin(path: string, dir: string): boolean {
	return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

function realDir(path: string): string | null {
	try {
		return statSync(path).isDirectory() ? realpathSync(path) : null;
	} catch {
		return null;
	}
}

function forbidden(message: string, hint: string, path: string): NexoError {
	return new NexoError({ code: "FORBIDDEN", message, hint, context: { path } });
}

function notFound(label: string): NexoError {
	return new NexoError({ code: "NOT_FOUND", message: `No file or folder at ${label}`, hint: "It may have been moved or deleted on the Mac", context: { path: label } });
}

/**
 * The folders nexo remote serves a session's files from: its outputs folder, and the folder it runs in. The run folder
 * is left out when it holds the session's own folder or is the home directory (a session started in `~` or in the nexo
 * home), since serving it would expose every session and the whole home.
 */
export function sessionRoots(row: SessionRow, home: string): Root[] {
	const outputs = join(row.dirPath, "outputs");
	const roots: Root[] = [{ kind: "outputs", path: outputs, real: realDir(outputs) }];
	const cwd = resolve(row.cwd);
	const cwdReal = realDir(cwd);
	const sessionDirs = [resolve(row.dirPath), realDir(row.dirPath)].filter((dir): dir is string => dir !== null);
	const homes = [resolve(home), realDir(home)].filter((dir): dir is string => dir !== null);
	const cwds = [cwd, cwdReal].filter((dir): dir is string => dir !== null);
	const holdsSession = cwds.some((dir) => sessionDirs.some((sessionDir) => isWithin(sessionDir, dir)));
	if (!holdsSession && !cwds.some((dir) => homes.includes(dir))) roots.push({ kind: "project", path: cwd, real: cwdReal });
	return roots;
}

function rootItem(root: Root, options: FileOptions): FileRootItem {
	return { kind: root.kind, path: root.path, label: options.redact(homeLabel(root.path, options.home)), exists: root.real !== null };
}

function expand(requested: string, home: string): string {
	if (requested.includes("\0")) throw new NexoError({ code: "INVALID_REQUEST", message: "The path contains a NUL byte" });
	if (requested === "~" || requested.startsWith("~/")) return join(home, requested.slice(1));
	if (!isAbsolute(requested)) {
		throw new NexoError({ code: "INVALID_REQUEST", message: `"${requested}" is not an absolute path`, hint: "Send the full path, as nexo wrote it in its answer" });
	}
	return resolve(requested);
}

/**
 * Finds `requested` (absolute, or starting with `~/`) inside one of the roots. Symlinks are resolved, so none leads out
 * of its root. Hidden files and folders (`.env`, `.git`) and paths that look like keys or credentials are refused.
 */
function locate(roots: readonly Root[], requested: string, options: FileOptions): Located {
	const abs = expand(requested, options.home);
	const label = options.redact(homeLabel(abs, options.home));
	for (const root of roots) {
		if (root.real === null) {
			if (isWithin(abs, root.path)) throw notFound(label);
			continue;
		}
		let real: string;
		try {
			real = resolveConfined(root.real, abs);
		} catch {
			continue;
		}
		const rel = relative(root.real, real);
		if (rel.split(sep).some((part) => part.startsWith("."))) {
			throw forbidden(`${label} is a hidden file or folder`, "nexo remote does not serve hidden files such as .env or .git; open it on the Mac", label);
		}
		if (SECRET_PATH.test(rel)) throw forbidden(`${label} looks like a key, token or credentials file`, "nexo remote does not serve those; open it on the Mac", label);
		return { root, path: rel === "" ? root.path : join(root.path, rel), real, rel };
	}
	const served = roots.map((root) => options.redact(homeLabel(root.path, options.home))).join(" and ");
	throw forbidden(`${label} is outside this session's folders`, `nexo remote opens files only in ${served}`, label);
}

function sampleOf(fd: number, size: number): Buffer {
	const sample = Buffer.alloc(Math.min(size, SAMPLE_BYTES));
	readSync(fd, sample, 0, sample.length, 0);
	return sample;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * True when the first bytes read as text: no NUL byte and valid UTF-8. A sample from a longer file may end inside a
 * character, so up to three trailing bytes may be left off. PDFs and most other binaries fail the UTF-8 check.
 */
export function looksText(sample: Buffer, whole: boolean): boolean {
	if (sample.includes(0)) return false;
	const most = whole ? 0 : Math.min(3, sample.length);
	for (let cut = 0; cut <= most; cut++) {
		try {
			UTF8.decode(sample.subarray(0, sample.length - cut));
			return true;
		} catch {
			// Try again without one more trailing byte.
		}
	}
	return false;
}

/** How the files page shows a file: media by extension, then Markdown or text when the first bytes read as text. */
export function fileView(path: string, sample: Buffer, whole = true): FileView {
	const media = mediaType(path);
	if (media !== undefined) return media.slice(0, media.indexOf("/")) as FileView;
	if (!looksText(sample, whole)) return "other";
	return MARKDOWN.has(extname(path).toLowerCase()) ? "markdown" : "text";
}

function listing(found: Located, options: FileOptions): { entries: FileEntry[]; truncated: boolean } {
	let names: string[];
	try {
		names = readdirSync(found.real);
	} catch {
		throw notFound(options.redact(homeLabel(found.path, options.home)));
	}
	const entries: FileEntry[] = [];
	for (const name of names) {
		if (name.startsWith(".") || SECRET_PATH.test(join(found.rel, name))) continue;
		let stat: Stats;
		try {
			stat = statSync(join(found.real, name));
		} catch {
			continue;
		}
		if (!stat.isFile() && !stat.isDirectory()) continue;
		const dir = stat.isDirectory();
		entries.push({ name: options.redact(name), path: join(found.path, name), kind: dir ? "dir" : "file", size: dir ? 0 : stat.size, modifiedAt: stat.mtime.toISOString() });
	}
	// Folders by name, then files newest first: what a turn just wrote is at the top.
	entries.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
		if (a.kind === "file" && a.modifiedAt !== b.modifiedAt) return a.modifiedAt < b.modifiedAt ? 1 : -1;
		return a.name.localeCompare(b.name);
	});
	return { entries: entries.slice(0, LISTING_ENTRIES), truncated: entries.length > LISTING_ENTRIES };
}

/** `GET /api/sessions/:id/files?path=`: the served folders without a path, else the folder's entries or the file's details. */
export function filesResponse(row: SessionRow, requested: string | null, options: FileOptions): FilesResponse {
	const roots = sessionRoots(row, options.home);
	const items = roots.map((root) => rootItem(root, options));
	if (requested === null || requested === "") return { kind: "roots", roots: items };
	const found = locate(roots, requested, options);
	const label = options.redact(homeLabel(found.path, options.home));
	let stat: Stats;
	try {
		stat = statSync(found.real);
	} catch {
		throw notFound(label);
	}
	const base = {
		roots: items,
		root: rootItem(found.root, options),
		path: found.path,
		label,
		name: options.redact(basename(found.path)),
		parent: found.rel === "" ? null : dirname(found.path),
		modifiedAt: stat.mtime.toISOString(),
	};
	if (stat.isDirectory()) return { kind: "dir", ...base, ...listing(found, options) };
	if (!stat.isFile()) throw forbidden(`${label} is not a regular file`, "Only files and folders can be opened", label);
	const fd = openSync(found.real, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		return { kind: "file", ...base, size: stat.size, view: fileView(found.real, sampleOf(fd, stat.size), stat.size <= SAMPLE_BYTES) };
	} finally {
		closeSync(fd);
	}
}

/** A Content-Disposition that downloads under the file's own name, with an ASCII fallback for old clients. */
function attachment(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * `GET /api/sessions/:id/raw?path=&download=1`: the file's bytes. With `download=1` the original file is sent whole and
 * unredacted as an attachment, whatever its type. Otherwise media is served under its own type with byte ranges, so audio
 * and video seek. Text is redacted, cut at TEXT_FILE_BYTES and sent as `text/plain`, so agent-written HTML or SVG never
 * renders as a page. Anything else is a sandboxed download. The file is opened non-blocking and checked with fstat, so
 * a FIFO cannot block the server and the file cannot be swapped between the check and the read.
 */
export function serveSessionFile(res: ServerResponse, row: SessionRow, requested: string, options: FileOptions & { range: string | undefined; download: boolean }): void {
	const found = locate(sessionRoots(row, options.home), requested, options);
	const label = options.redact(homeLabel(found.path, options.home));
	let fd: number;
	try {
		fd = openSync(found.real, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch {
		throw notFound(label);
	}
	let size: number;
	let sample: Buffer;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw forbidden(`${label} is not a regular file`, "Only files can be downloaded", label);
		size = stat.size;
		sample = sampleOf(fd, size);
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	const media = mediaType(found.real);
	if (options.download) {
		res.writeHead(200, {
			...SECURITY_HEADERS,
			"content-type": media ?? "application/octet-stream",
			"content-security-policy": BODY_CSP,
			"content-disposition": attachment(basename(found.path)),
			"cache-control": "no-store",
			"content-length": size,
		});
		if (size === 0) {
			closeSync(fd);
			res.end();
			return;
		}
		pipeFileRange(res, fd, size);
		return;
	}
	if (media !== undefined) {
		serveMedia(res, fd, size, media, options.range);
		return;
	}
	if (!looksText(sample, size <= SAMPLE_BYTES)) {
		res.writeHead(200, {
			...SECURITY_HEADERS,
			"content-type": "application/octet-stream",
			"content-security-policy": BODY_CSP,
			"content-disposition": attachment(basename(found.path)),
			"cache-control": "no-store",
			"content-length": size,
		});
		pipeFileRange(res, fd, size);
		return;
	}
	const length = Math.min(size, TEXT_FILE_BYTES);
	const buffer = Buffer.alloc(length);
	let read = 0;
	try {
		while (read < length) {
			const n = readSync(fd, buffer, read, length - read, read);
			if (n === 0) break;
			read += n;
		}
	} finally {
		closeSync(fd);
	}
	const cut = size > length;
	const text = buffer.subarray(0, read).toString("utf8");
	const body = options.redact(cut ? text.replace(/\uFFFD+$/, "") : text);
	res.writeHead(200, {
		...SECURITY_HEADERS,
		"content-type": "text/plain; charset=utf-8",
		"content-security-policy": BODY_CSP,
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(body),
		...(cut ? { "x-nexo-truncated": String(size) } : {}),
	});
	res.end(body);
}
