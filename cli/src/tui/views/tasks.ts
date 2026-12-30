/** Tasks: a board with one column per status, and the selected task beside it. */
import type { PrincipalInfo, RequestInput, Task, TaskDetail, TaskEvent, TaskLink, TaskStatus } from "@know/protocol";
import { type ActionEvent, type MenuEntry, type Node, span, type ToggleEvent, ui } from "@stencil-hq/tern";
import { count, elapsed, oneLine, when } from "../../format.ts";
import { appliedCount, narrowedBy, Search, whoButtons } from "../../tern/tasks.ts";
import type { Native } from "../../tern/ui.ts";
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

/** The native board's lanes, as the web UI has them: the two open ones are told apart by `Task.ready`. */
const LANES = [
	{ key: "ready", status: "open", label: "Ready", hint: "Open, nothing in the way", tone: "success", empty: "Nothing is waiting to be taken." },
	{ key: "blocked", status: "open", label: "Blocked", hint: "Open, waiting on something", tone: "warning", empty: "Nothing is held up." },
	{ key: "claimed", status: "claimed", label: "Claimed", hint: "Someone is on it", tone: "accent", empty: "Nobody is working on a task." },
	{ key: "done", status: "done", label: "Done", hint: "Finished", tone: "muted", empty: "Nothing has been completed." },
	{ key: "cancelled", status: "cancelled", label: "Cancelled", hint: "Taken off", tone: "error", empty: "Nothing has been cancelled." },
] as const satisfies readonly { key: string; status: TaskStatus; label: string; hint: string; tone: string; empty: string }[];
/** Finished tasks pile up: their lanes can be folded away, and start with the latest few. */
const FINISHED = ["done", "cancelled"] as const satisfies readonly (typeof LANES)[number]["key"][];
type Finished = (typeof FINISHED)[number];
const FINISHED_SHOWN = 15;
const FINISHED_MORE = 30;
const EXCERPT_CHARS = 280;
const STATUS_TONES: Record<TaskStatus, string> = { open: "success", claimed: "accent", done: "muted", cancelled: "error" };
/** What moving a task to a status amounts to, as a card's menu says it. */
const MOVES: Record<TaskStatus, string> = { open: "Open: release it", claimed: "Claimed: claim it for yourself", done: "Done: asks for the result", cancelled: "Cancelled: asks for the reason" };
/** What a card's menu offers besides moving it, by the key of the action it runs. */
const MENU_ACTS = [
	["a", "Assign…"],
	["o", "Add a note…"],
	["i", "Rewrite…"],
	["s", "Replace the scope…"],
	["w", "Wait for another task…"],
	["u", "Stop waiting for a task…"],
	["e", "Replace the areas…"],
	["y", "Copy the id"],
] as const;
const TABS = ["task", "order", "history"] as const;
type Tab = (typeof TABS)[number];
/** How the actions that the native task shows on their own are named there. */
const NAMES: Readonly<Record<string, string>> = { s: "replace scope", y: "copy id", w: "wait for a task", e: "replace areas" };

interface Lane {
	look: (typeof LANES)[number];
	/** Which of the finished lanes it is, if it is one. */
	fin: Finished | undefined;
	tasks: readonly Task[];
	/** Those of `tasks` that are listed: a finished lane starts with the latest few. */
	shown: readonly Task[];
	/** A request for its status came back full: there may be more tasks than these. */
	capped: boolean;
}

/** Why a task cannot be moved to a status, as dropping its card on that column is refused in the web UI; null when it can. */
function refusal(task: Task, to: TaskStatus): string | null {
	// The copy of a task that lives on a linked instance: only its home releases or cancels it.
	if (task.home !== null && (to === "open" || to === "cancelled")) return `Only the instance it lives on ${to === "open" ? "releases" : "cancels"} it.`;
	return to === "done" && task.status !== "claimed" ? "Only a claimed task can be completed." : null;
}

/**
 * The keys of the actions a task in this state takes, as the web UI offers them: nothing changes
 * a finished task but its scope, and the copy of a linked instance's task takes only what is
 * carried home, a note and the result.
 */
