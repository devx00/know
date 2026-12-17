/** Tasks: a board with one column per status, and the selected task beside it. */
import type { RequestInput, Task, TaskStatus } from "@know/protocol";
import { count, elapsed, when } from "../../format.ts";
import { type App, docFor, type Place, SCOPE_HINT, scopeOf, scopeProblem, View } from "../app.ts";
import { narrowed, noWho, presence, type Who, whoFields, whoFrom, whoParts, whoRequest } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, truncate } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st } from "../ui.ts";

type TaskListRequest = Extract<RequestInput, { op: "task.list" }>;

const STATUSES = ["open", "claimed", "done", "cancelled"] as const satisfies readonly TaskStatus[];
const STATUS_LABELS: Record<TaskStatus, string> = { open: "Open", claimed: "Claimed", done: "Done", cancelled: "Cancelled" };
/** The most `task.list` returns, so the most one column can know of. */
const COLUMN_LIMIT = 200;
/** How many finished tasks a folded column shows. */
const FOLDED = 5;
const COLUMN_MIN = 19;
const ROLES = ["either", "assignee", "creator"] as const;
type Role = (typeof ROLES)[number];

interface Column {
	status: TaskStatus;
	tasks: Task[];
	/** A request for this status came back full: there may be more tasks than these. */
	capped: boolean;
	/** How many finished tasks are folded away. */
	hidden: number;
}

