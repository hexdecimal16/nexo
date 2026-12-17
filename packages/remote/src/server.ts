import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { sessionOpenIn } from "@nexo/core";
import { type Db, getSessionRow, listSessionProjects, listSessionRows, type SessionRow } from "@nexo/store";
import { NexoError, type Redactor } from "@nexo/telemetry";
import { createStaticServer, SECURITY_HEADERS, sendError, sendJson } from "@nexo/web";
import type { LoginResponse, OpenIn, ProjectsResponse, SessionItem, SessionListResponse, StatusResponse } from "../public/lib/types.ts";
import { clearedCookie, cookieToken, type RemoteAuth, sessionCookie } from "./auth.ts";
import { filesResponse, serveSessionFile } from "./files.ts";
import type { RemoteHub } from "./hub.ts";
import { homeLabel } from "./render.ts";

/** Port `nexo remote` listens on when neither `--port` nor `remote.port` is set (`nexo ui` uses 4317). */
export const DEFAULT_REMOTE_PORT = 4319;
/** Header every request that changes something must carry. A page on another site cannot add it to a request without CORS. */
export const REMOTE_HEADER = "x-nexo-remote";
/** How often an idle event stream gets a comment line, so the phone and proxies keep it open. */
export const HEARTBEAT_MS = 15_000;
/** Largest JSON request body: a 32,000-character message with room for escaping. */
export const MAX_BODY_BYTES = 256 * 1024;
/** The phone pages shipped with the package. */
export const DEFAULT_REMOTE_PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));

const SESSIONS_PAGE = 30;
/** `/api/sessions/<id>`, optionally followed by an action and, for `queue`, an item id. */
const SESSION_ROUTE = new RegExp("^/api/sessions/([0-9A-Za-z]{1,64})(?:/([a-z]+)(?:/([0-9A-Za-z_-]{1,64}))?)?$");

export interface RemoteServerOptions {
	hub: RemoteHub;
	auth: RemoteAuth;
	db: Db;
	/** Applied to every string the server itself sends (titles, directories); the hub redacts its own output. */
	redact: Redactor;
	/** 0 picks a free port. Default DEFAULT_REMOTE_PORT. */
	port?: number;
	/** Host names the phone may use besides 127.0.0.1 and localhost, such as the Tailscale name with and without `:443`. */
	extraHosts?: readonly string[];
	/** The Mac's name, shown on the sign-in page. */
	hostName: string;
	publicDir?: string;
	/** Home directory written as `~` in directory labels. */
	home?: string;
	/** One line per thing worth showing in the Mac's terminal. */
	log?: (line: string) => void;
	heartbeatMs?: number;
	/** Where the session in a directory is open, and by which pid; null when nothing has it open. Tests pass a fake. */
	openIn?: (sessionDir: string) => { pid: number; openIn: OpenIn } | null;
}

export interface RemoteServer {
	/** `http://127.0.0.1:<port>/` */
	readonly url: string;
	readonly port: number;
	/** Ends every event stream and stops the server. The hub is closed separately. */
	close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function forbidden(message: string, hint: string): NexoError {
	return new NexoError({ code: "FORBIDDEN", message, hint });
}

function invalid(message: string, hint?: string): NexoError {
	return new NexoError({ code: "INVALID_REQUEST", message, ...(hint ? { hint } : {}) });
}

function notFound(path: string): NexoError {
	return new NexoError({ code: "NOT_FOUND", message: `No API route ${path}`, context: { path } });
}

function only(method: string, allowed: string, path: string): void {
	if (method !== allowed) throw new NexoError({ code: "METHOD_NOT_ALLOWED", message: `${method} is not supported on ${path}`, context: { method, path, allowed } });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const type = req.headers["content-type"] ?? "";
	if (!type.startsWith("application/json")) throw invalid("Content-Type must be application/json");
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) throw invalid(`Request body is larger than ${MAX_BODY_BYTES} bytes`);
		chunks.push(chunk as Buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw invalid("Request body is not valid JSON");
	}
}

/** A short name for the phone in the Mac's log lines: device and browser from the User-Agent. */
export function describeAgent(userAgent: string): string {
	const has = (text: string): boolean => userAgent.includes(text);
	const device = has("iPhone") ? "iPhone" : has("iPad") ? "iPad" : has("Android") ? "Android" : has("Macintosh") ? "Mac" : has("Windows") ? "Windows" : has("curl/") ? "curl" : "unknown device";
	const browser = has("Edg/") ? "Edge" : has("CriOS") || has("Chrome/") ? "Chrome" : has("FxiOS") || has("Firefox/") ? "Firefox" : has("Safari/") ? "Safari" : "";
	return browser ? `${device}, ${browser}` : device;
}

