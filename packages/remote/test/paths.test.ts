import { describe, expect, it } from "vitest";
import { fileHref, pathSpans, servable } from "../public/lib/paths.ts";

const ROOTS = [
	{ path: "/Users/me/.nexo/sessions/S1/outputs", label: "~/.nexo/sessions/S1/outputs" },
	{ path: "/Users/me/Projects/yt", label: "~/Projects/yt" },
];

const found = (text: string) => pathSpans(text, ROOTS).map((span) => span.path);

describe("file paths in answers", () => {
	it("finds absolute and ~ paths inside the served folders, without sentence punctuation", () => {
		const text =
			"- Act 1 test: /Users/me/.nexo/sessions/S1/outputs/002_act1_riya_rao_test.mp3\n" +
			"Notes are in ~/Projects/yt/channels/science-decoded/script.md. Also (/Users/me/Projects/yt/README.md), and /Users/me/Projects/yt.";
		expect(found(text)).toEqual([
			"/Users/me/.nexo/sessions/S1/outputs/002_act1_riya_rao_test.mp3",
			"~/Projects/yt/channels/science-decoded/script.md",
			"/Users/me/Projects/yt/README.md",
			"/Users/me/Projects/yt",
		]);
		const span = pathSpans("see /Users/me/Projects/yt/a.md.", ROOTS)[0];
		expect(span).toEqual({ start: 4, end: 30, path: "/Users/me/Projects/yt/a.md" });
	});

	it("leaves out paths elsewhere, inside URLs or words, and ones with . or .. segments", () => {
		expect(found("/etc/hosts and /Users/me/Projects/ytx/a.md and /Users/me/.ssh/id_rsa")).toEqual([]);
		expect(found("https://example.com/Users/me/Projects/yt/a.md and x/Users/me/Projects/yt/a.md")).toEqual([]);
		expect(found("/Users/me/Projects/yt/../secrets.txt /Users/me/Projects/yt/./a /Users/me/Projects/yt//a")).toEqual([]);
		expect(pathSpans("/Users/me/Projects/yt/a.md", [])).toEqual([]);
	});

	it("checks a whole path, as in a code span, and builds the files page link", () => {
		expect(servable("/Users/me/Projects/yt/my notes.md", ROOTS)).toBe(true);
		expect(servable("~/.nexo/sessions/S1/outputs", ROOTS)).toBe(true);
		expect(servable("script.md", ROOTS)).toBe(false);
		expect(fileHref("S1", "/Users/me/a b.md")).toBe("/files.html?id=S1&path=%2FUsers%2Fme%2Fa%20b.md");
		expect(fileHref("S1")).toBe("/files.html?id=S1");
	});
});
