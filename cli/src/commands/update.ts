import type { Command, Input } from "../args.ts";
import type { Context } from "../context.ts";
import { installUpdate, setAuto, updateStatus } from "../update/install.ts";
import { findUpdate } from "../update/release.ts";

async function update(ctx: Context, input: Input): Promise<void> {
	const check = input.on("check"), enable = input.on("enable-auto"), disable = input.on("disable-auto"), status = input.on("status");
	if (Number(check) + Number(enable) + Number(disable) + Number(status) > 1) throw new Error("Choose only one update option.");
	if (status) {
		const state = updateStatus();
		ctx.show(state, () => {
			if (!state.managed) return `Know ${state.version} is not updater-managed. ${state.reason}`;
			const lines = [`Know ${state.version}; automatic updates ${state.autoUpdate ? "on" : "off"}.`];
			const a = state.attempt;
			if (!a) lines.push(state.recordError ?? "No update attempt recorded.");
			else {
				const result = {
					checking: state.lockPresent ? "in progress or interrupted" : "interrupted",
					"up-to-date": "already up to date",
					installed: `installed ${a.release}`,
					failed: `failed: ${a.error ?? "unknown error"}`,
					cancelled: "cancelled",
				}[a.outcome];
				lines.push(`Last ${a.mode} attempt at ${a.checkedAt}: ${result}.`);
			}
			if (state.previousAvailable) lines.push("A previous binary is available.");
			return lines.join("\n");
		});
		return;
	}
	if (enable || disable) {
		setAuto(enable);
		ctx.show({ autoUpdate: enable }, () => `Automatic updates ${enable ? "enabled" : "disabled"}.`);
		return;
	}
	const tag = await (check ? findUpdate() : installUpdate());
	ctx.show({ [check ? "available" : "installed"]: tag }, () =>
		tag ? (check ? `Know ${tag} is available.` : `Installed Know ${tag}. The next invocation uses it.`) : "Know is up to date.");
}

export const UPDATE: Command = {
	path: ["update"],
	summary: "Check or install signed official CLI updates.",
	flags: [
		{ name: "status", kind: "boolean", description: "Show the last managed update result without checking GitHub." },
		{ name: "check", kind: "boolean", description: "Check without installing." },
		{ name: "enable-auto", kind: "boolean", description: "Opt in to automatic updates for a standalone installation." },
		{ name: "disable-auto", kind: "boolean", description: "Turn off automatic installation." },
	],
	run: update,
};
