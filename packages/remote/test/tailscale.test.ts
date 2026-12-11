import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { type CommandResult, detectTailscale, findTailscaleCli, type SpawnFn, startTailscaleServe, TAILSCALE_APP_CLI, tailscaleSetupSteps, type TailscaleProbe } from "../src/tailscale.ts";

function probe(executables: string[], status: CommandResult | Error = { code: 0, stdout: "{}", stderr: "" }): TailscaleProbe {
	return {
		env: { PATH: "/usr/bin:/opt/bin" },
		isExecutable: (path) => executables.includes(path),
		run: async () => {
			if (status instanceof Error) throw status;
			return status;
		},
	};
}

const json = (value: unknown): CommandResult => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });

describe("Tailscale", () => {
	it("finds the CLI on PATH first, then in the macOS app", () => {
		expect(findTailscaleCli(probe(["/opt/bin/tailscale", TAILSCALE_APP_CLI]))).toBe("/opt/bin/tailscale");
		expect(findTailscaleCli(probe([TAILSCALE_APP_CLI]))).toBe(TAILSCALE_APP_CLI);
		expect(findTailscaleCli(probe([]))).toBeNull();
	});

	it("reports missing, logged out, ready and unreadable states", async () => {
		expect(await detectTailscale(probe([]))).toEqual({ state: "missing" });
		const cli = "/opt/bin/tailscale";
		expect(await detectTailscale(probe([cli], json({ BackendState: "NeedsLogin", Self: { DNSName: "" } })))).toEqual({ state: "logged_out", cli, backendState: "NeedsLogin" });
		expect(await detectTailscale(probe([cli], json({ BackendState: "Running", Self: { DNSName: "Dhairyas-MacBook-Air-2.tail4e7c.ts.net." } })))).toEqual({
			state: "ready",
			cli,
			dnsName: "dhairyas-macbook-air-2.tail4e7c.ts.net",
		});
		expect(await detectTailscale(probe([cli], { code: 1, stdout: "", stderr: "failed to connect to local tailscaled" }))).toEqual({ state: "error", cli, message: "failed to connect to local tailscaled" });
		expect((await detectTailscale(probe([cli], json({ BackendState: "Running", Self: { DNSName: "bad name;rm" } })))).state).toBe("error");
	});

	it("prints setup steps until Tailscale is ready", () => {
		expect(tailscaleSetupSteps({ state: "ready", cli: "x", dnsName: "mac.ts.net" })).toEqual([]);
		const steps = tailscaleSetupSteps({ state: "missing" }).join("\n");
		expect(steps).toContain("not installed");
		expect(steps).toContain("127.0.0.1");
	});

	it("runs tailscale serve in the foreground, relays its output and stops it", async () => {
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null, kill: () => true });
		child.kill = () => {
			child.exitCode = 0;
			child.emit("exit", 0);
			return true;
		};
		let args: string[] = [];
		const seen: string[] = [];
		const spawn = ((_command: string, a: string[]) => {
			args = a;
			return child as unknown as ChildProcess;
		}) as SpawnFn;
		const handle = startTailscaleServe("/opt/bin/tailscale", 4319, { spawn, onOutput: (text) => seen.push(text) });
		child.stdout.emit("data", Buffer.from("Available within your tailnet:\nhttps://mac.ts.net/\n"));
		expect(args).toEqual(["serve", "4319"]);
		expect(seen.join("")).toContain("https://mac.ts.net/");
		handle.stop();
		await expect(handle.exited).resolves.toMatchObject({ code: 0, output: expect.stringContaining("Available within your tailnet") });
	});
});
