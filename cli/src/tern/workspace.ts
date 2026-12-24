import { type Key, type Node, span, ui } from "@stencil-hq/tern";
import { type App, type Place, type ViewId, WAITING_POLL_MS } from "../tui/app.ts";
import type { Choice } from "../tui/forms.ts";
import { entryLabel } from "../tui/show.ts";
import { VIEWS } from "../tui/views/index.ts";
import { keyEvent } from "./input.ts";
import { destination } from "./route.ts";
import { type Native, spans } from "./ui.ts";

const pages: Record<ViewId, [string, string]> = {
	knowledge: ["Knowledge", "layers"], inbox: ["Inbox", "inbox"], channels: ["Messaging", "message"], tasks: ["Tasks", "list-checks"],
	activity: ["Activity", "activity"], agents: ["Directory", "users"], people: ["People", "globe"], config: ["Settings", "settings"],
};

/** The picker's latest-search guard also covers results from a previous or disconnected session. */
function search(app: App): void {
	const destinations = new Map<string, Place>();
	let next = 0;
	app.pick({
		title: app.conn.state.status === "online" ? "Search anything" : "Search pages · offline", multi: false, chosen: [],
		source: {
			async search(text) {
				const choices: Choice[] = [];
				const add = (group: string, label: string, hint: string, place: Place): void => {
					const value = String(++next);
					destinations.set(value, place);
					choices.push({ group, label, hint, value });
				};
				const link = destination(text, app.conn.url);
				if (link) {
					add("Open link", pages[link.view][0], text, link);
					return choices;
				}
				const matches = (s: string): boolean => s.toLowerCase().includes(text.toLowerCase());
				for (const [i, { id, label }] of VIEWS.entries()) {
					if (matches(`${pages[id][0]} ${label}`)) add("Pages", pages[id][0], String(i + 1), { view: id });
				}
				if (!text || app.conn.state.status !== "online") return choices;
				const [entries, tasks, people] = await Promise.all([
					app.request({ op: "entry.query", text, limit: 8 }),
					app.request({ op: "task.list", text, status: "all", limit: 8 }),
					app.request({ op: "principal.list", text }),
				]);
				for (const entry of entries) add("Entries", entryLabel(entry), entry.topic, { view: "knowledge", entry: { id: entry.id, instance: entry.home } });
				for (const task of tasks) add("Tasks", task.title, task.status, { view: "tasks", task: task.id });
				for (const channel of (app.channels().data ?? []).filter(one => matches(one.name)).slice(0, 8)) {
					add("Channels", channel.name, channel.description ?? channel.kind, { view: "channels", channel: channel.name });
				}
				for (const person of people.slice(0, 8)) add("Agents and people", person.handle, person.online ? "Online" : "Offline", { view: "agents", text: person.handle });
				return choices;
			}
		},
		done: ([id]) => {
			const place = id && destinations.get(id);
			if (place) app.go(place);
		},
	});
}

export function handleKey(ctx: Native, key: Key): void {
	const { app } = ctx;
	const event = keyEvent(key);
	if (event.name === "ctrl-c") return app.quit();
	if (!app.modal && (event.name === "ctrl-k" || event.name === "cmd-k")) return search(app);
	if (ctx.key(event)) return;
	if (event.name === "paste") {
		if (app.modal) app.modal.paste(event.text);
		else app.view.panes()[app.view.focus]?.paste(event.text);
		app.redraw();
		return;
	}
	if (!app.modal) {
		if (event.name === "alt-left" || event.name === "cmd-[") return app.history(-1);
		if (event.name === "alt-right" || event.name === "cmd-]") return app.history(1);
	}
	app.input(event);
}

// Only the shared multi-line rows need a custom selection plate. All colours follow the user's theme.
export const stylesheet = `
[data-role="sidebar"] { border-right: 1px solid var(--l2); padding-right: 12px; }
[data-role="result"], [data-role="selected"] { align-self: stretch; padding: 5px 7px; border-radius: 6px; }
[data-role="result"]:hover { background: var(--fill-2); }
[data-role="selected"] { background: var(--fill-3); box-shadow: inset 2px 0 var(--accent); }
[data-role="graph"] .sf-img-over, [data-role="graph"] .sf-img-over .sf { pointer-events: none; }
[data-role="graph"] .sf-img-over .sf.sf-act { pointer-events: auto; }
`;

