// Numbers and times as the TUI and nexo ui write them.

export function usd(value: number): string {
	return `$${value.toFixed(2)}`;
}

/** `42s`, `1m 05s`, `2h 03m`. */
export function duration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** `12ms`, `6.4s`, then as `duration`: for tool calls and thinking blocks. */
export function shortDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return duration(ms);
}

/** How long ago, for the session list: `now`, `8 min`, `3 h`, `yesterday`, `4 days`, then the date. */
export function ago(iso: string, now: number = Date.now()): string {
	const ms = now - Date.parse(iso);
	if (!Number.isFinite(ms)) return "";
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h`;
	const days = Math.floor(hours / 24);
	if (days === 1) return "yesterday";
	if (days < 7) return `${days} days`;
	return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** `16:19` in the phone's time zone; empty for a missing time. */
export function clock(iso: string | null): string {
	if (!iso) return "";
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** `512 B`, `4.6 KB`, `12 MB`: file sizes on the files page. */
export function bytes(count: number): string {
	if (count < 1024) return `${count} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = count / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}