function actsFor(task: Task): string {
	if (task.home !== null) return task.status === "claimed" ? "ody" : "y";
	if (task.status === "open") return "mcaoixweusy";
	return task.status === "claimed" ? "mraoidxweusy" : "sy";
}

const MENUS = new Map<string, readonly MenuEntry[]>();

/** A card's menu: where the task can be moved, as dropping it there does, and what else its state takes. One list per kind of task, not per card. */
function menuOf(task: Task): readonly MenuEntry[] {
	const waits = task.blocked_by.length > 0;
	const kind = `${task.status}|${task.home === null}|${waits}`;
	const known = MENUS.get(kind);
	if (known !== undefined) return known;
	const items: MenuEntry[] = [];
	if (task.status === "open" || task.status === "claimed") {
		items.push({ header: "Move to" });
		for (const status of STATUSES) {
			if (status !== task.status) items.push({ id: `to-${status}`, label: MOVES[status], disabled: refusal(task, status) ?? false, danger: status === "cancelled" });
		}
		items.push("-");
	}
	const acts = actsFor(task);
	for (const [key, label] of MENU_ACTS) {
		if (acts.includes(key) && (key !== "u" || waits)) items.push({ id: `do-${key}`, label });
	}
	MENUS.set(kind, items);
	return items;
}

/** What `event.by` did; for `assigned`, to whom. */
function deed(event: TaskEvent): string {
	switch (event.kind) {
		case "created":
			return "created the task";
		case "claimed":
			return "claimed it";
		case "released":
			return "released it";
		case "assigned":
			return event.assignee === null ? "assigned it" : `assigned it to ${event.assignee.handle}`;
		case "handed":
			return event.assignee === null ? "handed it on" : `handed it to ${event.assignee.handle}`;
		case "note":
			return "added a note";
		case "completed":
			return "completed it";
		case "cancelled":
			return "cancelled it";
		case "edited":
			return "rewrote what it asks for";
		case "scope":
			return "changed the scope";
		case "depends":
			return "changed what it waits for";
		case "area":
			return "changed what it touches";
	}
}

/** Who has the task and where they are: on it, connected, or on a linked instance. Null when nobody has it. */
function assigneeText(app: App, task: Task): string | null {
	if (task.assignee === null) return null;
	const assignee = app.people().find(principal => principal.id === task.assignee?.id);
	const owner = app.handleOf(task.assignee.owner ?? null);
	const working = assignee?.sessions.some(session => session.state.task === task.id) === true;
	const where = task.assignee.home !== null ? `on ${app.peerName(task.assignee.home)}, which keeps a copy for it` : working ? "connected and working on this task" : presence(assignee)[0];
	return `${task.assignee.handle}${owner === null ? "" : `, an agent of ${owner}`} · ${where}`;
}

/** What changes a task, each as the request it is or the form that asks for its words. */
function taskOps(view: TasksView, task: Task) {
	const app = view.app;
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
	const unwait = (blocker: string): void => app.act(app.request({ op: "task.depend", id: task.id, remove: [blocker] }).then(done("no longer waits for it")));
	return { done, ask, complete, cancel, claim, release, move, unwait };
}

