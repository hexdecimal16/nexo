import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, type Stats, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { NexoError } from "@nexo/telemetry";

/** Shortest and longest password `nexo remote` accepts, in characters. */
export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_CHARS = 256;
/** Phones that can stay signed in at once; one more signs out the phone unused for longest. */
export const MAX_DEVICES = 20;
/** Consecutive wrong passwords before sign-in locks, and for how long it stays locked. */
export const MAX_WRONG_PASSWORDS = 5;
export const LOCKOUT_MS = 60_000;
export const COOKIE_NAME = "nexo_remote";
export const COOKIE_MAX_AGE_SECONDS = 31_536_000;

const USER_AGENT_CHARS = 120;
const OWNER_ONLY = 0o600;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keyBytes: 32, saltBytes: 16 } as const;
/** scrypt with N 2^15 and r 8 needs a little over Node's 32 MiB default. */
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
/** A device's `lastSeenAt` is written to disk at most this often, so requests do not rewrite the file. */
const LAST_SEEN_WRITE_MS = 60 * 60 * 1000;
const RESET_HINT = "Delete the file and run `nexo remote --password` to choose a new password";

/** A password as stored: the scrypt parameters, salt and derived key (base64). The password itself is never kept. */
export interface PasswordHash {
	algorithm: "scrypt";
	N: number;
	r: number;
	p: number;
	salt: string;
	hash: string;
}

/** A signed-in phone. Only the SHA-256 of its cookie token is stored. */
export interface RemoteDevice {
	id: string;
	tokenHash: string;
	createdAt: string;
	lastSeenAt: string;
	/** At most 120 characters. */
	userAgent: string;
}

/** Contents of `remote.json`. */
export interface RemoteAuthData {
	version: 1;
	password: PasswordHash | null;
	devices: RemoteDevice[];
}

export type LoginResult =
	| { ok: true; token: string; device: RemoteDevice }
	| { ok: false; reason: "wrong_password"; triesLeft: number }
	| { ok: false; reason: "locked"; retryAfterSeconds: number };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidFile(file: string, message: string, hint: string): NexoError {
	return new NexoError({ code: "CONFIG_INVALID", message: `${message}: ${file}`, hint, context: { file } });
}

function lstatOrNull(file: string): Stats | null {
	try {
		return lstatSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** A symlinked file is refused: the atomic rename would replace the link and leave the old hash in its target. */
function refuseSymlink(file: string, stat: Stats | null): void {
	if (stat?.isSymbolicLink()) {
		throw invalidFile(file, "Remote sign-in file is a symbolic link", `Replace the symbolic link with a regular file (mode 600) at ${file}, or delete it`);
	}
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function derive(password: string, salt: Buffer, params: { N: number; r: number; p: number }, keyBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password.normalize("NFKC"), salt, keyBytes, { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM }, (error, key) => (error ? reject(error) : resolve(key)));
	});
}

/** Throws INVALID_REQUEST unless the password has 12 to 256 characters. */
export function checkPassword(password: string): void {
	if (password.length < PASSWORD_MIN_CHARS || password.length > PASSWORD_MAX_CHARS) {
		throw new NexoError({
			code: "INVALID_REQUEST",
			message: `The password must have ${PASSWORD_MIN_CHARS} to ${PASSWORD_MAX_CHARS} characters`,
			hint: "Choose a longer password; a few unrelated words work well",
		});
	}
}

