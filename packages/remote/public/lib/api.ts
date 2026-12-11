import type { ApiErrorBody } from "./types.ts";

/** A failed API call: the server's error code, message and hint, or OFFLINE when the Mac could not be reached. */
export class ApiError extends Error {
	readonly status: number;
	readonly code: string;
	readonly hint: string | null;
	constructor(status: number, code: string, message: string, hint: string | null) {
		super(message);
		this.status = status;
		this.code = code;
		this.hint = hint;
	}
}

/** Goes to the sign-in page, which comes back here after signing in. */
export function goSignIn(): void {
	location.href = `/signin.html?next=${encodeURIComponent(location.pathname + location.search)}`;
}

/**
 * Calls the nexo remote API. Requests that change something carry the x-nexo-remote header the server requires. A 401
 * means this phone is signed out, so the page moves to sign-in.
 */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
	const method = init.method ?? "GET";
	const headers: Record<string, string> = { accept: "application/json" };
	if (method !== "GET") headers["x-nexo-remote"] = "1";
	if (init.body !== undefined) headers["content-type"] = "application/json";
	let res: Response;
	try {
		res = await fetch(path, { method, headers, cache: "no-store", credentials: "same-origin", ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
	} catch {
		throw new ApiError(0, "OFFLINE", "Cannot reach the Mac", "Check that nexo remote is running and Tailscale is on in this phone");
	}
	if (res.status === 401) {
		goSignIn();
		throw new ApiError(401, "UNAUTHORIZED", "Sign in on this phone first", null);
	}
	const data: unknown = await res.json().catch(() => null);
	if (!res.ok) {
		const error = (data as ApiErrorBody | null)?.error;
		throw new ApiError(res.status, error?.code ?? `HTTP_${res.status}`, error?.message ?? `The request failed (${res.status})`, error?.hint ?? null);
	}
	return data as T;
}

/** One line for an error shown on the page: the message, then the hint when there is one. */
export function errorText(error: unknown): string {
	if (error instanceof ApiError) return error.hint ? `${error.message}. ${error.hint}.` : `${error.message}.`;
	return error instanceof Error ? error.message : String(error);
}