/** Everything that can be done to a task, as the keys of whichever pane shows it. */
function taskActions(view: TasksView, task: Task | undefined): Action[] {
	const app = view.app;
	if (task === undefined) return [];
	const { done, ask, complete, cancel, claim, release, move, unwait } = taskOps(view, task);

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
					fields: [{ kind: "pick", id: "assignee", label: "Assignee", value: task.assignee?.id ?? "", ...app.recipients() }],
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
					popup: false,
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
						unwait(blocker);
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

	/** Takes what each column lists, and brings the selection to the task it was told to follow. */
	sync(columns: readonly (readonly Task[])[], total: number): void {
		columns.forEach((tasks, at) => this.lists[at]?.set(tasks));
		if (!this.#placed && total > 0) {
			this.#placed = true;
			this.column = Math.max(0, this.lists.findIndex(list => list.items.length > 0));
		}
		const want = this.want;
		if (want === null) return;
		// A task that was just moved is still listed where it was until the lists are answered again: it is followed to where it belongs.
		const at = want.status === null ? this.lists.findIndex(list => list.items.some(task => task.id === want.id)) : STATUSES.indexOf(want.status);
		if (this.lists[at]?.select(want.id) === true) {
			this.column = at;
			this.want = null;
		}
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const board = view.board();
		const people = view.app.people();
		this.sync(board.columns.map(column => column.tasks), board.total);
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
	/** The tab the native task shows, and of which task: another task starts on its first. */
	#tab: { id: string; tab: Tab } = { id: "", tab: "task" };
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
				doc.line([seg(STATUS_LABELS[task.status], task.status === "done" ? st.good : task.status === "cancelled" ? st.dim : st.accent), seg(` · updated ${elapsed(task.updated_at)} ago`, st.dim)]);
				doc.field("Assignee", assigneeText(app, task) ?? (task.status === "open" ? "nobody yet: anyone in its scope can claim it (c)" : "nobody"));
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

	/** The task as the web UI's drawer has it: how it stands, what can be done to it, and its description, order and history behind tabs. */
	native(ctx: Native): Node {
		const view = this.view;
		const app = view.app;
		const detail = this.#task();
		const task = detail?.data;
		const close = ctx.button("Close", () => app.back(), "quiet", "Back to the board (esc)");
		if (detail === null || task === undefined) {
			return ui.col({ gap: "sm" }, close, ui.text(span(detail?.error ?? "Loading…", detail?.error == null ? "muted" : "error")));
		}
		const acts = actsFor(task);
		const actions = taskActions(view, task).filter(action => acts.includes(action.key));
		const pick = (keys: string): Action[] => actions.filter(action => keys.includes(action.key)).map(action => ({ ...action, label: NAMES[action.key] ?? action.label, quiet: false }));
		const live = task.status === "open" || task.status === "claimed";
		const home = task.home === null ? null : app.peerName(task.home);
		const tab = this.#tab.id === task.id ? this.#tab.tab : "task";
		// One primary action: what this task most wants next. Rewriting and cancelling are a step away.
		const main = pick("mcrdaoix").map(action => ({ ...action, label: action.key === "a" && task.assignee !== null ? "reassign" : action.label, quiet: action.key === "i" || action.key === "x" }));
		return ui.col(
			{ gap: "md" },
			ui.row(
				{ key: "marks", gap: "xs", align: "center", wrap: true },
				ui.badge({ tone: STATUS_TONES[task.status] }, task.status),
				task.status === "open" ? ui.badge({ tone: task.ready ? "success" : "warning" }, task.ready ? "ready" : "blocked") : null,
				home === null ? null : ui.badge({ tone: "accent" }, `from ${home}`),
				task.scope.map(selector => ui.badge(selector)),
				ui.spacer({ grow: 1 }),
				close,
			),
			ui.text({ key: "title" }, span(task.title, "title")),
			home === null
				? null
				: ui.card(
					{ key: "home", tone: "accent", head: `Lives on ${home}` },
					ui.text("This task lives on that linked instance and was assigned to a principal of this one: what is here is a copy. Notes and the result, from its assignee or a person here, are carried there; assigning, releasing, cancelling and its scope are decided there."),
				),
			task.status === "open" && !task.ready && task.waiting_for !== null ? ui.card({ key: "wait", tone: "warning", head: "Not ready" }, ui.text(task.waiting_for.text)) : null,
			ui.kv({
				key: "who",
				items: [
					{ k: "Assignee", v: assigneeText(app, task) ?? "nobody yet" },
					{ k: "Created by", v: task.created_by.handle },
					{ k: "Updated", v: `${elapsed(task.updated_at)} ago` },
				],
			}),
			main.length > 0
				? ctx.actions(main, { primary: task.status === "open" ? "c" : "d", target: task.id })
				: ui.text({ key: "inert" }, span(live ? `Nothing can be done to it from here: that is ${home ?? "its home"}'s to do.` : `This task is ${task.status}${home === null ? ": only its scope can still change" : ""}.`, "muted")),
			ui.tabs({
				key: "tabs",
				active: tab,
				items: [
					{ id: "task", label: "Task" },
					{ id: "order", label: `Order · ${task.blocked_by.length + task.blocks.length}` },
					{ id: "history", label: `History · ${task.events.length}` },
				],
				onSelect: event => {
					const next = TABS.find(candidate => candidate === event.item);
					if (next !== undefined) this.#tab = { id: task.id, tab: next };
					ctx.blur();
				},
			}),
			tab === "task" ? this.#about(ctx, task, pick, home) : tab === "order" ? this.#order(ctx, task, pick, home === null && live) : this.#history(ctx, task),
			detail.error === null ? null : ui.text({ key: "error" }, span(detail.error, "error")),
		);
	}

	#about(ctx: Native, task: TaskDetail, pick: (keys: string) => Action[], home: string | null): Node {
		return ui.col(
			{ key: "task", gap: "md" },
			ui.text(span("Description", "muted")),
			ctx.markdown(task.description, `task:${task.id}:description`),
			task.areas.length === 0
				? null
				: ui.row(
					{ gap: "xs", align: "center", wrap: true },
					ui.text(span("Touches", "muted")),
					task.areas.map(area => ui.badge({ title: "No other task with this label is worked on at the same time" }, area)),
				),
			ui.rule(),
			ui.row({ gap: "xs", align: "center", wrap: true }, ui.text(span("Scope", "muted")), task.scope.map(selector => ui.badge(selector))),
			ui.text(
				span(
					home === null
						? "Only the principals in the scope, its creator and people can see this task; to everyone else it does not exist. An assignee of a linked instance sees a copy on its own instance, whatever the scope."
						: "Here only its assignee and people see it.",
					"muted",
				),
			),
			ctx.actions(pick("s")),
			ui.rule(),
			ui.kv({
				items: [
					{ k: "Created", v: when(task.created_at) },
					{ k: "Updated", v: when(task.updated_at) },
					{ k: "Id", v: [span(task.id, "mono")] },
				],
			}),
			ctx.actions(pick("y")),
		);
	}

	/** What the task waits for and what waits on it; its creator, and any person, may change both while it is not finished. */
	#order(ctx: Native, task: TaskDetail, pick: (keys: string) => Action[], editable: boolean): Node {
		const view = this.view;
		const links = (tasks: readonly TaskLink[], empty: string, blockers: boolean): Node =>
			tasks.length === 0
				? ui.text(span(empty, "muted"))
				: ui.col(
					{ gap: "xs" },
					tasks.map(link =>
						ui.row(
							{ gap: "sm", align: "center", wrap: true },
							view.link(ctx, link),
							ui.text(span(`(${link.status}${blockers && link.status === "cancelled" ? ", which never becomes done: take it off to unblock this task" : ""})`, "muted")),
							blockers && editable ? ctx.button("Stop waiting", () => taskOps(view, task).unwait(link.id), "quiet", "Take it off, so this task can go ahead without it") : null,
						),
					),
				);
		const held = task.waiting_for?.areas ?? [];
		return ui.col(
			{ key: "order", gap: "md" },
			ui.text(span("Waits for", "strong")),
			links(task.blocked_by, "Nothing is in the way.", true),
			held.length === 0
				? null
				: ui.col(
					{ gap: "xs" },
					ui.text(span("Areas held elsewhere", "strong")),
					held.map(({ area, held_by }) => ui.row({ gap: "sm", align: "center", wrap: true }, ui.badge(area), ui.text(span("held by", "muted")), view.link(ctx, held_by))),
				),
			ui.text(span("Waited for by", "strong")),
			links(task.blocks, "Nothing waits for this.", false),
			editable ? ui.rule() : null,
			editable
				? ui.text(
					span(
						"A task is ready when every task it waits for is done and no claimed task holds one of its areas. An area is a free label for what the work touches, e.g. daemon/peers; labels are flat, so daemon and daemon/peers are unrelated, and there are no wildcards.",
						"muted",
					),
				)
				: null,
			ctx.actions(pick("we")),
		);
	}

	#history(ctx: Native, task: TaskDetail): Node {
		return ui.col(
			{ key: "history", gap: "md" },
			task.events.map((event, at) =>
				ui.col(
					{ gap: "xs" },
					ui.text({ title: when(event.at) }, span(event.by.handle, "strong"), span(` ${deed(event)} · ${elapsed(event.at)} ago`, "muted")),
					// Events have no id, and are only ever added at the end: where one stands names it.
					event.body === null ? null : ctx.markdown(event.body, `task:${task.id}:event:${at}`),
				),
			),
		);
	}
}

