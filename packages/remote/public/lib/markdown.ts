import { el } from "./dom.ts";
import { type PathRoot, pathSpans, servable } from "./paths.ts";

// A small Markdown renderer for the model's answers, built with DOM calls only: text is never parsed as HTML.
// It covers what answers use: paragraphs, headings, fenced code, lists, quotes, tables, inline code, bold, italics
// and links. With `files` set, paths to the session's files become links to the files page.

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\*(\S(?:.*?\S)?)\*|\[([^\]]+)\]\(((?:https?:\/\/|\/|~\/)[^\s)]+)\)/g;
const BULLET = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export interface MarkdownOptions {
	/** The session's served folders and the page a path in them opens; absent, paths stay text. */
	files?: { roots: readonly PathRoot[]; href: (path: string) => string };
}

/** Plain text, with every path to a session file as a link. */
function plain(text: string, parent: Node, options: MarkdownOptions): void {
	const files = options.files;
	let last = 0;
	if (files) {
		for (const span of pathSpans(text, files.roots)) {
			if (span.start > last) parent.appendChild(document.createTextNode(text.slice(last, span.start)));
			parent.appendChild(el("a", { class: "file-link", href: files.href(span.path) }, span.path));
			last = span.end;
		}
	}
	if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function inline(text: string, parent: Node, options: MarkdownOptions): void {
	const files = options.files;
	let last = 0;
	for (const m of text.matchAll(INLINE)) {
		const at = m.index ?? 0;
		if (at > last) plain(text.slice(last, at), parent, options);
		if (m[1] !== undefined) {
			const code = el("code", {}, m[1]);
			// A code span that is a whole path, such as `~/Projects/x/report.md`, may hold spaces.
			const path = m[1].trim();
			parent.appendChild(files && servable(path, files.roots) ? el("a", { class: "file-link", href: files.href(path) }, code) : code);
		} else if (m[2] !== undefined) {
			const strong = el("strong");
			inline(m[2], strong, options);
			parent.appendChild(strong);
		} else if (m[3] !== undefined) {
			const em = el("em");
			inline(m[3], em, options);
			parent.appendChild(em);
		} else if (m[4] !== undefined && m[5] !== undefined) {
			const target = m[5];
			if (/^https?:/.test(target)) parent.appendChild(el("a", { href: target, rel: "noreferrer noopener", target: "_blank" }, m[4]));
			else if (files && servable(target, files.roots)) parent.appendChild(el("a", { class: "file-link", href: files.href(target) }, m[4]));
			else parent.appendChild(document.createTextNode(m[4]));
		}
		last = at + m[0].length;
	}
	if (last < text.length) plain(text.slice(last), parent, options);
}

function cells(row: string): string[] {
	return row
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

/** The Markdown text as DOM nodes. */
export function renderMarkdown(source: string, options: MarkdownOptions = {}): DocumentFragment {
	const out = document.createDocumentFragment();
	const lines = source.replace(/\r\n?/g, "\n").split("\n");
	const at = (i: number): string => lines[i] ?? "";
	let para: string[] = [];
	const flush = (): void => {
		if (para.length === 0) return;
		const p = el("p");
		inline(para.join(" "), p, options);
		out.append(p);
		para = [];
	};
	let i = 0;
	while (i < lines.length) {
		const text = at(i);
		const fence = /^\s*(```|~~~)/.exec(text);
		if (fence) {
			flush();
			const close = fence[1] ?? "```";
			const body: string[] = [];
			i += 1;
			while (i < lines.length && !at(i).trim().startsWith(close)) {
				body.push(at(i));
				i += 1;
			}
			i += 1;
			out.append(el("pre", {}, el("code", {}, body.join("\n"))));
			continue;
		}
		if (!text.trim()) {
			flush();
			i += 1;
			continue;
		}
		const heading = /^#{1,6}\s+(.*)$/.exec(text);
		if (heading) {
			flush();
			const h = el("p", { class: "md-h" });
			inline(heading[1] ?? "", h, options);
			out.append(h);
			i += 1;
			continue;
		}
		if (TABLE_ROW.test(text) && TABLE_RULE.test(at(i + 1))) {
			flush();
			const head = el("tr");
			for (const cell of cells(text)) {
				const th = el("th");
				inline(cell, th, options);
				head.append(th);
			}
			const body = el("tbody");
			i += 2;
			while (i < lines.length && TABLE_ROW.test(at(i))) {
				const tr = el("tr");
				for (const cell of cells(at(i))) {
					const td = el("td");
					inline(cell, td, options);
					tr.append(td);
				}
				body.append(tr);
				i += 1;
			}
			out.append(el("div", { class: "md-table" }, el("table", {}, el("thead", {}, head), body)));
			continue;
		}
		const bullet = BULLET.exec(text);
		if (bullet) {
			flush();
			const list = el(/\d/.test(bullet[2] ?? "") ? "ol" : "ul");
			let item: HTMLLIElement | null = null;
			while (i < lines.length) {
				const current = at(i);
				const m = BULLET.exec(current);
				if (m) {
					const depth = Math.min(3, Math.floor((m[1] ?? "").replace(/\t/g, "  ").length / 2));
					item = el("li", depth > 0 ? { class: `lv${depth}` } : {});
					inline(m[3] ?? "", item, options);
					list.append(item);
				} else if (item && current.trim() && /^\s{2,}/.test(current)) {
					// An indented line without a marker continues the item above it.
					item.append(" ");
					inline(current.trim(), item, options);
				} else break;
				i += 1;
			}
			out.append(list);
			continue;
		}
		if (/^\s*>/.test(text)) {
			flush();
			const quoted: string[] = [];
			while (i < lines.length && /^\s*>/.test(at(i))) {
				quoted.push(at(i).replace(/^\s*>\s?/, ""));
				i += 1;
			}
			const quote = el("blockquote");
			inline(quoted.join(" "), quote, options);
			out.append(quote);
			continue;
		}
		para.push(text.trim());
		i += 1;
	}
	flush();
	return out;
}