/** Everything that can be done to a task, as the keys of whichever pane shows it. */
function taskActions(view: TasksView, task: Task | undefined): Action[] {
	const app = view.app;
	if (task === undefined) return [];
	const done = (verb: string) => (now: Task): string => {
		app.store.invalidate("task");
		view.follow(now);
		return `“${truncate(now.title, 40)}” ${verb}.`;
	};
	const ask = (title: string, intro: string, label: string, submit: string, send: (text: string) => Promise<string>): void =>
		app.form({
			title,
			intro,
			fields: [{ kind: "area", id: "text", label }],
			submit,
			check: values => (values.text("text") === "" ? `${label}: say it in a few words at least.` : null),
			run: values => send(values.text("text")),
		});
	const complete = (): void => ask("Complete the task", `“${task.title}” is finished: its creator is told, with the result.`, "Result", "Complete", text => app.request({ op: "task.complete", id: task.id, result: text }).then(done("is done")));
	const cancel = (): void => ask("Cancel the task", `“${task.title}” is abandoned: whoever it concerns is told, with the reason.`, "Reason", "Cancel the task", text => app.request({ op: "task.cancel", id: task.id, reason: text }).then(done("is cancelled")));
	const claim = (): void => app.act(app.request({ op: "task.claim", id: task.id }).then(done("is yours")));
	const release = (): void => app.act(app.request({ op: "task.release", id: task.id }).then(done("is open again")));
	/** What dragging the card to another column does in the web UI. */
	const move = (to: TaskStatus | undefined): void => {
		if (to === undefined || to === task.status) return;
		if (to === "claimed") claim();
		else if (to === "open") release();
		else if (to === "done") complete();
		else cancel();
	};

	return [
		{ key: ">", label: "forward", help: "Move the task to the next column: open → claimed (you claim it) → done (asks for the result).", run: () => move(task.status === "open" ? "claimed" : task.status === "claimed" ? "done" : undefined) },
		{ key: "<", label: "back", help: "Move the task back a column: claimed → open (released).", run: () => move(task.status === "claimed" ? "open" : undefined) },
		{
			key: "m",
			label: "move",
			help: "Move the task to a column you choose: claimed claims it for you, open releases it, done and cancelled ask for the result or the reason. A move that is not allowed is refused with the reason.",
			run: () =>
				app.pick({
					title: "Move the task to",
					multi: false,
					chosen: [task.status],
					source: {
						options: [
							{ value: "open", label: "Open", hint: "release it" },
							{ value: "claimed", label: "Claimed", hint: "claim it for yourself" },
							{ value: "done", label: "Done", hint: "asks for the result" },
							{ value: "cancelled", label: "Cancelled", hint: "asks for the reason" },
						],
					},
					done: ([status]) => move(STATUSES.find(candidate => candidate === status)),
				}),
		},
		{ key: "c", label: "claim", help: "Take an open task: you become its assignee.", quiet: true, run: claim },
		{ key: "r", label: "release", help: "Return a claimed task to open.", quiet: true, run: release },
		{ key: "d", label: "complete", help: "Finish a claimed task, with its result.", quiet: true, run: complete },
		{ key: "x", label: "cancel", help: "Abandon an open or claimed task, with the reason.", quiet: true, run: cancel },
		{
			key: "a",
			label: "assign",
			help: "Give the task to a principal in its scope, or to one of a linked instance that lets this one assign tasks.",
			run: () =>
				app.form({
					title: "Assign the task",
					intro: `“${task.title}”. The assignee must be in its scope (${task.scope.join(", ")}); one of a linked instance works on a copy there.`,
					fields: [{ kind: "pick", id: "assignee", label: "Assignee", value: task.assignee?.id ?? "", options: () => app.principalChoices() }],
					submit: "Assign",
					check: values => (values.text("assignee") === "" ? "Choose the assignee." : null),
					run: values => app.request({ op: "task.assign", id: task.id, assignee: values.text("assignee") }).then(now => done(`is assigned to ${now.assignee?.handle ?? "nobody"}`)(now)),
				}),
		},
		{ key: "o", label: "note", help: "Add a progress note or a question to the task.", run: () => ask("Add a note to the task", `“${task.title}”. The other party is told.`, "Note", "Add the note", text => app.request({ op: "task.note", id: task.id, body: text }).then(done("has your note"))) },
		{
			key: "s",
			label: "scope",
			help: "Replace the task's scope: who can see and act on it. The assignee must stay in it.",
			quiet: true,
			run: () =>
				app.form({
					title: "Replace the task's scope",
					intro: "Who can see the task and act on it. To everyone else it does not exist.",
					fields: [{ kind: "text", id: "scope", label: "Scope", value: task.scope.join(" "), hint: SCOPE_HINT }],
					submit: "Replace",
					check: values => scopeProblem(values.text("scope"), false),
					run: values => app.request({ op: "task.scope", id: task.id, scope: scopeOf(values.text("scope")) }).then(now => done(`now has the scope ${now.scope.join(", ")}`)(now)),
				}),
		},
		{
			key: "i",
			label: "rewrite",
			help: "Rewrite what the task asks for: its title and description. It keeps its id and its history, which holds what it said before.",
			quiet: true,
			run: () =>
				app.form({
					title: "Rewrite the task",
					intro: "What it asks for, as it should read now. Its history keeps the title and description as they stand, and its assignee is told that it says something else.",
					fields: [
						{ kind: "text", id: "title", label: "Title", value: task.title },
						{ kind: "area", id: "description", label: "Description", value: task.description, hint: "What has to be done and how to tell it is done." },
					],
					submit: "Rewrite",
					check: values =>
						values.text("title") === ""
							? "Give the task a title."
							: values.text("description") === ""
								? "Describe what has to be done."
								: values.raw("title") === task.title && values.raw("description") === task.description
									? "Nothing is changed: edit the title or the description."
									: null,
					run: values => {
						// What the person left as the task holds it is left out of the request, down to its
						// spaces: rewriting a title is not a reason to tidy a description nobody opened.
						const title = values.raw("title");
						const description = values.raw("description");
						return app
							.request({
								op: "task.edit",
								id: task.id,
								title: title === task.title ? undefined : title,
								description: description === task.description ? undefined : description,
							})
							.then(done("says something else now"));
					},
				}),
		},
		{
			key: "w",
			label: "wait for",
			help: "Make the task wait for another one: it is not ready until that task is done.",
			quiet: true,
			run: () =>
				app.form({
					title: "Wait for another task",
					intro: `“${task.title}” is not ready, and cannot be claimed, until the task you name is done. Its id is on its card (y copies it).`,
					fields: [{ kind: "text", id: "blocker", label: "Task id", hint: "The whole id of a task you can read." }],
					submit: "Wait for it",
					check: values => (values.text("blocker") === "" ? "Give the id of the task to wait for." : null),
					run: values => app.request({ op: "task.depend", id: task.id, add: [values.text("blocker")] }).then(done("waits for it")),
				}),
		},
		{
			key: "u",
			label: "stop waiting",
			help: "Take one of the tasks this one waits for off, so it can go ahead without it (a cancelled one has to be taken off here).",
			quiet: true,
			run: () => {
				if (task.blocked_by.length === 0) return app.say(`“${truncate(task.title, 40)}” waits for nothing.`);
				app.pick({
					title: "Stop waiting for",
					chosen: [],
					multi: false,
					source: { options: task.blocked_by.map(link => ({ value: link.id, label: link.title ?? link.id, hint: link.status })) },
					done: ([blocker]) => {
						if (blocker === undefined) return;
						app.act(app.request({ op: "task.depend", id: task.id, remove: [blocker] }).then(done("no longer waits for it")));
					},
				});
			},
		},
		{
			key: "e",
			label: "areas",
			help: "Replace what the task's work touches: no two tasks that share a label are worked on at the same time.",
			quiet: true,
			run: () =>
				app.form({
					title: "Replace the task's areas",
					intro: "Free labels for what the work touches, e.g. daemon/peers protocol. Flat: daemon and daemon/peers are unrelated. Empty drops them. The agent holding the task can only drop areas of it; giving it one is its creator's, or a person's.",
					fields: [{ kind: "text", id: "areas", label: "Areas", value: task.areas.join(" ") }],
					submit: "Replace",
					run: values =>
						app
							.request({ op: "task.area", id: task.id, areas: values.text("areas").split(/[\s,]+/).filter(label => label !== "") })
							.then(now => done(now.areas.length === 0 ? "touches nothing in particular" : `touches ${now.areas.join(", ")}`)(now)),
				}),
		},
		{ key: "y", label: "copy id", quiet: true, run: () => app.copy(task.id, "the task's id") },
	];
}