export class TasksView extends View {
	who: Who = noWho();
	role: Role = "either";
	folded = true;
	open: string | null = null;
	/** Only open tasks that can be started now: the blocked ones are left out of the answer. */
	ready = false;
	/** How many tasks each finished lane of the native board lists while it is folded. */
	readonly #limits: Record<Finished, number> = { done: FINISHED_SHOWN, cancelled: FINISHED_SHOWN };
	/** The finished lanes of the native board that are folded away. */
	#collapsed = new Set<Finished>(["cancelled"]);
	/** What the native board showed last: the task a card's event is about is found here. */
	#shown: readonly Task[] = [];
	#cursor: string | undefined;
	readonly #search = new Search(
		"tasks-search",
		"Search titles and descriptions",
		() => this.who.q,
		text => {
			this.who = { ...this.who, q: text };
		},
	);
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

	/** One `task.list` per status (two when an agent is matched either way), merged, most recently updated first. */
	tasks(): { ordered: Task[]; capped: Set<TaskStatus>; loading: boolean; error: string | null } {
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
				// Only the open column changes: `ready` asks for the open tasks that can be started now.
				const req: TaskListRequest = { ...base, ...by, status: this.ready && status === "open" ? "ready" : status };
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
		return { ordered, capped, loading, error };
	}

	/** The board's columns: a task goes in the column of its own status. */
	board(): { columns: Column[]; total: number; loading: boolean; error: string | null } {
		const { ordered, capped, loading, error } = this.tasks();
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
		if (this.ready) parts.push("ready work only");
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
		if (place.agent !== undefined) {
			this.#search.drop();
			this.who = { ...noWho(), agent: [place.agent] };
		}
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
			popup: true,
			fields: [
				{ kind: "text", id: "title", label: "Title" },
				{ kind: "area", id: "description", label: "Description", hint: "What has to be done and how to tell it is done." },
				{ kind: "text", id: "scope", label: "Scope", placeholder: "everyone", hint: `Who can see and act on it. Empty: everyone. ${SCOPE_HINT}` },
				{ kind: "pick", id: "assignee", label: "Assignee", ...app.recipients("optional"), hint: "Optional. One of a linked instance (listed under “On <instance>”) works on a copy there, if that instance lets this one assign tasks." },
			],
			submit: "Create",
			check: values => (values.text("title") === "" ? "Give the task a title." : values.text("description") === "" ? "Describe what has to be done." : scopeProblem(values.text("scope"), true)),
			run: async values => {
				const scope = scopeOf(values.text("scope"));
				const assignee = values.text("assignee");
				const task = await app.request({ op: "task.create", title: values.text("title"), description: values.text("description"), ...(scope.length > 0 ? { scope } : {}), ...(assignee === "" ? {} : { assignee }) });
				app.store.invalidate("task");
				this.go({ view: "tasks", task: task.id });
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
						fields: [
							...whoFields(app, this.who),
							{ kind: "choice", id: "role", label: "Agent is", value: this.role, options: [{ value: "either", label: "assignee or creator" }, { value: "assignee", label: "the assignee" }, { value: "creator", label: "the creator" }] },
							{ kind: "toggle", id: "ready", label: "Ready work only", value: this.ready, hint: "Open, every task it waits for done, no area held by a claimed task." },
						],
						submit: "Apply",
						run: async values => {
							this.who = whoFrom(values);
							this.role = ROLES.find(role => role === values.text("role")) ?? "either";
							this.ready = values.on("ready");
							this.#search.drop();
							return undefined;
						},
					}),
			},
			{ key: "X", label: "clear filters", quiet: true, run: () => this.#clear() },
		];
	}

	#clear(): void {
		this.#search.drop();
		this.who = noWho();
		this.role = "either";
		this.ready = false;
	}

	override remember(): unknown {
		return { collapsed: [...this.#collapsed] };
	}

	override restore(state: unknown): void {
		if (typeof state !== "object" || state === null || !("collapsed" in state) || !Array.isArray(state.collapsed)) return;
		const kept: readonly unknown[] = state.collapsed;
		this.#collapsed = new Set(FINISHED.filter(key => kept.includes(key)));
	}

	/** A task named from another, as the way to it. */
	link(ctx: Native, link: TaskLink): Node {
		return ctx.button(link.title ?? link.id.slice(0, 8), () => this.app.go({ view: "tasks", task: link.id }), "quiet", "Open that task");
	}

	/** The task a native event is about: a card's id, and that of whatever is inside it, holds the task's. */
	#taskOf(id: string | undefined): Task | undefined {
		if (id === undefined) return undefined;
		const parts = id.split(".");
		return this.#shown.find(task => parts.includes(task.id));
	}

	// One handler of each kind for every card: what it is about is read from the event.
	readonly #openCard = (event: ActionEvent): void => {
		const task = this.#taskOf(event.id);
		if (task !== undefined) this.app.go({ view: "tasks", task: task.id });
	};

	readonly #cardAct = (event: ActionEvent): void => {
		const task = this.#taskOf(event.id);
		if (task === undefined) return;
		const to = STATUSES.find(status => event.act === `to-${status}`);
		if (to !== undefined) taskOps(this, task).move(to);
		else taskActions(this, task).find(action => event.act === `do-${action.key}`)?.run();
		this.app.redraw();
	};

	readonly #cardActs: Readonly<Record<string, (event: ActionEvent) => void>> = Object.fromEntries(
		[...STATUSES.map(status => `to-${status}`), ...MENU_ACTS.map(([key]) => `do-${key}`)].map(act => [act, this.#cardAct]),
	);

	/** A card was dropped on a lane: what the web UI does when one is dropped on a column. */
	#drop(event: ActionEvent, to: TaskStatus): void {
		const task = this.#taskOf(event.item);
		// Ready and Blocked are both the open status: which of the two a task is in is the daemon's to say.
		if (task !== undefined && task.status !== to) {
			const why = refusal(task, to);
			if (why === null) taskOps(this, task).move(to);
			else this.app.fail(why);
		}
		this.app.redraw();
	}

	#card(ctx: Native, task: Task, people: readonly PrincipalInfo[], cursor: Task | undefined): Node {
		const menu = menuOf(task);
		const wait = task.waiting_for;
		const info = task.status === "claimed" && task.assignee !== null ? people.find(principal => principal.id === task.assignee?.id) : undefined;
		return ui.card(
			{
				key: task.id,
				head: [span(task.title, "strong")],
				end: ui.menu({ items: menu, size: "sm", trigger: "quiet", align: "end", title: "Move the task or change it", aria: "Move the task or change it", onAction: this.#cardActs }),
				selected: task.id === (cursor?.id ?? this.open),
				// The same menu on a right click.
				actions: { menu },
				onClick: this.#openCard,
				onAction: this.#cardActs,
			},
			task.home === null ? null : ui.badge({ key: "home", tone: "accent", title: "The copy of a task that lives on that linked instance, assigned to a principal of this one" }, `from ${this.app.peerName(task.home)}`),
			wait === null
				? null
				: ui.col(
					{ key: "waits", gap: "xs" },
					wait.tasks.map(link =>
						ui.row(
							{ gap: "xs", align: "center", wrap: true },
							ui.text(span("waits for", "warning")),
							this.link(ctx, link),
							ui.text(span(`(${link.status}${link.status === "cancelled" ? ", so it has to be taken off before this can start" : ""})`, "muted")),
						),
					),
					wait.areas.map(({ area, held_by }) => ui.row({ gap: "xs", align: "center", wrap: true }, ui.text(span(area, "strong warning"), span(" is held by", "warning")), this.link(ctx, held_by))),
				),
			task.description.trim() === "" ? null : ui.text({ key: "what", lines: 2 }, span(oneLine(task.description, EXCERPT_CHARS), "muted")),
			task.areas.length === 0 ? null : ui.row({ key: "areas", gap: "xs", wrap: true }, task.areas.map(area => ui.badge({ title: "No other task with this label is worked on at the same time" }, area))),
			ui.text({ key: "who" }, span("for ", "muted"), task.assignee === null ? span("nobody yet", "muted") : span(task.assignee.handle, "strong"), span(" by ", "muted"), span(task.created_by.handle, "strong")),
			info === undefined ? null : ctx.line([info.sessions.some(session => session.state.task === task.id) ? seg("● working on this task", st.good) : presence(info)]),
			ui.row(
				{ key: "foot", gap: "xs", align: "center", justify: "between", wrap: true },
				ui.row({ gap: "xs", wrap: true }, task.scope.map(selector => ui.badge(selector))),
				ui.text({ title: when(task.updated_at) }, span(`${elapsed(task.updated_at)} ago`, "muted")),
			),
		);
	}

	#lane(ctx: Native, lane: Lane, people: readonly PrincipalInfo[], cursor: Task | undefined, loading: boolean): Node {
		const { look, fin } = lane;
		const collapsed = fin !== undefined && this.#collapsed.has(fin);
		const hidden = lane.tasks.length - lane.shown.length;
		return ui.section(
			{
				key: look.key,
				head: ui.row(
					{ gap: "sm", align: "center" },
					ui.text({ title: look.hint }, span(look.label, "strong")),
					ui.badge({ tone: look.tone, title: lane.capped ? `Only the latest ${COLUMN_LIMIT} are known` : look.hint }, `${lane.tasks.length}${lane.capped ? "+" : ""}`),
				),
				grow: collapsed ? 0 : 1,
				basis: collapsed ? 0.12 : 0.2,
				min: { w: collapsed ? "15ch" : "26ch" },
				...(fin === undefined
					? {}
					: {
						collapsible: true,
						collapsed,
						onToggle: (event: ToggleEvent) => {
							if (event.collapsed ?? !collapsed) this.#collapsed.add(fin);
							else this.#collapsed.delete(fin);
							this.app.redraw();
						},
					}),
				// Dropping a card on a lane asks for the lane's status. The SDK's types do not know `drag` and `drop` yet.
				...{ drop: "move" },
				onAction: { move: event => this.#drop(event, look.status) },
			},
			this.ready && look.key === "blocked"
				? ui.text({ key: "note" }, span("The ready filter leaves blocked tasks out.", "muted"))
				: lane.shown.length === 0
					? ui.text({ key: "none" }, span(loading ? "Loading…" : look.empty, "muted"))
					: null,
			// Only a task that is not finished can be carried to another lane.
			ui.scroll(
				{ key: "cards", gap: "sm", max: { h: `${Math.max(10, ctx.rows - 17)}lines` }, ...(fin === undefined ? { drag: "reorder" } : {}) },
				lane.shown.map(task => this.#card(ctx, task, people, cursor)),
			),
			hidden > 0 && fin !== undefined
				? ctx.button(
					`Show ${Math.min(hidden, FINISHED_MORE)} more of ${hidden}`,
					() => {
						this.#limits[fin] += FINISHED_MORE;
					},
					"quiet",
				)
				: null,
		);
	}

	/** The board as the web UI has it: a lane per state, a card per task, and the open task beside it. */
	native(ctx: Native): Node {
		const app = this.app;
		const { ordered, capped, loading, error } = this.tasks();
		this.#shown = ordered;
		const lanes = LANES.map((look): Lane => {
			const tasks = ordered.filter(task => task.status === look.status && (look.status !== "open" || task.ready === (look.key === "ready")));
			const fin = FINISHED.find(key => key === look.key);
			// The task that is open is listed in its lane however far down it is.
			const limit = fin === undefined || !this.folded ? tasks.length : Math.max(this.#limits[fin], tasks.findIndex(task => task.id === this.open) + 1);
			return { look, fin, tasks, shown: limit < tasks.length ? tasks.slice(0, limit) : tasks, capped: capped.has(look.status) };
		});
		// The keys move through what the lanes list: Ready then Blocked under open, and nothing of a lane that is folded away.
		this.#board.sync(
			STATUSES.map(status => lanes.flatMap(lane => (lane.look.status === status && !(lane.fin !== undefined && this.#collapsed.has(lane.fin)) ? lane.shown : []))),
			ordered.length,
		);
		const applied = appliedCount(this.who) + (this.ready ? 1 : 0);
		const more = [...(this.ready ? ["ready work only"] : []), ...(this.who.agent.length > 0 && this.role !== "either" ? [`as ${this.role}`] : [])];
		const people = app.people();
		const cursor = this.focus === 0 ? this.#board.selected : undefined;
		if (cursor && cursor.id !== this.#cursor) ctx.reveal(cursor.id);
		this.#cursor = cursor?.id;
		const board =
			ordered.length > 0
				? ui.row(
					{ key: "board", gap: "md", align: "start", wrap: true },
					lanes.map(lane => this.#lane(ctx, lane, people, cursor, loading)),
				)
				: loading
					? ui.text({ key: "board" }, span("Loading…", "muted"))
					: error !== null
						? ui.empty({ key: "board", title: "The board could not be read", text: error })
						: applied > 0
							? ui.empty({ key: "board", title: "No tasks match these filters." }, ctx.button("Clear the filters", () => this.#clear()))
							: ui.empty(
								{
									key: "board",
									title: "There are no tasks yet",
									text: "A task is a piece of work handed from one agent or person to another: someone creates it, a principal in its scope claims it or is assigned it, reports on it with notes, and completes it with a result. The board shows each task as a card in the lane of its state. Create the first one, or have an agent delegate work with /delegate.",
								},
								ctx.button("Create the first one", () => this.#new()),
							);
		const top = [
			ui.row(
				{ key: "head", gap: "sm", align: "center", justify: "between", wrap: true },
				ui.text(span(ordered.length > 0 ? `${lanes[0]?.tasks.length ?? 0} ready of ${count(ordered.length, "task")}` : "", "muted")),
				ctx.button("New task", () => this.#new(), "primary", "Create a task: title, description, scope and optional assignee (n)"),
			),
			ui.row(
				{ key: "bar", gap: "sm", align: "center", wrap: true },
				ui.col({ grow: 1, min: { w: "24ch" } }, this.#search.node(ctx)),
				ui.button(
					{
						size: "sm",
						on: this.ready,
						title: "Open, every task it waits for done, no area held by a claimed task",
						onClick: () => {
							this.ready = !this.ready;
							ctx.blur();
						},
					},
					"Ready work only",
				),
				whoButtons(
					ctx,
					() => this.who,
					next => {
						this.who = next;
					},
				),
				this.who.agent.length === 0
					? null
					: [
						ui.text(span("Agent is the", "muted")),
						ui.tabs({
							variant: "segmented",
							active: this.role,
							items: ROLES.map(role => ({ id: role, label: role })),
							title: this.role === "either" ? "Tasks it created and tasks assigned to it." : `Tasks where it is the ${this.role}.`,
							onSelect: event => {
								this.role = ROLES.find(role => role === event.item) ?? "either";
								ctx.blur();
							},
						}),
					],
			),
			narrowedBy(ctx, this.who, more, applied, () => this.#clear()),
			error === null || ordered.length === 0 ? null : ui.text({ key: "error" }, span(error, "error")),
		];
		if (this.open === null) return ui.col({ gap: "md" }, top, board);
		return ui.col(
			{ gap: "md" },
			top,
			ctx.panes(
				[
					{ title: `Board: ${count(ordered.length, "task")}`, body: board, grow: 3 },
					{ title: "Task", body: this.#detail.native(ctx), grow: 2 },
				],
				this,
			),
		);
	}
}
