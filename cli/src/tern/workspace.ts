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

// Keep reading and metadata styles scoped to entries. All colours follow the user's theme.
export const stylesheet = `
[data-role="sidebar"], [data-role="rail"] { border-right: 1px solid var(--l2); }
[data-role="sidebar"] { padding-right: 12px; }
[data-role="rail"] { padding-right: 5px; }
[data-role="rail"] .sf-item { position: relative; justify-content: center; height: 34px; padding: 0; }
[data-role="rail"] .sf-item-label, [data-role="rail"] .sf-item-detail { display: none; }
[data-role="rail"] .sf-item-value { position: absolute; right: 0; top: 0; max-width: 100%; padding: 0 3px; border-radius: 8px; background: var(--fill-3); color: var(--accent-ink); font-size: 10px; line-height: 14px; }
[data-role="result"], [data-role="selected"] { align-self: stretch; padding: 5px 7px; border-radius: 6px; }
[data-role="result"]:hover { background: var(--fill-2); }
[data-role="selected"] { background: var(--fill-3); box-shadow: inset 2px 0 var(--accent); }
[data-role="entry-meta"] .sf-text { font-size: 12px; line-height: 16px; }
[data-role="entry-heading"] { font-size: 14px; padding-top: 6px; }
[data-role="entry-code"] { padding: 6px 10px 10px; background: var(--fill-2); border: 1px solid var(--l2); border-radius: 6px; }
[data-role="graph"] .sf-img-over, [data-role="graph"] .sf-img-over .sf { pointer-events: none; }
[data-role="graph"] .sf-img-over .sf.sf-act { pointer-events: auto; }
/* Failures belong to the window, not the host. Tern reports them with .failed, not an event. */
.sf-web[data-role="graph-web"]:not(.failed) + [data-role="graph-fallback"] { display: none; }
.sf-web.failed[data-role="graph-web"] { display: none; }
`;

function screen(ctx: Native): Node {
	const { app } = ctx;
	const width = ctx.sidebarCols;
	const collapsed = app.sidebarCollapsed;
	const navigation = VIEWS.map(({ id, badge }, i) => {
		const [label, icon] = pages[id];
		const count = badge?.(app) ?? 0;
		const value = count ? String(count) : "";
		return { id, label, icon, value, title: `${label} (${i + 1})${count ? ` · ${count}` : ""}` };
	});
	const visit = (key: string): void => {
		const page = VIEWS.find(view => view.id === key);
		if (page) {
			ctx.blur();
			app.go({ view: page.id });
		}
	};
	const instance = width && !collapsed ? app.use("inst|instance", () => app.request({ op: "instance.get" }), WAITING_POLL_MS).data : undefined;
	const sidebar = width > 0 && ui.scroll({ key: "sidebar", role: collapsed ? "rail" : "sidebar", min: { w: `${width}ch` }, max: { w: `${width}ch` }, gap: "md" },
		ui.row({ align: "center", justify: "between" },
			collapsed ? ui.spacer({ grow: 1 }) : ui.text(span("Know", "title strong")),
			ui.button({
				key: "toggle", icon: "sidebar", variant: "quiet", title: collapsed ? "Expand sidebar" : "Collapse sidebar",
				onClick: () => { app.sidebarCollapsed = !app.sidebarCollapsed; app.redraw(); },
			}),
			collapsed && ui.spacer({ grow: 1 }),
		),
		instance?.name && ui.text({ truncate: "middle" }, span(instance.name, "muted")),
		ui.list({ key: "pages", selected: `main.frame.sidebar.pages.${app.current}`, onSelect: ({ item }) => visit(item.split(".").at(-1) ?? "") },
			navigation.map(({ id, label, icon, value, title }) => ui.item({ key: id, label: collapsed ? undefined : label, icon, value, title, aria: title })),
		),
		!collapsed && ui.rule(),
		!collapsed && ui.text({ truncate: "middle" }, span(app.me?.handle ?? app.conn.user, "muted")),
	);
	const menu = !width && ui.select({
		key: "pages", value: app.current, variant: "quiet", title: `Switch page (1–${VIEWS.length})`,
		options: navigation.map(({ id, label, icon, value }) => ({ value: id, label: value ? `${label} · ${value}` : label, icon })),
		onChange: ({ value }) => { if (typeof value === "string") visit(value); },
	});
	const prompt = (name: string): void => { ctx.blur(); app.input({ kind: "key", name, text: "" }); };
	const header = ui.row({ key: "header", align: "center", gap: "sm", wrap: true },
		menu,
		ui.buttons(([-1, 1] as const).map(direction => ui.button({
			icon: direction === -1 ? "arrow-left" : "arrow-right", title: direction === -1 ? "Back (Alt-Left)" : "Forward (Alt-Right)",
			disabled: !app.canMove(direction), size: "sm", variant: "quiet", onClick: () => { ctx.blur(); app.history(direction); },
		}))),
		width > 0 && collapsed && ui.text(span(pages[app.current][0], "title strong")),
		ui.spacer({ grow: 1 }),
		ui.button({ icon: "search", title: "Search anything (Ctrl-K)", variant: "quiet", size: "sm", onClick: () => search(app) }),
		ui.button({ icon: "redo", title: "Refresh or reconnect (R)", variant: "quiet", size: "sm", onClick: () => prompt("R") }),
		ui.button({ icon: "help", title: "Keyboard shortcuts (?)", variant: "quiet", size: "sm", onClick: () => prompt("?") }),
		ui.button({ icon: "log-out", title: "Quit Know (q)", variant: "quiet", size: "sm", onClick: () => app.quit() }),
	);
	return ui.row({ key: "frame", gap: "md", align: "stretch", grow: 1 }, sidebar,
		ui.col({ key: "page", basis: 0, grow: 1, gap: "sm" }, header,
			ui.scroll({ key: app.current, grow: 1 }, app.view.native(ctx)),
		),
	);
}

export function draw(ctx: Native): void {
	const { app } = ctx;
	const modal = app.modal;
	const dialog = app.dialog;
	ctx.begin(dialog ?? app.view);
	const { status, error } = app.conn.state;
	const main = dialog ? ui.col({ key: "dialog", grow: 1, gap: "md" },
		ui.row({ gap: "sm", align: "center" },
			ui.button({ icon: "arrow-left", title: "Close (Esc)", onClick: () => app.back() }),
			ui.text(span(dialog.title(), "title strong")),
		),
		ui.scroll({ grow: 1 }, dialog.native(ctx)),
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
	), modal?.popup ? ctx.popup(modal) : undefined);
}
