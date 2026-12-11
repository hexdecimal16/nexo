// DOM helpers. Strings always become text nodes, so text from the server or the model is never parsed as HTML.

export type Child = Node | string | null | undefined | false;

/** An element with attributes and children. `class` sets the class name; `true` sets an empty attribute; `false` and undefined skip it. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean | undefined> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs)) {
		if (value === undefined || value === false) continue;
		if (name === "class") node.className = String(value);
		else node.setAttribute(name, value === true ? "" : value);
	}
	for (const child of children) if (child !== null && child !== undefined && child !== false) node.append(child);
	return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** An icon from the sprite in lib/icons.ts. */
export function icon(name: string, size = 18, className?: string): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("width", String(size));
	svg.setAttribute("height", String(size));
	svg.setAttribute("aria-hidden", "true");
	if (className) svg.setAttribute("class", className);
	const use = document.createElementNS(SVG_NS, "use");
	use.setAttribute("href", `#i-${name}`);
	svg.append(use);
	return svg;
}

/** The element with this id; throws when the page lacks it, which is a bug in the page. */
export function $<T extends HTMLElement = HTMLElement>(id: string): T {
	const node = document.getElementById(id);
	if (!node) throw new Error(`#${id} is missing from the page`);
	return node as T;
}
