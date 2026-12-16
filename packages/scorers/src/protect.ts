import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Most files hashed for one snapshot; files past it are not watched. */
export const MAX_PROTECTED_FILES = 5000;

/**
 * A fingerprint of every file under each protected path (a file or a directory), keyed by path relative to `root`: a
 * sha256 for a file, the target for a symlink, "missing" for a protected path that does not exist yet, "unreadable"
 * for one that cannot be read.
 */
export function snapshotProtected(root: string, paths: readonly string[]): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (file: string): void => {
		if (out.size >= MAX_PROTECTED_FILES) return;
		const key = relative(root, file) || file;
		try {
			const stat = lstatSync(file);
			if (stat.isSymbolicLink()) out.set(key, `link:${readlinkSync(file)}`);
			else if (stat.isDirectory()) for (const name of readdirSync(file).sort()) walk(join(file, name));
			else if (stat.isFile()) out.set(key, createHash("sha256").update(readFileSync(file)).digest("hex"));
		} catch {
			out.set(key, "unreadable");
		}
	};
	for (const path of paths) {
		const abs = resolve(root, path);
		if (existsSync(abs)) walk(abs);
		else out.set(relative(root, abs) || abs, "missing");
	}
	return out;
}

/** The protected files that differ from `before`: changed, added or removed, sorted. */
export function changedProtected(root: string, paths: readonly string[], before: ReadonlyMap<string, string>): string[] {
	const after = snapshotProtected(root, paths);
	const changed = new Set<string>();
	for (const [key, value] of before) if (after.get(key) !== value) changed.add(key);
	for (const key of after.keys()) if (!before.has(key)) changed.add(key);
	return [...changed].sort();
}
