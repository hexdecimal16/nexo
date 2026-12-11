import "../lib/icons.ts";
import { api, errorText } from "../lib/api.ts";
import { $, el, icon } from "../lib/dom.ts";
import { ago, plural, usd } from "../lib/format.ts";
import { readTheme, setTheme, systemIsDark, type ThemeChoice } from "../lib/theme.ts";
import type { CreateSessionResponse, OpenIn, ProjectsResponse, SessionItem, SessionListResponse, StatusResponse } from "../lib/types.ts";

const REFRESH_MS = 10_000;
const sheet = $<HTMLDialogElement>("new");
const menu = $<HTMLDialogElement>("menu");
const start = $<HTMLButtonElement>("start");
const first = $<HTMLTextAreaElement>("first");
const search = $<HTMLInputElement>("q");

let sessions: SessionItem[] = [];
let cursor: string | null = null;

function setOnline(online: boolean): void {
	$("conn").className = `conn ${online ? "online" : "offline"}`;
	$("conn-text").textContent = online ? "connected" : "can’t reach the Mac";
}

function showError(error: unknown): void {
	$("error").hidden = error === null;
	if (error !== null) $("error-text").textContent = errorText(error);
}

/** Where a session the phone cannot open is open, in the words every surface uses, and what to do about it. */
const LOCKED: Record<OpenIn, { word: string; help: string }> = {
	app: { word: "open in another app", help: "Close it in that app to continue here." },
	unknown: { word: "open in an older nexo", help: "Quit it there, or update that nexo so it can share." },
	terminal: { word: "open in the Mac’s terminal", help: "It is connecting to nexo remote. Try again in a few seconds." },
	phone: { word: "open on your phone", help: "Try again in a moment." },
};

/** One session as a row: the status spine and status word, where it is open, the project, turns and cost. */
function row(s: SessionItem): HTMLElement {
	const title = s.title.trim() || "(untitled)";
	const waiting = s.live?.waiting ?? null;
	const running = s.live?.running === true;
	const meta = el("span", { class: "meta" });
	const lock = LOCKED[s.openIn ?? "unknown"];
	if (s.locked) meta.append(el("span", { class: "st lock" }, icon("lock", 13), lock.word));
	else if (waiting) meta.append(el("span", { class: "st warn" }, icon("alert", 13), waiting === "approval" ? "approval waiting" : "question waiting"));
	else if (running) meta.append(el("span", { class: "st run" }, icon("spinner", 13, "spin"), "running"));
	else if (s.status === "closed") meta.append(el("span", { class: "st done" }, "closed"));
	if (s.shared) meta.append(el("span", { class: "st where" }, icon("laptop", 13), "in the Mac’s terminal"));
	meta.append(el("span", {}, s.cwd), el("span", {}, `${plural(s.turns, "turn", "turns")} · ${usd(s.costUsd)}`));
	const kind = s.locked ? "locked" : waiting ? "needs" : running ? "running" : s.status === "closed" ? "closed" : "ok";
	const parts = [el("span", { class: "ttl" }, title), el("span", { class: "when" }, ago(s.updatedAt)), meta];
	const node = s.locked
		? el("div", { class: `row ${kind}`, "aria-disabled": "true" }, ...parts, el("span", { class: "meta" }, lock.help))
		: el("a", { class: `row ${kind}`, href: `/chat.html?id=${encodeURIComponent(s.id)}` }, ...parts);
	node.dataset.s = `${title} ${s.cwd}`.toLowerCase();
	return node;
}

/** Sessions that need you first, then running ones, then today's and older ones. */
function render(): void {
	const groups = new Map<string, SessionItem[]>([
		["Needs you", []],
		["Running", []],
		["Today", []],
		["Earlier", []],
	]);
	const today = new Date().toDateString();
	for (const s of sessions) {
		const key = s.live?.waiting ? "Needs you" : s.live?.running ? "Running" : new Date(s.updatedAt).toDateString() === today ? "Today" : "Earlier";
		groups.get(key)?.push(s);
	}
	const holder = $("groups");
	holder.replaceChildren();
	for (const [label, list] of groups) {
		if (list.length === 0) continue;
		const section = el("section", {}, el("div", { class: "group-label" }, el("span", {}, label), el("span", {}, String(list.length))), el("div", { class: "panel" }, ...list.map(row)));
		section.dataset.group = label;
		holder.append(section);
	}
	$("no-sessions").hidden = sessions.length > 0;
	$("more").hidden = cursor === null;
	filter();
}

function filter(): void {
	const q = search.value.trim().toLowerCase();
	let shown = 0;
	for (const node of document.querySelectorAll<HTMLElement>("#groups [data-s]")) {
		const hit = !q || (node.dataset.s ?? "").includes(q);
		node.hidden = !hit;
		if (hit) shown += 1;
	}
	for (const group of document.querySelectorAll<HTMLElement>("#groups [data-group]")) group.hidden = !group.querySelector("[data-s]:not([hidden])");
	$("none").hidden = !q || shown > 0;
	$("none-q").textContent = search.value.trim();
}