/** Hashes a password with scrypt (N 2^15, r 8, p 1, 32-byte key) under a random 16-byte salt. */
export async function hashPassword(password: string, salt: Buffer = randomBytes(SCRYPT.saltBytes)): Promise<PasswordHash> {
	const key = await derive(password, salt, SCRYPT, SCRYPT.keyBytes);
	return { algorithm: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64"), hash: key.toString("base64") };
}

/** True when `password` derives the stored key; the comparison takes the same time for any wrong password. */
export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
	const expected = Buffer.from(stored.hash, "base64");
	const actual = await derive(password, Buffer.from(stored.salt, "base64"), stored, expected.length);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parsePassword(value: unknown): PasswordHash | null {
	if (!isRecord(value)) return null;
	const { algorithm, N, r, p, salt, hash } = value;
	if (algorithm !== "scrypt" || typeof salt !== "string" || typeof hash !== "string") return null;
	if (typeof N !== "number" || typeof r !== "number" || typeof p !== "number") return null;
	// Bounds keep a tampered file from asking for an absurd amount of memory or time.
	const powerOfTwo = Number.isInteger(N) && N >= 2 ** 14 && N <= 2 ** 20 && (N & (N - 1)) === 0;
	if (!powerOfTwo || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 4) return null;
	if (Buffer.from(salt, "base64").length < SCRYPT.saltBytes || Buffer.from(hash, "base64").length !== SCRYPT.keyBytes) return null;
	return { algorithm: "scrypt", N, r, p, salt, hash };
}

function parseDevice(value: unknown): RemoteDevice | null {
	if (!isRecord(value)) return null;
	const { id, tokenHash, createdAt, lastSeenAt, userAgent } = value;
	if (typeof id !== "string" || typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) return null;
	if (typeof createdAt !== "string" || typeof lastSeenAt !== "string" || typeof userAgent !== "string") return null;
	return { id, tokenHash, createdAt, lastSeenAt, userAgent: userAgent.slice(0, USER_AGENT_CHARS) };
}

/**
 * Reads `remote.json`; null when it does not exist. Refuses (CONFIG_INVALID) a symbolic link, a file that group or
 * others can access, and one that is not in the expected format. Error messages never quote the file contents.
 */
export function readRemoteAuth(file: string): RemoteAuthData | null {
	let text: string;
	try {
		const stat = lstatOrNull(file);
		if (!stat) return null;
		refuseSymlink(file, stat);
		if (process.platform !== "win32") {
			const mode = stat.mode & 0o777;
			if ((mode & 0o077) !== 0) {
				throw invalidFile(file, `Remote sign-in file is accessible by group or others (mode ${mode.toString(8).padStart(4, "0")})`, `Run: chmod 600 ${file}`);
			}
		}
		text = readFileSync(file, "utf8");
	} catch (error) {
		if (error instanceof NexoError) throw error;
		throw new NexoError({
			code: "STORE_IO",
			message: `Cannot read remote sign-in file ${file}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`,
			hint: "Check that the file is readable by you",
			context: { file },
		});
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw invalidFile(file, "Remote sign-in file is not valid JSON", RESET_HINT);
	}
	if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.devices)) throw invalidFile(file, "Remote sign-in file is not in the expected format", RESET_HINT);
	const hasPassword = data.password !== null && data.password !== undefined;
	const password = hasPassword ? parsePassword(data.password) : null;
	if (hasPassword && !password) throw invalidFile(file, "Remote sign-in file has an unusable password entry", RESET_HINT);
	const devices: RemoteDevice[] = [];
	for (const entry of data.devices) {
		const device = parseDevice(entry);
		if (!device) throw invalidFile(file, "Remote sign-in file has an unusable device entry", RESET_HINT);
		devices.push(device);
	}
	return { version: 1, password, devices };
}

let tempCounter = 0;

/**
 * Writes `remote.json` atomically (temp file with mode 0600, then rename) and re-applies mode 0600, as
 * `writeCredentials` does for the credentials file. Refuses a symbolic link (CONFIG_INVALID).
 */
export function writeRemoteAuth(file: string, data: RemoteAuthData): void {
	refuseSymlink(file, lstatOrNull(file));
	tempCounter += 1;
	const tmp = `${file}.${process.pid}.${Date.now()}.${tempCounter}.tmp`;
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: OWNER_ONLY, flag: "wx" });
		chmodSync(tmp, OWNER_ONLY);
		renameSync(tmp, file);
		chmodSync(file, OWNER_ONLY);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw new NexoError({
			code: "STORE_IO",
			message: `Cannot write remote sign-in file ${file}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`,
			hint: `Check that ${dirname(file)} is writable by you`,
			context: { file },
		});
	}
}

/** The `Set-Cookie` value that signs a phone in for a year. */
export function sessionCookie(token: string): string {
	return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
}

/** The `Set-Cookie` value that removes the sign-in cookie. */
export function clearedCookie(): string {
	return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

/** The sign-in token from a `Cookie` request header, or undefined. */
export function cookieToken(header: string | undefined): string | undefined {
	if (!header) return undefined;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq > 0 && part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim() || undefined;
	}
	return undefined;
}

function cleanUserAgent(userAgent: string): string {
	return userAgent.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, USER_AGENT_CHARS);
}

export interface RemoteAuthOptions {
	/** `NexoPaths.remote`. */
	file: string;
	now?: () => Date;
	maxWrongPasswords?: number;
	lockoutMs?: number;
}

/**
 * Sign-in for `nexo remote`: one password (stored as a scrypt hash), the phones signed in with it, and the in-memory
 * lockout after too many wrong passwords. Every change is written to `remote.json` at once.
 */
export class RemoteAuth {
	private readonly file: string;
	private readonly now: () => Date;
	private readonly maxWrong: number;
	private readonly lockoutMs: number;
	private data: RemoteAuthData;
	private wrong = 0;
	private lockedUntil = 0;
	/** Sign-ins run one at a time, so the wrong-password count is exact and only one scrypt runs at once. */
	private logins: Promise<unknown> = Promise.resolve();
	private readonly seenWrittenAt = new Map<string, number>();

