import { SLUG } from "@know/config";
import { connect } from "@stencil-hq/tern";
import { type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import { App } from "../tui/app.ts";
import { readRemembered } from "../tui/remember.ts";
import { VIEWS } from "../tui/views/index.ts";
import { destination } from "./route.ts";
import { Native } from "./ui.ts";
import { draw, handleKey, stylesheet } from "./workspace.ts";

/** Ask again on reconnect: the person may have renamed themselves from another client. */
async function identify(app: App): Promise<{ user: string; claim: boolean }> {
	const url = new URL("/owner", app.conn.url);
	url.protocol = url.protocol === "wss:" ? "https:" : "http:";
	const response = await fetch(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000) });
	if (!response.ok) throw new Error(`knowd answered ${response.status} to /owner`);
	const body: unknown = await response.json();
	const valid = (name: unknown): name is string => typeof name === "string" && SLUG.check(name) === null;
	if (!body || typeof body !== "object" || !("owner" in body)) throw new Error("No owner field in knowd's answer");
	if (valid(body.owner)) return { user: body.owner, claim: false };
	if (body.owner !== null) throw new Error("knowd returned an invalid owner name");
	const people = "people" in body && Array.isArray(body.people) ? body.people.filter(valid) : [];
	const user = await new Promise<string>(resolve => {
		app.form({
			popup: false,
			title: "Choose the owner of this instance",
			intro: `This instance (${url.host}) has no owner yet. Everything you post, record or assess here will be attributed to the person you choose.`,
			fields: [people.length
				? { id: "name", label: "Owner", kind: "choice", options: people.map(value => ({ value })), value: people.includes(app.conn.user) ? app.conn.user : people[0] }
				: { id: "name", label: "Your name", kind: "text", value: app.conn.user }],
			submit: "Set owner", check: values => SLUG.check(values.text("name")),
			run: async values => { resolve(values.text("name")); return undefined; },
			cancel: () => { app.quit(); resolve(""); },
		});
	});
	return { user, claim: true };
}

async function events(ctx: Native): Promise<void> {
	for await (const input of ctx.session) {
		if (ctx.surface.closed) break;
		if (input.type === "key") handleKey(ctx, input.key);
		else if (input.event.ev === "error") throw new Error(`Tern: ${input.event.msg}`);
		else if (input.event.ev === "unknown" && input.event.raw.ev === "input") {
			// SDK 0.2 exposes Tern's live slider previews as raw events. Route them to the
			// same mounted control as the final change, not to a graph that has since closed.
			const { sf, raw } = input.event;
			const { id, value } = raw;
			if (sf === ctx.surface.id && typeof id === "string" && id.endsWith(".graph-zoom") && typeof value === "number") {
				await ctx.surface.dispatch({ ev: "change", sf, id, value, raw })?.();
			}
		} else if (input.event.ev === "resize" || input.event.ev === "theme") ctx.app.redraw();
	}
}

export async function runTern(ctx: Context, input: Input): Promise<void> {
	const link = input.text("link");
	if (link !== undefined && input.text("view") !== undefined) throw new UsageError("Give either --link or --view, not both.");
	let place = link === undefined ? null : destination(link, ctx.config.daemon.url);
	if (link !== undefined && !place) throw new UsageError("Give a Know web link on this daemon, or a page such as '#/knowledge/wiki'.");
	if (!ctx.interactive || ctx.json) throw new UsageError("`know tern` needs an interactive Tern pane, without --json.");
	const session = await connect({ app: "know", features: ["edit", "undo"] });
	if (!session) throw new UsageError("This terminal did not offer a native Tern surface. Run `know tern` in Tern, or use `know tui` here.");
	try {
		const surface = session.open({ id: "know", title: "Know", role: "know.workspace", mode: "screen", font: "sans" });
		const remembered = readRemembered();
		const wanted = place?.view ?? input.text("view") ?? remembered.view;
		const app = new App({
			connect: { url: ctx.config.daemon.url, user: ctx.config.user.name ?? "", cwd: ctx.cwd },
			identify, views: VIEWS, start: VIEWS.find(page => page.id === wanted)?.id ?? "knowledge",
			remembered: remembered.views, sidebarCollapsed: remembered.sidebarCollapsed, colors: true, mouse: false,
		});
		const native = new Native(app, session, surface);
		try {
			surface.stylesheet("know", stylesheet);
			const running = app.run(() => {
				if (place && app.conn.state.status === "online") {
					app.go(place);
					place = null;
				}
				draw(native);
			});
			await Promise.race([running, events(native)]);
		} finally {
			app.quit();
			await surface.close({ keep: false });
		}
	} finally {
		await session.close();
	}
}
