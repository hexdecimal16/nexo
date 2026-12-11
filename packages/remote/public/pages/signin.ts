import "../lib/icons.ts";
import { $ } from "../lib/dom.ts";
import type { ApiErrorBody, LoginResponse, StatusResponse } from "../lib/types.ts";

const form = $<HTMLFormElement>("f");
const pw = $<HTMLInputElement>("pw");
const go = $<HTMLButtonElement>("go");
const err = $("err");
const errText = $("err-text");
const reveal = $<HTMLButtonElement>("reveal");
const OFFLINE = "Cannot reach the Mac. Check that nexo remote is running there and that Tailscale is on in this phone.";

/** Where to go after signing in: a path on this site only, never another origin. */
function nextPage(): string {
	const value = new URLSearchParams(location.search).get("next");
	return value?.startsWith("/") && !value.startsWith("//") && !value.startsWith("/signin.html") ? value : "/";
}

reveal.addEventListener("click", () => {
	const show = pw.type === "password";
	pw.type = show ? "text" : "password";
	reveal.setAttribute("aria-pressed", String(show));
	reveal.setAttribute("aria-label", show ? "Hide password" : "Show password");
});

function fail(text: string): void {
	errText.textContent = text;
	err.hidden = false;
	pw.setAttribute("aria-invalid", "true");
}

function ready(): void {
	go.disabled = false;
	go.textContent = "Sign in";
}

let lockTimer = 0;

/** Sign-in is locked: the field and button wait, and the button counts down. */
function lock(seconds: number): void {
	let left = seconds;
	clearInterval(lockTimer);
	pw.disabled = true;
	go.disabled = true;
	const tick = (): void => {
		if (left <= 0) {
			clearInterval(lockTimer);
			pw.disabled = false;
			err.hidden = true;
			pw.removeAttribute("aria-invalid");
			pw.value = "";
			ready();
			pw.focus();
			return;
		}
		fail(`Too many wrong passwords. Wait ${left} s, or change the password on the Mac.`);
		go.textContent = `Try again in ${left} s`;
		left -= 1;
	};
	tick();
	lockTimer = window.setInterval(tick, 1000);
}

async function load(): Promise<void> {
	try {
		const res = await fetch("/api/status", { cache: "no-store" });
		const status = (await res.json()) as StatusResponse;
		$("host").textContent = status.host;
		if (status.signedIn) {
			location.replace(nextPage());
			return;
		}
		if (status.lockedSeconds > 0) lock(status.lockedSeconds);
		else pw.focus();
	} catch {
		fail(OFFLINE);
	}
}

form.addEventListener("submit", (event) => {
	event.preventDefault();
	if (go.disabled) return;
	if (!pw.value) {
		fail("Type the password you chose on the Mac.");
		pw.focus();
		return;
	}
	go.disabled = true;
	go.textContent = "Signing in…";
	void (async () => {
		let res: Response;
		try {
			res = await fetch("/api/login", {
				method: "POST",
				headers: { "content-type": "application/json", "x-nexo-remote": "1" },
				body: JSON.stringify({ password: pw.value }),
				cache: "no-store",
			});
		} catch {
			ready();
			fail(OFFLINE);
			return;
		}
		const body = (await res.json().catch(() => null)) as LoginResponse | ApiErrorBody | null;
		if (body && "ok" in body) {
			if (body.ok) {
				location.replace(nextPage());
				return;
			}
			if (body.reason === "locked") {
				lock(body.retryAfterSeconds);
				return;
			}
			ready();
			fail(`Wrong password. ${body.triesLeft} ${body.triesLeft === 1 ? "try" : "tries"} left, then a 1-minute wait.`);
			pw.select();
			return;
		}
		ready();
		fail(body && "error" in body ? body.error.message : `Sign-in failed (${res.status}).`);
	})();
});

void load();
