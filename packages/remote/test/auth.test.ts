import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPassword, cookieToken, hashPassword, RemoteAuth, readRemoteAuth, sessionCookie, verifyPassword } from "../src/auth.ts";

const PASSWORD = "correct horse battery";
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function file(): string {
	const dir = mkdtempSync(join(tmpdir(), "nexo-remote-auth-"));
	dirs.push(dir);
	return join(dir, "remote.json");
}

describe("passwords", () => {
	it("verifies the right password, rejects others and never stores the password", async () => {
		const stored = await hashPassword(PASSWORD);
		expect(stored).toMatchObject({ algorithm: "scrypt", N: 2 ** 15, r: 8, p: 1 });
		expect(JSON.stringify(stored)).not.toContain("horse");
		expect(await verifyPassword(PASSWORD, stored)).toBe(true);
		expect(await verifyPassword("correct horse batterY", stored)).toBe(false);
	});

	it("needs 12 to 256 characters", () => {
		expect(() => checkPassword("short pass1")).toThrow(/12 to 256/);
		expect(() => checkPassword("twelve chars")).not.toThrow();
		expect(() => checkPassword("x".repeat(257))).toThrow(/12 to 256/);
	});
});

describe("RemoteAuth", () => {
	it("signs a phone in, recognises its cookie after a restart and signs it out", async () => {
		const f = file();
		const auth = new RemoteAuth({ file: f });
		expect(auth.hasPassword()).toBe(false);
		await auth.setPassword(PASSWORD);
		expect(statSync(f).mode & 0o777).toBe(0o600);
		const result = await auth.login(PASSWORD, "Mozilla/5.0 (iPhone)\u0000\nx");
		if (!result.ok) throw new Error("the right password was refused");
		expect(result.device.userAgent).toBe("Mozilla/5.0 (iPhone) x");
		expect(readFileSync(f, "utf8")).not.toContain(result.token);
		expect(auth.authenticate(result.token)?.id).toBe(result.device.id);
		expect(auth.authenticate("not a token")).toBeNull();
		expect(auth.authenticate(undefined)).toBeNull();
		expect(new RemoteAuth({ file: f }).authenticate(result.token)?.id).toBe(result.device.id);
		expect(auth.logout(result.token)?.id).toBe(result.device.id);
		expect(auth.authenticate(result.token)).toBeNull();
	});

	it("locks sign-in after too many wrong passwords and opens again after the lockout", async () => {
		let now = Date.parse("2026-12-11T10:00:00Z");
		const auth = new RemoteAuth({ file: file(), now: () => new Date(now), maxWrongPasswords: 3, lockoutMs: 60_000 });
		await auth.setPassword(PASSWORD);
		expect(await auth.login("wrong", "")).toEqual({ ok: false, reason: "wrong_password", triesLeft: 2 });
		expect(await auth.login("wrong", "")).toEqual({ ok: false, reason: "wrong_password", triesLeft: 1 });
		expect(await auth.login("wrong", "")).toEqual({ ok: false, reason: "locked", retryAfterSeconds: 60 });
		// While locked, even the right password waits.
		expect(await auth.login(PASSWORD, "")).toMatchObject({ ok: false, reason: "locked" });
		expect(auth.lockedForSeconds()).toBe(60);
		now += 61_000;
		expect(auth.lockedForSeconds()).toBe(0);
		expect((await auth.login(PASSWORD, "")).ok).toBe(true);
	});

	it("signs out every phone when the password changes", async () => {
		const auth = new RemoteAuth({ file: file() });
		await auth.setPassword(PASSWORD);
		const result = await auth.login(PASSWORD, "");
		if (!result.ok) throw new Error("the right password was refused");
		await auth.setPassword("another long password");
		expect(auth.devices()).toEqual([]);
		expect(auth.authenticate(result.token)).toBeNull();
		expect((await auth.login(PASSWORD, "")).ok).toBe(false);
	});

	it("refuses a file others can read, a symbolic link and a malformed file", async () => {
		const f = file();
		await new RemoteAuth({ file: f }).setPassword(PASSWORD);
		chmodSync(f, 0o644);
		expect(() => readRemoteAuth(f)).toThrow(/group or others/);
		chmodSync(f, 0o600);
		const link = join(dirname(f), "link.json");
		symlinkSync(f, link);
		expect(() => readRemoteAuth(link)).toThrow(/symbolic link/);
		const bad = join(dirname(f), "bad.json");
		writeFileSync(bad, "{", { mode: 0o600 });
		expect(() => readRemoteAuth(bad)).toThrow(/not valid JSON/);
		expect(readRemoteAuth(join(dirname(f), "absent.json"))).toBeNull();
	});

	it("reads the token from the Cookie header and sets a cookie only the server can read", () => {
		expect(cookieToken("a=1; nexo_remote=abc; b=2")).toBe("abc");
		expect(cookieToken("nexo_remote=")).toBeUndefined();
		expect(cookieToken(undefined)).toBeUndefined();
		expect(sessionCookie("abc")).toBe("nexo_remote=abc; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=31536000");
	});
});