class BoardPane extends Pane {
	override min = 60;
	override grow = 3;
	column = 0;
	readonly lists = STATUSES.map(() => new ListBox<Task>(2, task => task.id));
	#shown = { from: 0, count: 4, width: COLUMN_MIN };
	/** Whether the selection was put on the board's first task: once, when the board first has any. */
	#placed = false;
	constructor(readonly view: TasksView) {
		super();
	}

	title(): string {
		const board = this.view.board();
		return `Board: ${count(board.total, "task")}${board.loading ? " …" : ""}`;
	}

	get selected(): Task | undefined {
		return this.lists[this.column]?.selected;
	}

	/** The task the selection goes to once it is listed: in the column of `status`, or wherever it is when that is null. */
	want: { id: string; status: TaskStatus | null } | null = null;

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const board = view.board();
		const people = view.app.people();
		board.columns.forEach((column, at) => this.lists[at]?.set(column.tasks));
		if (!this.#placed && board.total > 0) {
			this.#placed = true;
			this.column = Math.max(0, this.lists.findIndex(list => list.items.length > 0));
		}
		const want = this.want;
		if (want !== null) {
			// A task that was just moved is still listed where it was until the lists are answered again: it is followed to where it belongs.
			const at = want.status === null ? this.lists.findIndex(list => list.items.some(task => task.id === want.id)) : STATUSES.indexOf(want.status);
			if (this.lists[at]?.select(want.id) === true) {
				this.column = at;
				this.want = null;
			}
		}
		const shown = Math.max(1, Math.min(STATUSES.length, Math.floor((c.w + 1) / (COLUMN_MIN + 1))));
		const from = Math.max(0, Math.min(this.column - shown + 1 > this.#shown.from ? this.column - shown + 1 : Math.min(this.#shown.from, this.column), STATUSES.length - shown));
		const wide = Math.floor((c.w - (shown - 1)) / shown);
		this.#shown = { from, count: shown, width: wide };
		if (board.error !== null) c.line(c.h - 1, [seg(board.error, st.bad)], 0, 1);
		for (let at = 0; at < shown; at++) {
			const column = board.columns[from + at];
			const list = this.lists[from + at];
			if (column === undefined || list === undefined) continue;
			const x = at * (wide + 1);
			const here = from + at === this.column;
			const area = c.sub(x, 0, at === shown - 1 ? c.w - x : wide, c.h - (board.error === null ? 0 : 1));
			if (at > 0) for (let y = 0; y < c.h; y++) c.text(x - 1, y, "┊", st.dim);
			area.line(0, [seg(`${STATUS_LABELS[column.status]} (${column.tasks.length + column.hidden}${column.capped ? "+" : ""})`, here ? st.bold | st.accent : st.bold)], 0, 1);
			// Only the column that is moved in shows where: four marked rows would say nothing.
			list.marked = here;
			const foot = column.hidden > 0 ? 1 : 0;
			list.render(
				area.sub(0, 1, area.w, area.h - 1 - foot),
				focused && here,
				task => {
					const assignee = people.find(principal => principal.id === task.assignee?.id);
					const working = assignee?.sessions.some(session => session.state.task === task.id) === true;
					const who: Line =
						task.assignee === null
							? [seg(" unassigned", st.dim)]
							: [seg(` ${task.assignee.handle}`, st.who), seg(working ? " ● on it" : assignee?.online === true ? " ●" : "", working ? st.good : st.dim)];
					// Of an open task the board says whether it can be started, and what holds it back.
					const mark: Line =
						task.status !== "open"
							? []
							: task.ready
								? [seg(" ready", st.good)]
								: [seg(` blocked: ${task.waiting_for?.text ?? "not ready"}`, st.dim)];
					const areas: Line = task.areas.length === 0 ? [] : [seg(` ${task.areas.join(" ")}`, st.dim)];
					return [
						[seg(task.home === null ? "" : "⇄ ", st.accent), seg(task.title, task.id === view.open ? st.bold | st.link : st.bold)],
						[...who, ...areas, ...mark],
					];
				},
				board.loading ? "…" : "none",
			);
			if (foot === 1) area.line(area.h - 1, [seg(`${column.hidden} older folded: z shows`, st.dim)], 0, 1);
		}
	}

	override key(event: KeyEvent): boolean {
		const by = event.name === "left" || event.name === "h" ? -1 : event.name === "right" || event.name === "l" ? 1 : 0;
		if (by !== 0) {
			const next = this.column + by;
			// At the board's edge the key is the program's: it moves to the pane beside.
			if (next < 0 || next >= STATUSES.length) return false;
			this.column = next;
			return true;
		}
		return this.lists[this.column]?.key(event) ?? false;
	}

	override click(x: number, y: number): void {
		const at = this.#shown.from + Math.min(this.#shown.count - 1, Math.floor(x / (this.#shown.width + 1)));
		this.column = at;
		if (y >= 1 && this.lists[at]?.click(y - 1) === true) this.view.openSelected();
	}

	override actions(): Action[] {
		return [
			{ key: "enter", label: "open", help: "Open the task beside the board: description, scope, history.", run: () => this.view.openSelected() },
			...taskActions(this.view, this.selected),
			{ key: "z", label: this.view.folded ? "unfold" : "fold", help: "Show every finished task in Done and Cancelled, or only the latest few.", quiet: true, run: () => (this.view.folded = !this.view.folded) },
		];
	}
}

class DetailPane extends Pane {
	override min = 44;
	override grow = 2;
	readonly #doc = new Doc();
	constructor(readonly view: TasksView) {
		super();
	}