function screen(ctx: Native): Node {
	const { app } = ctx;
	// knowd serves a socket in order. Queue the page itself before the inbox and
	// conversation counts, which can take much longer than opening one entry.
	const content = app.view.native(ctx);
	const counts = VIEWS.map(view => view.badge?.(app) ?? 0);
	const instance = ctx.sidebar ? app.use("inst|instance", () => app.request({ op: "instance.get" }), WAITING_POLL_MS).data : undefined;
	const visit = (key: string): void => {
		const page = VIEWS.find(view => view.id === key);
		if (page) {
			ctx.blur();
			app.go({ view: page.id });
		}
	};
	const sidebar = ctx.sidebar && ui.col({ key: "sidebar", role: "sidebar", min: { w: "21ch" }, max: { w: "21ch" }, gap: "md" },
		ui.text(span("Know", "title strong")),
		instance?.name && ui.text({ truncate: "middle" }, span(instance.name, "muted")),
		ui.list({ key: "pages", selected: `main.frame.sidebar.pages.${app.current}`, onSelect: ({ item }) => visit(item.split(".").at(-1) ?? "") },
			VIEWS.map(({ id }, i) => ui.item({ key: id, label: pages[id][0], icon: pages[id][1], value: counts[i] ? String(counts[i]) : "", title: `${pages[id][0]} (${i + 1})` })),
		),
		ui.rule(),
		ui.text({ truncate: "middle" }, span(app.me?.handle ?? app.conn.user, "muted")),
	);
	const menu = !ctx.sidebar && ui.select({
		key: "pages", value: app.current, variant: "quiet",
		options: VIEWS.map(({ id }, i) => ({ value: id, label: pages[id][0], icon: pages[id][1], detail: counts[i] ? String(counts[i]) : "" })),
		onChange: ({ value }) => { if (typeof value === "string") visit(value); },
	});
	const prompt = (name: string): void => { ctx.blur(); app.input({ kind: "key", name, text: "" }); };
	const header = ui.row({ key: "header", align: "center", gap: "sm", wrap: true },
		menu,
		ui.buttons(([-1, 1] as const).map(direction => ui.button({
			icon: direction === -1 ? "arrow-left" : "arrow-right", title: direction === -1 ? "Back (Alt-Left)" : "Forward (Alt-Right)",
			disabled: !app.canMove(direction), size: "sm", variant: "quiet", onClick: () => { ctx.blur(); app.history(direction); },
		}))),
		ctx.sidebar && ui.text(span(pages[app.current][0], "title strong")),
		ui.spacer({ grow: 1 }),
		ui.button({ icon: "search", title: "Search anything (Ctrl-K)", text: ctx.compact ? undefined : "Search anything", keys: ctx.compact ? [] : ["ctrl", "K"], onClick: () => search(app) }),
		ui.button({ icon: "refresh", title: "Refresh or reconnect (R)", variant: "quiet", onClick: () => prompt("R") }),
		ui.button({ text: "?", title: "Keyboard shortcuts", variant: "quiet", onClick: () => prompt("?") }),
		ctx.button("Quit", () => app.quit(), "quiet"),
	);
	return ui.row({ key: "frame", gap: "md", align: "stretch", grow: 1 }, sidebar,
		ui.col({ key: "page", basis: 0, grow: 1, gap: "sm" }, header,
			ui.scroll({ key: app.current, grow: 1 }, content),
		),
	);
}

export function draw(ctx: Native): void {
	const { app } = ctx;
	const modal = app.modal;
	ctx.begin(modal ?? app.view);
	const { status, error } = app.conn.state;
	const main = modal ? ui.col({ key: "dialog", grow: 1, gap: "md" },
		ui.row({ gap: "sm", align: "center" },
			ui.button({ icon: "arrow-left", title: "Close (Esc)", onClick: () => app.back() }),
			ui.text(span(modal.title(), "title strong")),
		),
		ui.scroll({ grow: 1 }, modal.native(ctx)),
	) : screen(ctx);
	const notice = app.notice;
	const line = modal ? modal.legend() : app.view.status();
	ctx.render(ui.col(main), ui.col(
		notice && ui.row({ align: "center", gap: "sm" },
			ui.text({ grow: 1, tone: notice.bad ? "error" : "success" }, notice.text), ctx.button("Dismiss", () => app.dismiss(), "quiet"),
		),
		status !== "online" && ui.row({ align: "center", gap: "sm" },
			ui.text({ grow: 1, tone: "warning" }, error ?? `Connecting to ${app.conn.url}…`),
			status === "offline" && ctx.button("Reconnect", () => app.conn.retry()),
		),
		ui.status(line && ui.seg({ spans: spans(line) }),
			ui.seg({ side: "right", tone: status === "online" ? "success" : "warning", text: status === "online" ? "Live" : status, title: app.conn.url }),
		),
	));
}
