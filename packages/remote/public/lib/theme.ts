// The theme choice of nexo ui: System, Light or Dark, kept in localStorage under the same key. System follows the
// phone's setting through the CSS light-dark() tokens, so it needs no script at all.

export type ThemeChoice = "system" | "light" | "dark";

const KEY = "nexo-theme";

export function readTheme(): ThemeChoice {
	try {
		const value = localStorage.getItem(KEY);
		return value === "light" || value === "dark" ? value : "system";
	} catch {
		return "system";
	}
}

function apply(choice: ThemeChoice): void {
	if (choice === "system") delete document.documentElement.dataset.theme;
	else document.documentElement.dataset.theme = choice;
}

/** Applies the choice at once and remembers it on this phone. */
export function setTheme(choice: ThemeChoice): void {
	apply(choice);
	try {
		if (choice === "system") localStorage.removeItem(KEY);
		else localStorage.setItem(KEY, choice);
	} catch {
		// Storage can be unavailable (private browsing); the choice then lasts for this page only.
	}
}

export function systemIsDark(): boolean {
	return matchMedia("(prefers-color-scheme: dark)").matches;
}

apply(readTheme());