	title(): string {
		return "Task";
	}

	#task() {
		const app = this.view.app;
		const id = this.view.open;
		return id === null ? null : app.use(`task|${id}`, () => app.request({ op: "task.get", id }));
	}

	render(c: Canvas, focused: boolean): void {
		const app = this.view.app;
		const detail = this.#task();
		this.#doc.set(
			docFor(c.w - 2, doc => {
				const task = detail?.data;
				if (detail === null || detail === undefined) return;
				if (task === undefined) {
					doc.note(detail.error ?? "Loading…");
					return;
				}
				doc.text(task.title, st.bold);
				const assignee = app.people().find(principal => principal.id === task.assignee?.id);
				const owner = app.handleOf(task.assignee?.owner ?? null);
				doc.line([seg(STATUS_LABELS[task.status], task.status === "done" ? st.good : task.status === "cancelled" ? st.dim : st.accent), seg(` · updated ${elapsed(task.updated_at)} ago`, st.dim)]);
				if (task.assignee === null) doc.field("Assignee", task.status === "open" ? "nobody yet: anyone in its scope can claim it (c)" : "nobody");
				else {
					const working = assignee?.sessions.some(session => session.state.task === task.id) === true;
					const where = task.assignee.home !== null ? `on ${app.peerName(task.assignee.home)}, which keeps a copy for it` : working ? "connected and working on this task" : presence(assignee)[0];
					doc.field("Assignee", `${task.assignee.handle}${owner === null ? "" : `, an agent of ${owner}`} · ${where}`);
				}
				if (task.home !== null) {
					doc.text(`From ${app.peerName(task.home)}: this is the copy here of a task that lives there. Notes and the result are carried home, and its assignee can give it back; assigning, cancelling and its scope are decided there.`, st.accent);
				}
				doc.field("Scope", task.scope.join(", "));
				if (task.status === "open") {
					doc.field("Ready", task.ready ? "yes: nothing holds it back, claim it with c" : `no: ${task.waiting_for?.text ?? "it is waiting"}`);
				}
				if (task.areas.length > 0) doc.field("Touches", `${task.areas.join(", ")} (nothing else with one of those labels is worked on at the same time)`);
				if (task.blocked_by.length > 0) {
					doc.field("Waits for", task.blocked_by.map(link => `${link.title ?? link.id} (${link.status})`).join("; "));
				}
				if (task.blocks.length > 0) {
					doc.field("Waited for by", task.blocks.map(link => `${link.title ?? link.id} (${link.status})`).join("; "));
				}
				doc.field("Created", `by ${task.created_by.handle}, ${when(task.created_at)}`);
				doc.line([seg(`id ${task.id}`, st.dim)]);
				doc.heading("Description");
				doc.text(task.description);
				doc.heading(`History (${task.events.length})`);
				for (const event of task.events) {
					doc.line([seg(`${when(event.at)} `, st.dim), seg(event.kind, st.bold), seg(" by "), seg(event.by.handle, st.who), seg(event.assignee === null ? "" : ` → ${event.assignee.handle}`)]);
					if (event.body !== null) doc.text(event.body, st.plain, 2);
				}
				if (detail.error !== null) doc.text(detail.error, st.bad);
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
		return taskActions(this.view, this.#task()?.data).map(action => ({ ...action, quiet: false }));
	}
}

export class TasksView extends View {
	who: Who = noWho();
	role: Role = "either";
	folded = true;
	open: string | null = null;
	readonly #board = new BoardPane(this);
	readonly #detail = new DetailPane(this);

	panes(): Pane[] {
		return this.open === null ? [this.#board] : [this.#board, this.#detail];
	}

	/** Keeps the selection on a task that changed, wherever on the board that put it. */
	follow(task: Task): void {
		this.#board.want = { id: task.id, status: task.status };
	}

	openSelected(): void {
		const task = this.#board.selected;
		if (task === undefined) return;
		this.open = task.id;
		this.focus = 1;
	}

	/** One `task.list` per column (two when an agent is matched either way), merged: a task goes in the column of its own status. */
	board(): { columns: Column[]; total: number; loading: boolean; error: string | null } {
		const app = this.app;
		const { owner, project } = whoRequest(this.who);
		const base: TaskListRequest = { op: "task.list", limit: COLUMN_LIMIT };
		const text = this.who.q.trim();
		const agent = this.who.agent;
		if (owner !== undefined) base.owner = owner;
		if (project !== undefined) base.project = project;
		if (this.who.scope.length > 0) base.scope = this.who.scope;
		if (text !== "") base.text = text;
		const involved: Pick<TaskListRequest, "assignee" | "created_by">[] =
			agent.length === 0 ? [{}] : this.role === "assignee" ? [{ assignee: agent }] : this.role === "creator" ? [{ created_by: agent }] : [{ assignee: agent }, { created_by: agent }];
		const latest = new Map<string, Task>();
		const capped = new Set<TaskStatus>();
		let loading = false;
		let error: string | null = null;
		for (const status of STATUSES) {
			for (const by of involved) {
				const req: TaskListRequest = { ...base, ...by, status };
				const list = app.use(`tasks|board|${JSON.stringify(req)}`, () => app.request(req));
				loading ||= list.loading && list.data === undefined;
				error ??= list.error;
				if ((list.data?.length ?? 0) >= COLUMN_LIMIT) capped.add(status);
				for (const task of list.data ?? []) {
					const known = latest.get(task.id);
					if (known === undefined || Date.parse(task.updated_at) > Date.parse(known.updated_at)) latest.set(task.id, task);
				}
			}
		}
		const ordered = [...latest.values()].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
		const columns = STATUSES.map((status): Column => {
			const tasks = ordered.filter(task => task.status === status);
			const fold = this.folded && (status === "done" || status === "cancelled") && tasks.length > FOLDED;
			return { status, tasks: fold ? tasks.slice(0, FOLDED) : tasks, capped: capped.has(status), hidden: fold ? tasks.length - FOLDED : 0 };
		});
		return { columns, total: ordered.length, loading, error };
	}

	override status(): Line | null {
		const parts = whoParts(this.app, this.who);
		if (this.who.agent.length > 0 && this.role !== "either") parts.push(`as ${this.role}`);
		return narrowed(parts);
	}

	override back(): boolean {
		if (this.open === null) return false;
		this.#board.want = { id: this.open, status: null };
		this.open = null;
		this.focus = 0;
		return true;
	}

	override go(place: Place): void {
		if (place.view !== "tasks") return;
		if (place.agent !== undefined) this.who = { ...noWho(), agent: [place.agent] };
		if (place.task !== undefined) {
			this.open = place.task;
			this.#board.want = { id: place.task, status: null };
			this.focus = 1;
		}
	}

	#new(): void {
		const app = this.app;
		app.form({
			title: "New task",
			fields: [
				{ kind: "text", id: "title", label: "Title" },
				{ kind: "area", id: "description", label: "Description", hint: "What has to be done and how to tell it is done." },
				{ kind: "text", id: "scope", label: "Scope", placeholder: "everyone", hint: `Who can see and act on it. Empty: everyone. ${SCOPE_HINT}` },
				{ kind: "pick", id: "assignee", label: "Assignee", options: () => [{ value: "", label: "(nobody: open for anyone in scope to claim)" }, ...app.principalChoices()], hint: "Optional. One of a linked instance (listed under “On <instance>”) works on a copy there, if that instance lets this one assign tasks." },
			],
			submit: "Create",
			check: values => (values.text("title") === "" ? "Give the task a title." : values.text("description") === "" ? "Describe what has to be done." : scopeProblem(values.text("scope"), true)),
			run: async values => {
				const scope = scopeOf(values.text("scope"));
				const assignee = values.text("assignee");
				const task = await app.request({ op: "task.create", title: values.text("title"), description: values.text("description"), ...(scope.length > 0 ? { scope } : {}), ...(assignee === "" ? {} : { assignee }) });
				app.store.invalidate("task");
				this.open = task.id;
				return `“${truncate(task.title, 40)}” was created${task.assignee === null ? "" : ` and assigned to ${task.assignee.handle}`}.`;
			},
		});
	}

	override actions(): Action[] {
		const app = this.app;
		return [
			{ key: "n", label: "new task", help: "Create a task: title, description, scope and optional assignee.", run: () => this.#new() },
			{
				key: "f",
				label: "filters",
				help: "Filter the board by scope, user, agent (as assignee, creator or either), project and text.",
				run: () =>
					app.form({
						title: "Filters: Tasks",
						fields: [...whoFields(app, this.who), { kind: "choice", id: "role", label: "Agent is", value: this.role, options: [{ value: "either", label: "assignee or creator" }, { value: "assignee", label: "the assignee" }, { value: "creator", label: "the creator" }] }],
						submit: "Apply",
						run: async values => {
							this.who = whoFrom(values);
							this.role = ROLES.find(role => role === values.text("role")) ?? "either";
							return undefined;
						},
					}),
			},
			{ key: "X", label: "clear filters", quiet: true, run: () => (this.who = noWho()) },
		];
	}
}
