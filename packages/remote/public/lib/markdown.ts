import { el } from "./dom.ts";

// A small Markdown renderer for the model's answers, built with DOM calls only: text is never parsed as HTML.
// It covers what answers use: paragraphs, headings, fenced code, lists, quotes, tables, inline code, bold, italics
// and http(s) links.

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\*(\S(?:.*?\S)?)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BULLET = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function inline(text: string, parent: Node): void {
	let last = 0;
	for (const m of text.matchAll(INLINE)) {
		const at = m.index ?? 0;
		if (at > last) parent.appendChild(document.createTextNode(text.slice(last, at)));
		if (m[1] !== undefined) parent.appendChild(el("code", {}, m[1]));
		else if (m[2] !== undefined) {
			const strong = el("strong");
			inline(m[2], strong);
			parent.appendChild(strong);
		} else if (m[3] !== undefined) {
			const em = el("em");
			inline(m[3], em);
			parent.appendChild(em);
		} else if (m[4] !== undefined && m[5] !== undefined) {
			parent.appendChild(el("a", { href: m[5], rel: "noreferrer noopener", target: "_blank" }, m[4]));
		}
		last = at + m[0].length;
	}
	if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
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
export function renderMarkdown(source: string): DocumentFragment {
	const out = document.createDocumentFragment();
	const lines = source.replace(/\r\n?/g, "\n").split("\n");
	const at = (i: number): string => lines[i] ?? "";
	let para: string[] = [];
	const flush = (): void => {
		if (para.length === 0) return;
		const p = el("p");
		inline(para.join(" "), p);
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
			inline(heading[1] ?? "", h);
			out.append(h);
			i += 1;
			continue;
		}
		if (TABLE_ROW.test(text) && TABLE_RULE.test(at(i + 1))) {
			flush();
			const head = el("tr");
			for (const cell of cells(text)) {
				const th = el("th");
				inline(cell, th);
				head.append(th);
			}
			const body = el("tbody");
			i += 2;
			while (i < lines.length && TABLE_ROW.test(at(i))) {
				const tr = el("tr");
				for (const cell of cells(at(i))) {
					const td = el("td");
					inline(cell, td);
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
					inline(m[3] ?? "", item);
					list.append(item);
				} else if (item && current.trim() && /^\s{2,}/.test(current)) {
					// An indented line without a marker continues the item above it.
					item.append(" ");
					inline(current.trim(), item);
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
			inline(quoted.join(" "), quote);
			out.append(quote);
			continue;
		}
		para.push(text.trim());
		i += 1;
	}
	flush();
	return out;
}
