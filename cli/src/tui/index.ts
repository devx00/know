/** `know tui`: the terminal UI. Everything the web UI shows and does, from the keyboard. */
import { requireUser } from "@know/config";
import { type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import { App, type ViewId } from "./app.ts";
import { readRemembered } from "./remember.ts";
import { VIEWS } from "./views/index.ts";

export const VIEW_NAMES: readonly string[] = VIEWS.map(view => view.id);

export async function runTui(ctx: Context, input: Input): Promise<void> {
	if (!ctx.interactive) throw new UsageError("`know tui` draws on a terminal: standard input and output both have to be one. The other commands (`know search`, `know channels`, `know tasks`, ...) print instead, and `--json` makes them machine-readable.");
	const wanted = input.text("view");
	// `--view` wins; otherwise the page the last run was left on, which is what the web UI's
	// address bar does for a reload.
	const remembered = readRemembered();
	const start: ViewId = VIEWS.find(view => view.id === wanted)?.id ?? VIEWS.find(view => view.id === remembered.view)?.id ?? "knowledge";
	const user = requireUser(ctx.loaded);
	const app = new App({
		connect: { url: ctx.config.daemon.url, user, cwd: ctx.cwd },
		views: VIEWS,
		start,
		remembered: remembered.views,
		sidebarCollapsed: remembered.sidebarCollapsed,
		// https://no-color.org: any non-empty value turns colour off. Bold, dim, underline and reverse stay: they are not colours.
		colors: (process.env.NO_COLOR ?? "") === "" && process.env.TERM !== "dumb",
		mouse: input.on("mouse"),
	});
	await app.run();
}