function intParam(url: URL, name: string, min: number, max: number, fallback: number): number {
	const raw = url.searchParams.get(name);
	if (raw === null) return fallback;
	const value = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${name} must be an integer from ${min} to ${max}`);
	return value;
}

function cursorOf(row: SessionRow): string {
	return Buffer.from(JSON.stringify([row.updatedAt, row.id])).toString("base64url");
}

function parseCursor(value: string | null): { updatedAt: string; id: string } | undefined {
	if (value === null) return undefined;
	try {
		const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
		if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") return { updatedAt: parsed[0], id: parsed[1] };
	} catch {
		// Falls through to the error below.
	}
	throw invalid("before is not a cursor from an earlier page");
}

/** One server-sent event: the hub's event id, then the event as one line of JSON. */
function frame(id: string, event: unknown): string {
	return `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** 401 with the usual error envelope; the pages send the phone to the sign-in page when they see it. */
function sendUnauthorized(res: ServerResponse): void {
	sendJson(res, 401, {
		error: { code: "UNAUTHORIZED", message: "Sign in on this phone first", retryable: false, hint: "Open the sign-in page and type the nexo remote password", context: {} },
	});
}

/**
 * Starts the phone server on 127.0.0.1 only; Tailscale Serve forwards the phone's HTTPS requests to it.
 * - Every request's Host must be 127.0.0.1, localhost or one of `extraHosts`, which blocks DNS rebinding.
 * - Every `/api/*` route except status and login needs a signed-in phone's cookie, GETs included.
 * - Session files are served only from the session's outputs and project folders (see files.ts).
 * - Every request that changes something needs the `x-nexo-remote: 1` header and, when one is sent, an allowed Origin.
 * The pages and their scripts hold no data, so they are served without sign-in.
 */
export async function startRemoteServer(options: RemoteServerOptions): Promise<RemoteServer> {
	const { hub, auth, db, redact } = options;
	const home = options.home ?? homedir();
	const log = options.log ?? (() => {});
	const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
	const openInOf = options.openIn ?? sessionOpenIn;
	const statics = createStaticServer(options.publicDir ?? DEFAULT_REMOTE_PUBLIC_DIR, "");
	const streams = new Set<() => void>();
	let allowedHosts = new Set<string>();

	const checkWrite = (req: IncomingMessage): void => {
		if (req.headers[REMOTE_HEADER] !== "1") {
			throw forbidden(`Missing ${REMOTE_HEADER} header`, `Requests that change something send ${REMOTE_HEADER}: 1; the nexo remote pages do this`);
		}
		const origin = req.headers.origin;
		if (origin === undefined) return;
		let host = "";
		try {
			host = new URL(origin).host.toLowerCase();
		} catch {
			// An origin that is not a URL (such as "null") is refused below.
		}
		if (!allowedHosts.has(host)) throw forbidden(`Origin "${origin}" is not allowed`, "Open the address nexo remote printed");
	};

	// Open here: by nexo remote for the phone, or by a terminal chat that shares it. Open elsewhere without sharing: locked.
	const item = (row: SessionRow): SessionItem => {
		const here = hub.isOpen(row.id);
		const shared = hub.isShared(row.id);
		const found = here ? null : openInOf(row.dirPath);
		const elsewhere = found !== null && found.pid !== process.pid ? found.openIn : null;
		return {
			id: row.id,
			title: redact(hub.title(row.id) || row.title),
			cwd: redact(homeLabel(row.cwd, home)),
			status: row.status,
			turns: row.turns,
			costUsd: row.costUsd,
			updatedAt: row.updatedAt,
			live: hub.live(row.id),
			openIn: here ? (shared ? "terminal" : "phone") : elsewhere,
			shared,
			locked: elsewhere !== null,
		};
	};

	// The first page also lists every session nexo remote has open, so a running or waiting one is never paged away.
	const sessionList = (url: URL): SessionListResponse => {
		const limit = intParam(url, "limit", 1, 100, SESSIONS_PAGE);
		const before = parseCursor(url.searchParams.get("before"));
		const rows = listSessionRows(db, { limit: limit + 1, withTurns: true, ...(before ? { before } : {}) });
		const page = rows.slice(0, limit);
		const seen = new Set(page.map((row) => row.id));
		const extra: SessionRow[] = [];
		if (!before) {
			for (const id of hub.openIds()) {
				if (seen.has(id)) continue;
				const row = getSessionRow(db, id);
				if (row) extra.push(row);
			}
		}
		const last = page[page.length - 1];
		return { sessions: [...extra, ...page].map(item), nextCursor: rows.length > limit && last ? cursorOf(last) : null };
	};

	const projects = (): ProjectsResponse => ({
		projects: listSessionProjects(db, { limit: 50 })
			.filter((project) => existsSync(project.cwd))
			.map((project) => ({ cwd: project.cwd, label: redact(homeLabel(project.cwd, home)), sessions: project.sessions })),
	});

	const login = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const body = await readJsonBody(req);
		if (!isRecord(body) || typeof body.password !== "string") throw invalid('Send the password as {"password": "…"}');
		const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
		const result = await auth.login(body.password, userAgent);
		if (result.ok) {
			res.setHeader("set-cookie", sessionCookie(result.token));
			log(`phone signed in (${describeAgent(userAgent)})`);
			sendJson(res, 200, { ok: true } satisfies LoginResponse);
			return;
		}
		if (result.reason === "locked") {
			res.setHeader("retry-after", String(result.retryAfterSeconds));
			log(`sign-in is locked for ${result.retryAfterSeconds} s after too many wrong passwords`);
			sendJson(res, 429, result satisfies LoginResponse);
			return;
		}
		log(`wrong password from ${describeAgent(userAgent)} (${result.triesLeft} ${result.triesLeft === 1 ? "try" : "tries"} left)`);
		sendJson(res, 401, result satisfies LoginResponse);
	};

	// New sessions start only in a directory that already has nexo sessions: the phone picks from a list, never a typed path.
	const createFromPhone = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const body = await readJsonBody(req);
		if (!isRecord(body) || typeof body.cwd !== "string") throw invalid("Pick a project for the new session");
		const cwd = body.cwd;
		if (!listSessionProjects(db, { limit: 1000 }).some((project) => project.cwd === cwd)) {
			throw forbidden("New sessions start only in folders nexo was used in before", "Pick a project from the list; to add a folder, run nexo there on the Mac once");
		}
		if (!existsSync(cwd)) {
			throw new NexoError({ code: "NOT_FOUND", message: `The folder ${redact(homeLabel(cwd, home))} no longer exists on the Mac`, hint: "Pick another project" });
		}
		sendJson(res, 201, hub.create(cwd, body.text));
	};

	const stream = (req: IncomingMessage, res: ServerResponse, id: string, url: URL): void => {
		const header = req.headers["last-event-id"];
		const raw = typeof header === "string" && header ? header : url.searchParams.get("after");
		const after = raw && raw.length <= 100 ? raw : null;
		let ready = false;
		const early: string[] = [];
		const write = (text: string): void => {
			if (!res.writableEnded && !res.destroyed) res.write(text);
		};
		let end = (): void => {
			if (!res.writableEnded) res.end();
		};
		// Subscribing opens the session, so a lock conflict is still sent as a normal error before any header.
		const sub = hub.subscribe(
			id,
			after,
			(eventId, event) => {
				const chunk = frame(eventId, event);
				if (ready) write(chunk);
				else early.push(chunk);
			},
			// The session moved to a terminal, or the chat sharing it closed it: the page reloads it from where it is now.
			(reason) => {
				write(`data: ${JSON.stringify({ type: "reset", reason })}\n\n`);
				end();
			},
		);
		res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
		write("retry: 3000\n\n");
		if (sub.reset) {
			res.end(`data: ${JSON.stringify({ type: "reset" })}\n\n`);
			return;
		}
		const unsubscribe = sub.unsubscribe;
		write(`data: ${JSON.stringify({ type: "hello", replayed: sub.replay.length })}\n\n`);
		for (const entry of sub.replay) write(frame(entry.id, entry.event));
		ready = true;
		for (const chunk of early.splice(0)) write(chunk);
		const beat = setInterval(() => write(": ping\n\n"), heartbeatMs);
		let ended = false;
		end = (): void => {
			if (ended) return;
			ended = true;
			clearInterval(beat);
			unsubscribe();
			streams.delete(end);
			if (!res.writableEnded) res.end();
		};
		streams.add(end);
		req.on("close", end);
		res.on("close", end);
	};

	// Files are read from the index row, so they open without opening the session, even while another program has it.
	const sessionRow = (id: string): SessionRow => {
		const row = getSessionRow(db, id);
		if (!row) throw new NexoError({ code: "NOT_FOUND", message: `Session ${id} does not exist`, context: { id } });
		return row;
	};

	const sessionRoute = async (req: IncomingMessage, res: ServerResponse, method: string, path: string, url: URL): Promise<void> => {
		const match = SESSION_ROUTE.exec(path);
		if (!match) throw notFound(path);
		const id = match[1] ?? "";
		const action = match[2] ?? "";
		const itemId = match[3];
		if (itemId !== undefined && action !== "queue") throw notFound(path);
		switch (action) {
			case "":
				only(method, "GET", path);
				await hub.settled(id);
				sendJson(res, 200, hub.snapshot(id));
				return;
			case "turns": {
				only(method, "GET", path);
				if (!url.searchParams.has("before")) throw invalid("before is required: the first turn shown so far");
				sendJson(res, 200, hub.turns(id, intParam(url, "before", 0, 1_000_000, 0)));
				return;
			}
			case "events":
				only(method, "GET", path);
				await hub.settled(id);
				stream(req, res, id, url);
				return;
			case "messages": {
				only(method, "POST", path);
				const body = await readJsonBody(req);
				sendJson(res, 200, await hub.send(id, isRecord(body) ? body.text : undefined));
				return;
			}
			case "stop":
				only(method, "POST", path);
				req.resume();
				sendJson(res, 200, await hub.stop(id));
				return;
			case "answer": {
				only(method, "POST", path);
				const body = await readJsonBody(req);
				await hub.answer(id, body);
				sendJson(res, 200, { ok: true });
				return;
			}
			case "files":
				only(method, "GET", path);
				sendJson(res, 200, filesResponse(sessionRow(id), url.searchParams.get("path"), { home, redact }));
				return;
			case "raw": {
				only(method, "GET", path);
				const file = url.searchParams.get("path");
				if (!file) throw invalid("path is required: the file to send");
				const range = req.headers.range;
				serveSessionFile(res, sessionRow(id), file, { home, redact, range: typeof range === "string" ? range : undefined, download: url.searchParams.get("download") === "1" });
				return;
			}
			case "queue":
				if (itemId === undefined) throw notFound(path);
				only(method, "DELETE", path);
				sendJson(res, 200, { queue: await hub.removeQueued(id, itemId) });
				return;
			default:
				throw notFound(path);
		}
	};

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const method = req.method ?? "GET";
		if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) {
			throw forbidden(`Host "${req.headers.host ?? ""}" is not allowed`, "Open the address nexo remote printed");
		}
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const path = url.pathname;
		if (!path.startsWith("/api/")) {
			only(method, "GET", path);
			statics.serve(res, path);
			return;
		}
		if (method !== "GET") checkWrite(req);
		const token = cookieToken(req.headers.cookie);
		if (path === "/api/status") {
			only(method, "GET", path);
			const body: StatusResponse = { host: options.hostName, signedIn: auth.authenticate(token) !== null, lockedSeconds: auth.lockedForSeconds() };
			sendJson(res, 200, body);
			return;
		}
		if (path === "/api/login") {
			only(method, "POST", path);
			await login(req, res);
			return;
		}
		const device = auth.authenticate(token);
		if (!device) {
			req.resume();
			sendUnauthorized(res);
			return;
		}
		if (path === "/api/logout") {
			only(method, "POST", path);
			req.resume();
			auth.logout(token);
			res.setHeader("set-cookie", clearedCookie());
			log(`phone signed out (${describeAgent(device.userAgent)})`);
			sendJson(res, 200, { ok: true });
			return;
		}
		if (path === "/api/sessions") {
			if (method === "GET") {
				sendJson(res, 200, sessionList(url));
				return;
			}
			only(method, "POST", path);
			await createFromPhone(req, res);
			return;
		}
		if (path === "/api/projects") {
			only(method, "GET", path);
			sendJson(res, 200, projects());
			return;
		}
		await sessionRoute(req, res, method, path, url);
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			req.resume();
			sendError(res, error);
		});
	});
	const port = options.port ?? DEFAULT_REMOTE_PORT;
	await new Promise<void>((resolve, reject) => {
		const onError = (cause: Error): void => {
			reject(
				new NexoError({ code: "CONFIG_INVALID", message: `Cannot listen on 127.0.0.1:${port}: ${cause.message}`, hint: "Pass --port <n> or set remote.port in the nexo config", context: { port } }),
			);
		};
		server.once("error", onError);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", onError);
			resolve();
		});
	});
	const address = server.address();
	const actual = typeof address === "object" && address !== null ? address.port : port;
	allowedHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`, ...(options.extraHosts ?? []).map((host) => host.toLowerCase())]);
	return {
		url: `http://127.0.0.1:${actual}/`,
		port: actual,
		close: async () => {
			for (const end of [...streams]) end();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}
