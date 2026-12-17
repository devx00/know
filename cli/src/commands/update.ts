import type { Command, Input } from "../args.ts";
import type { Context } from "../context.ts";
import { installUpdate, setAuto } from "../update/install.ts";
import { findUpdate } from "../update/release.ts";

async function update(ctx: Context, input: Input): Promise<void> {
	const check = input.on("check"), enable = input.on("enable-auto"), disable = input.on("disable-auto");
	if (Number(check) + Number(enable) + Number(disable) > 1) throw new Error("Choose only one update option.");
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
		{ name: "check", kind: "boolean", description: "Check without installing." },
		{ name: "enable-auto", kind: "boolean", description: "Opt in to automatic updates for a standalone installation." },
		{ name: "disable-auto", kind: "boolean", description: "Turn off automatic installation." },
	],
	run: update,
};