	/** Reads the file; throws as `readRemoteAuth` does. */
	constructor(options: RemoteAuthOptions) {
		this.file = options.file;
		this.now = options.now ?? (() => new Date());
		this.maxWrong = options.maxWrongPasswords ?? MAX_WRONG_PASSWORDS;
		this.lockoutMs = options.lockoutMs ?? LOCKOUT_MS;
		this.data = readRemoteAuth(this.file) ?? { version: 1, password: null, devices: [] };
		for (const device of this.data.devices) this.seenWrittenAt.set(device.id, Date.parse(device.lastSeenAt) || 0);
	}

	hasPassword(): boolean {
		return this.data.password !== null;
	}

	/** The signed-in phones, least recently seen first. */
	devices(): readonly RemoteDevice[] {
		return this.data.devices;
	}

	/** Seconds until sign-in unlocks; 0 when it is open. */
	lockedForSeconds(): number {
		return Math.max(0, Math.ceil((this.lockedUntil - this.now().getTime()) / 1000));
	}

	/** Stores a new password (INVALID_REQUEST unless it has 12 to 256 characters) and signs out every phone. */
	async setPassword(password: string): Promise<void> {
		checkPassword(password);
		const hashed = await hashPassword(password);
		this.save({ version: 1, password: hashed, devices: [] });
		this.seenWrittenAt.clear();
		this.wrong = 0;
		this.lockedUntil = 0;
	}

	/**
	 * Checks a password. A match signs the phone in and returns its cookie token (only the token's hash is stored).
	 * The fifth consecutive wrong password locks sign-in for a minute; while locked, no password is checked.
	 */
	login(password: string, userAgent: string): Promise<LoginResult> {
		const next = this.logins.then(() => this.loginNow(password, userAgent));
		this.logins = next.catch(() => undefined);
		return next;
	}

	private async loginNow(password: string, userAgent: string): Promise<LoginResult> {
		const stored = this.data.password;
		if (!stored) throw new NexoError({ code: "CONFIG_INVALID", message: "No remote password is set", hint: "Run `nexo remote --password` on the Mac" });
		const locked = this.lockedForSeconds();
		if (locked > 0) return { ok: false, reason: "locked", retryAfterSeconds: locked };
		// An over-long password is wrong without hashing it, so a large body cannot buy scrypt time.
		const matches = password.length > 0 && password.length <= PASSWORD_MAX_CHARS && (await verifyPassword(password, stored));
		if (!matches) {
			this.wrong += 1;
			if (this.wrong >= this.maxWrong) {
				this.wrong = 0;
				this.lockedUntil = this.now().getTime() + this.lockoutMs;
				return { ok: false, reason: "locked", retryAfterSeconds: Math.ceil(this.lockoutMs / 1000) };
			}
			return { ok: false, reason: "wrong_password", triesLeft: this.maxWrong - this.wrong };
		}
		this.wrong = 0;
		const token = randomBytes(32).toString("base64url");
		const at = this.now().toISOString();
		const device: RemoteDevice = { id: randomBytes(8).toString("hex"), tokenHash: sha256(token), createdAt: at, lastSeenAt: at, userAgent: cleanUserAgent(userAgent) };
		const devices = [...this.data.devices, device].sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt)).slice(-MAX_DEVICES);
		this.save({ ...this.data, devices });
		this.seenWrittenAt.set(device.id, this.now().getTime());
		return { ok: true, token, device };
	}

	/** The phone a cookie token belongs to, or null for a missing, unknown or revoked token. */
	authenticate(token: string | undefined): RemoteDevice | null {
		if (!token || token.length > 128) return null;
		const hash = Buffer.from(sha256(token), "hex");
		const device = this.data.devices.find((d) => timingSafeEqual(Buffer.from(d.tokenHash, "hex"), hash));
		if (!device) return null;
		const nowMs = this.now().getTime();
		device.lastSeenAt = new Date(nowMs).toISOString();
		if (nowMs - (this.seenWrittenAt.get(device.id) ?? 0) >= LAST_SEEN_WRITE_MS) {
			this.seenWrittenAt.set(device.id, nowMs);
			try {
				this.save(this.data);
			} catch {
				// Last-seen time is bookkeeping: a failed write must not sign the phone out.
			}
		}
		return device;
	}

	/** Signs out the phone holding this token; returns it, or null when the token is unknown. */
	logout(token: string | undefined): RemoteDevice | null {
		const device = this.authenticate(token);
		if (!device) return null;
		this.save({ ...this.data, devices: this.data.devices.filter((d) => d.id !== device.id) });
		this.seenWrittenAt.delete(device.id);
		return device;
	}

	private save(data: RemoteAuthData): void {
		writeRemoteAuth(this.file, data);
		this.data = data;
	}
}
