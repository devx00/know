/** Agents: the directory of every agent and person knowd has seen, live. */
import { type PrincipalInfo, readsMessages, sessionRoleText } from "@know/protocol";
import { count, elapsed, stateText, when } from "../../format.ts";
import { docFor, type Place, View } from "../app.ts";
import { narrowed, presence, projectChoices } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, padEnd, truncate, width } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st } from "../ui.ts";

/** What a principal can be listed by: whether it is connected, or what one of its sessions is doing. */
const STATUSES = ["all", "online", "working", "waiting", "idle", "offline"] as const;
type Status = (typeof STATUSES)[number];
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

function hasStatus(principal: PrincipalInfo, status: Status): boolean {
	switch (status) {
		case "all":
			return true;
		case "online":
			return principal.online;
		case "offline":
			return !principal.online;
		default:
			return principal.sessions.some(session => session.state.status === status);
	}
}

/** Why `handle` cannot be the new handle of `principal`, or null when knowd may take it. */
function handleProblem(handle: string, principal: PrincipalInfo): string | null {
	const parts = handle.split("/");
	const [first = "", name] = parts;
	const wrong = "Names are lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit.";
	if (principal.kind === "user") return parts.length !== 2 || first !== "user" ? "A person's handle stays user/<name>." : NAME.test(name ?? "") ? null : wrong;
	if (parts.length > 2) return "An agent's handle is <project> for the project's main agent, <project>/<name> for any other.";
	if (first === "user") return "`user` is for people: name the project the agent works in.";
	return NAME.test(first) && (name === undefined || NAME.test(name)) ? null : wrong;
}

class DirectoryPane extends Pane {
	override min = 34;
	override grow = 2;
	readonly list = new ListBox<PrincipalInfo>(2, principal => principal.id);
	constructor(readonly view: AgentsView) {
		super();
	}

	title(): string {
		return "Directory";
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const app = view.app;
		const all = app.people();
		const sessions = all.flatMap(principal => principal.sessions);
		const tally = (status: string): number => sessions.filter(session => session.state.status === status).length;
		c.line(0, [seg(`${count(all.length, "principal")}, ${all.filter(principal => principal.online).length} online; ${count(sessions.length, "session")}: ${tally("working")} working, ${tally("waiting")} waiting, ${tally("idle")} idle`, st.dim)], 0, 1);
		this.list.set(view.matching());
		this.list.render(
			c.sub(0, 1, c.w, c.h - 1),
			focused,
			(principal, _selected, room): Line[] => {
				const state = presence(principal);
				const owner = app.handleOf(principal.owner);
				const doing = principal.sessions[0]?.state.detail ?? principal.sessions[0]?.title ?? (principal.online ? null : principal.last_title);
				return [
					[seg(padEnd(truncate(`${principal.handle}${principal.id === app.me?.id ? " (you)" : ""}`, room - width(state[0]) - 1), room - width(state[0])), st.bold), state],
					[seg(`  ${[owner === null ? null : `works for ${owner}`, principal.curator ? "curator" : null, doing].filter(part => part !== null).join(" · ")}`, st.dim)],
				];
			},
			"Nobody matches. / changes the text, f the filters, X clears them.",
		);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		if (y >= 1) this.list.click(y - 1);
	}

	override actions(): Action[] {
		return this.view.principalActions();
	}
}

class CardPane extends Pane {
	override min = 44;
	override grow = 3;
	readonly #doc = new Doc();
	constructor(readonly view: AgentsView) {
		super();
	}