async function refresh(): Promise<void> {
	try {
		const limit = Math.min(100, Math.max(30, sessions.length));
		const page = await api<SessionListResponse>(`/api/sessions?limit=${limit}`);
		sessions = page.sessions;
		cursor = page.nextCursor;
		setOnline(true);
		showError(null);
		render();
	} catch (error) {
		setOnline(false);
		showError(error);
	}
}

$("more").addEventListener("click", () => {
	const more = $<HTMLButtonElement>("more");
	if (!cursor || more.disabled) return;
	more.disabled = true;
	more.textContent = "Loading…";
	void (async () => {
		try {
			const page = await api<SessionListResponse>(`/api/sessions?before=${encodeURIComponent(cursor ?? "")}`);
			const seen = new Set(sessions.map((s) => s.id));
			sessions = [...sessions, ...page.sessions.filter((s) => !seen.has(s.id))];
			cursor = page.nextCursor;
			render();
		} catch (error) {
			showError(error);
		} finally {
			more.disabled = false;
			more.textContent = "Show older sessions";
		}
	})();
});

$("search-btn").addEventListener("click", () => {
	const wrap = $("search-wrap");
	wrap.hidden = !wrap.hidden;
	$("search-btn").setAttribute("aria-expanded", String(!wrap.hidden));
	if (wrap.hidden) {
		search.value = "";
		filter();
	} else search.focus();
});
search.addEventListener("input", filter);

// New session: a project from the list (never a typed path) and a first message, then the chat page.
function readyToStart(): void {
	start.disabled = !(sheet.querySelector("input[name=proj]:checked") && first.value.trim());
}

async function openNew(): Promise<void> {
	$("new-error").hidden = true;
	start.textContent = "Start session";
	const list = $("projects");
	list.replaceChildren(el("div", { class: "proj-empty" }, "Loading projects…"));
	readyToStart();
	sheet.showModal();
	try {
		const { projects } = await api<ProjectsResponse>("/api/projects");
		if (projects.length === 0) {
			list.replaceChildren(el("div", { class: "proj-empty" }, "No projects yet. Run nexo in a folder on the Mac once, and it shows up here."));
		} else {
			list.replaceChildren(
				...projects.map((p) =>
					el("label", { class: "proj" }, el("input", { type: "radio", name: "proj", value: p.cwd }), el("span", { class: "p" }, p.label), el("span", { class: "c" }, plural(p.sessions, "session", "sessions"))),
				),
			);
		}
	} catch (error) {
		list.replaceChildren(el("div", { class: "proj-empty" }, errorText(error)));
	}
	readyToStart();
}

sheet.addEventListener("input", readyToStart);
sheet.addEventListener("change", readyToStart);
$("new-btn").addEventListener("click", () => void openNew());
$("new-cancel").addEventListener("click", () => sheet.close());
$("new-form").addEventListener("submit", (event) => {
	event.preventDefault();
	const checked = sheet.querySelector<HTMLInputElement>("input[name=proj]:checked");
	const text = first.value.trim();
	if (!checked || !text || start.disabled) return;
	start.disabled = true;
	start.textContent = "Starting…";
	void (async () => {
		try {
			const created = await api<CreateSessionResponse>("/api/sessions", { method: "POST", body: { cwd: checked.value, text } });
			location.href = `/chat.html?id=${encodeURIComponent(created.id)}`;
		} catch (error) {
			$("new-error-text").textContent = errorText(error);
			$("new-error").hidden = false;
			start.textContent = "Start session";
			readyToStart();
		}
	})();
});

// Settings: the theme applies the moment it is picked, and the note says what System means right now.
const NOTES: Record<ThemeChoice, () => string> = {
	system: () => `Follows the phone’s setting, which is ${systemIsDark() ? "dark" : "light"} now.`,
	light: () => "Always light, whatever the phone is set to.",
	dark: () => "Always dark, whatever the phone is set to.",
};

function syncTheme(): void {
	const choice = readTheme();
	for (const radio of menu.querySelectorAll<HTMLInputElement>("input[name=theme]")) radio.checked = radio.value === choice;
	$("theme-note").textContent = NOTES[choice]();
}

menu.addEventListener("change", (event) => {
	const target = event.target as HTMLInputElement;
	if (target.name !== "theme") return;
	setTheme(target.value as ThemeChoice);
	syncTheme();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncTheme);
$("menu-btn").addEventListener("click", () => {
	syncTheme();
	menu.showModal();
});
$("menu-done").addEventListener("click", () => menu.close());
$("signout").addEventListener("click", () => {
	const button = $<HTMLButtonElement>("signout");
	button.disabled = true;
	void api("/api/logout", { method: "POST" })
		.then(() => {
			location.href = "/signin.html";
		})
		.catch((error: unknown) => {
			button.disabled = false;
			menu.close();
			showError(error);
		});
});

void api<StatusResponse>("/api/status")
	.then((status) => {
		$("host").textContent = status.host;
	})
	.catch(() => {});
void refresh();
window.setInterval(() => {
	if (document.visibilityState === "visible" && !sheet.open && !menu.open) void refresh();
}, REFRESH_MS);
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") void refresh();
});