	title(): string {
		return this.view.selected?.handle ?? "Principal";
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const app = view.app;
		const principal = view.selected;
		this.#doc.set(
			docFor(c.w - 2, doc => {
				if (principal === undefined) {
					doc.note("Select someone in the directory.");
					return;
				}
				const remote = principal.home !== null;
				const owner = app.handleOf(principal.owner);
				doc.line([seg(principal.handle, st.bold), seg("  "), presence(principal)]);
				// Writing here reaches nobody: say so where the reader decides whether to message.
				if (principal.online && !readsMessages(principal)) doc.text("a service; nothing here reads messages", st.warn);
				doc.field("Is", `${principal.kind === "user" ? "a person" : "an agent"}${owner === null ? "" : `, works for ${owner}`}${principal.curator ? " · curator: reads and resolves every note" : ""}`);
				if (remote) doc.field("Instance", `${app.peerName(principal.home ?? "")}: only its own instance renames it or makes it a curator. Last heard of ${when(principal.last_seen)}.`);
				else if (!principal.online) doc.field("Last seen", `${when(principal.last_seen)} (${elapsed(principal.last_seen)} ago)`);
				doc.line([seg(`id ${principal.id}`, st.dim)]);
				if (principal.home !== null) doc.field("Instance id", principal.home, st.dim);
				if (principal.sessions.length > 0) doc.heading(`Connected sessions (${principal.sessions.length})`);
				for (const session of principal.sessions) {
					doc.line([seg(session.title ?? "(untitled session)", st.bold)]);
					// A service says what it does: its status says less about it than the work it runs on its own.
					const role = sessionRoleText(session);
					if (role === null) doc.text(stateText(session.state, true), session.state.status === "working" ? st.good : session.state.status === "waiting" ? st.warn : st.plain, 2);
					else doc.text(role, st.accent, 2);
					const client = session.client === null ? (session.stale ? " · a client from before clients said what they are" : "") : ` · ${session.client.kind}${session.client.version === null ? "" : ` ${session.client.version}`}`;
					doc.text(`${session.cwd === null ? "" : `${session.cwd} · `}connected for ${elapsed(session.connected_at)}${client}`, st.dim, 2);
					// A client behind the daemon may show what the daemon no longer means.
					if (session.stale) doc.text("its client protocol is behind this daemon's: update it", st.warn, 2);
					if (session.workqueue !== null) doc.text(`runs a work queue: ${session.workqueue}`, st.accent, 2);
					const task = session.state.task;
					if (task !== null) doc.link("Open the task it is working on", () => app.go({ view: "tasks", task }), `task:${task}`);
				}
				if (!principal.online && principal.last_title !== null) doc.blank().field("Last worked on", principal.last_title);
				doc.blank();
				doc.link("Message (m)", () => view.message(principal), "message");
				doc.link("Its direct channels", () => app.go({ view: "channels", text: principal.handle }), "channels");
				if (principal.kind === "agent") doc.link("Its tasks", () => app.go({ view: "tasks", agent: principal.id }), "tasks");
				doc.link("Its activity", () => app.go({ view: "activity", agent: principal.id }), "activity");
			}),
		);
		this.#doc.render(c, focused);
	}

	override key(event: KeyEvent): boolean {
		return this.#doc.key(event);
	}

	override click(_x: number, y: number): void {
		this.#doc.click(y);
	}

	override actions(): Action[] {
		return [{ key: "enter", label: "follow", help: "Follow the line marked ›.", run: () => {} }, ...this.view.principalActions()];
	}
}

export class AgentsView extends View {
	text = "";
	owner: string[] = [];
	project: string[] = [];
	/** Which principals are listed, by whether they are connected or what a session of theirs is doing. */
	doing: Status = "all";
	readonly #directory = new DirectoryPane(this);
	readonly #card = new CardPane(this);

	panes(): Pane[] {
		return [this.#directory, this.#card];
	}

	get selected(): PrincipalInfo | undefined {
		return this.#directory.list.selected;
	}

	/** The directory under the filters. Everything is narrowed here, so it stays live under any filter. */
	matching(): PrincipalInfo[] {
		const app = this.app;
		const text = this.text.trim().toLowerCase();
		return app
			.people()
			.filter(principal => {
				if (!hasStatus(principal, this.doing)) return false;
				if (this.owner.length > 0 && !this.owner.some(person => principal.id === person || principal.owner === person)) return false;
				if (this.project.length > 0 && (principal.project === null || !this.project.includes(principal.project))) return false;
				if (text === "") return true;
				// `@<instance>` lists one instance's principals.
				if (text.startsWith("@")) return principal.handle.toLowerCase().endsWith(text);
				const said = [
					principal.handle,
					// So that an id copied from a card, a log or a database finds its principal.
					principal.id,
					app.handleOf(principal.owner),
					principal.last_title,
					...principal.sessions.flatMap(session => [session.title, session.cwd, session.workqueue, session.state.detail]),
				];
				return said.some(value => value?.toLowerCase().includes(text));
			})
			.sort((a, b) => Number(b.online) - Number(a.online) || a.handle.localeCompare(b.handle));
	}

	message(principal: PrincipalInfo): void {
		const app = this.app;
		app.act(
			app.request({ op: "channel.direct", with: [principal.id] }).then(channel => {
				app.store.invalidate("ch|");
				app.go({ view: "channels", channel: channel.name });
				return undefined;
			}),
		);
	}

	#rename(principal: PrincipalInfo): void {
		const app = this.app;
		const self = principal.id === app.me?.id;
		app.form({
			title: `Rename ${principal.handle}`,
			intro: `Everything it wrote, takes part in and was granted stays its own: its id does not change. Clients say who they are by name, so ${self ? "your `user.name`" : principal.kind === "user" ? "that person's `user.name`" : "the agent's configured project and name"} has to follow, or the next session is a new principal.`,
			fields: [{ kind: "text", id: "handle", label: "New handle", value: principal.handle, hint: principal.kind === "user" ? "user/<name>" : "<project>/<name>; the project may change too." }],
			submit: "Rename",
			check: values => handleProblem(values.text("handle"), principal),
			run: async values => {
				const renamed = await app.request({ op: "principal.rename", principal: principal.id, handle: values.text("handle") });
				if (self) app.conn.renamed(renamed);
				app.store.invalidate();
				return self
					? `You are now ${renamed.handle}, and this program connects under that name from now on. Make it last: know config set --global user.name ${renamed.name}`
					: `${principal.handle} is now ${renamed.handle}.`;
			},
		});
	}

	#curator(principal: PrincipalInfo): void {
		const app = this.app;
		const make = !principal.curator;
		app.confirm(
			make ? `Make ${principal.handle} a curator` : `End curating by ${principal.handle}`,
			make
				? "A curator may read and resolve every note whatever its scope, and read the entries a pending note is about. The agent that turns notes into entries needs that; it gains nothing else."
				: "It reads and resolves notes by their scope again, like any agent.",
			make ? "Make curator" : "End curating",
			async () => {
				const now = await app.request({ op: "note.curator", principal: principal.id, curator: make });
				app.store.patch<PrincipalInfo[]>("people|", list => list.map(one => (one.id === now.id ? now : one)));
				return make ? `${now.handle} is a curator.` : `${now.handle} is no longer a curator.`;
			},
		);
	}

	principalActions(): Action[] {
		const app = this.app;
		const principal = this.selected;
		if (principal === undefined) return [];
		const actions: Action[] = [{ key: "m", label: "message", help: "Start, or open, the direct conversation with this principal.", run: () => this.message(principal) }];
		if (principal.home === null) {
			actions.push({ key: "r", label: "rename", help: "Give the principal another handle. Its id, and everything that is its own, stays.", run: () => this.#rename(principal) });
			if (principal.kind === "agent") {
				actions.push({ key: "c", label: principal.curator ? "end curating" : "make curator", help: "Decide whether the agent may read and resolve every note whatever its scope.", run: () => this.#curator(principal) });
			}
		}
		actions.push(
			{ key: "y", label: "copy id", help: "Copy the principal's id.", run: () => app.copy(principal.id, "the id") },
			{ key: "d", label: "its channels", quiet: true, help: "Show its direct channels.", run: () => app.go({ view: "channels", text: principal.handle }) },
			{ key: "t", label: "its tasks", quiet: true, help: "Show the tasks it created or is assigned.", run: () => app.go({ view: "tasks", agent: principal.id }) },
			{ key: "v", label: "its activity", quiet: true, help: "Show what it recorded, posted and changed.", run: () => app.go({ view: "activity", agent: principal.id }) },
		);
		return actions;
	}

	override go(place: Place): void {
		if (place.view === "agents" && place.text !== undefined) this.text = place.text;
	}

	override status(): Line | null {
		const parts: string[] = [];
		if (this.text.trim() !== "") parts.push(`“${this.text.trim()}”`);
		if (this.owner.length > 0) parts.push(`user ${this.owner.map(id => this.app.handleOf(id) ?? id.slice(0, 8)).join(", ")}`);
		if (this.project.length > 0) parts.push(`project ${this.project.join(", ")}`);
		if (this.doing !== "all") parts.push(this.doing);
		return narrowed(parts);
	}

	override actions(): Action[] {
		const app = this.app;
		return [
			{
				key: "/",
				label: "search",
				help: "Narrow by text: handles, ids, session titles and states. `@<instance>` lists one linked instance's principals.",
				run: () =>
					app.form({
						title: "Search the directory",
						fields: [{ kind: "text", id: "text", label: "Text", value: this.text, hint: "Handles, ids, session titles and what sessions are doing; @<instance> for one instance. Empty: everyone." }],
						submit: "Search",
						run: async values => {
							this.text = values.text("text");
							return undefined;
						},
					}),
			},
			{
				key: "f",
				label: "filters",
				help: "Filter by user, project and status (online, working, waiting, idle, offline).",
				run: () =>
					app.form({
						title: "Filters: Agents",
						fields: [
							{ kind: "multi", id: "owner", label: "User", value: this.owner, options: app.principalChoices("people"), hint: "A person and the agents that work for them." },
							{ kind: "multi", id: "project", label: "Project", value: this.project, options: projectChoices(app) },
							{ kind: "choice", id: "status", label: "Status", value: this.doing, options: STATUSES.map(value => ({ value })) },
						],
						submit: "Apply",
						run: async values => {
							this.owner = values.list("owner");
							this.project = values.list("project");
							this.doing = STATUSES.find(status => status === values.text("status")) ?? "all";
							return undefined;
						},
					}),
			},
			{
				key: "X",
				label: "clear filters",
				quiet: true,
				run: () => {
					this.text = "";
					this.owner = [];
					this.project = [];
					this.doing = "all";
				},
			},
		];
	}
}
