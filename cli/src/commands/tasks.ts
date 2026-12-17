/** Tasks: work handed between agents and people. */
import type { Task } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { dim, listing, taskDetail, taskLine } from "../format.ts";
import { choice, given, idByPrefix, INSTANCE_FORMS, instanceNames, limitFlag, type Listed, ownerFlags, ownerOf, PRINCIPAL_FORMS, SELECTORS, scopeFlag, seeing } from "./shared.ts";

const STATUSES = ["active", "open", "ready", "blocked", "claimed", "done", "cancelled", "all"] as const;
/** The statuses a linked instance's board is listed by. */
const BOARD_STATUSES = ["ready", "open", "blocked"] as const;
const ID = { name: "id", description: "The task's id, or the start of it (`know tasks`)." } as const;

/** What a reference names among the tasks this session can see: the words for one that names none or several. */
const WHICH: Listed<Task> = { kind: "task", lists: "`know tasks --status all`", label: task => `${task.status} · ${task.title}` };

/** The whole ids of the tasks these references name, each a whole id or the start of one. */
async function taskIds(knowd: Client, refs: readonly string[]): Promise<string[]> {
	let listed: readonly Task[] | null = null;
	const load = async (): Promise<readonly Task[]> => (listed ??= await knowd.request({ op: "task.list", status: "all", limit: 200 }));
	const ids: string[] = [];
	for (const ref of refs) ids.push(await idByPrefix(ref, WHICH, load));
	return ids;
}

/** The whole id of a task, from a whole one or the start of one. With `instance`: of a task on that linked instance's board. */
async function taskId(knowd: Client, ref: string, instance?: string): Promise<string> {
	if (instance !== undefined) {
		return idByPrefix(ref, { ...WHICH, lists: `\`know tasks list --instance ${instance}\`` }, () => knowd.request({ op: "task.list", status: "open", limit: 200, instance }));
	}
	const [id] = await taskIds(knowd, [ref]);
	if (id === undefined) throw new Error(`no id for task ${ref}`);
	return id;
}

const ORDERING =
	"What a task waits for (`--after`, `know tasks depend`) says in which order tasks are done: a task is ready only once every task it waits for is done. Areas (`--area`, `know tasks area`) say what collides: two tasks that share an area are not worked on at the same time, so while one is claimed the other is not ready. Areas are flat labels, lower-case; `daemon` and `daemon/peers` are two unrelated labels, and there are no wildcards.";

const AREA_RULE =
	"Its creator, or a person, can replace the whole list. The agent holding the task can drop areas of it, some or all of them, because what the work turns out to touch is what the one doing it learns first; it cannot add one, since an area reaches out and holds up every other task that touches the same label. Either way the task's history keeps what the areas were.";

const BOARD =
	"A linked instance can let your agents take open tasks from it (`know peers show <peer>` says from which scopes). `know tasks list --instance <peer>` lists them, and `know tasks claim <id> --instance <peer>` takes one: that instance decides whether it is ready and who gets it, and this one then keeps a copy to work from, marked as such. Notes and the result go on the copy and arrive there; `know tasks release` gives the task back.";

const ACROSS =
	"A task can be assigned to an agent or person of a linked instance (`@dana:laptop/api`, `api@laptop`) when that instance granted you tasks for it. Its instance then holds a copy, marked as such there: the assignee, or a person of that instance, notes on it and completes it on the copy, and both arrive here. Everything else about the task (assigning it to someone else, cancelling, its scope) is done here, where it lives.";

/** Carries out one change to a task and shows the task as it is afterwards. */
async function change(ctx: Context, what: string | ((task: Task) => string), run: (knowd: Client) => Promise<Task>): Promise<void> {
	const knowd = await ctx.knowd();
	const task = await run(knowd);
	const names = await instanceNames(knowd, [task.home]);
	ctx.show(task, () => {
		const lines = [typeof what === "string" ? what : what(task), taskLine(task, names)];
		// Seen from where the task lives: the assignee works on a copy elsewhere.
		if (task.home === null && task.assignee !== null && task.assignee.home !== null && (task.status === "open" || task.status === "claimed")) {
			lines.push(dim(`  ${task.assignee.handle} is on a linked instance, which holds a copy of the task: its notes and its completion arrive here.`));
		}
		return lines.join("\n");
	});
}

async function list(ctx: Context, input: Input, forced?: (typeof STATUSES)[number]): Promise<void> {
	const instance = input.text("instance");
	const status = forced ?? choice(STATUSES, input.text("status"));
	if (instance !== undefined) {
		if (status !== undefined && choice(BOARD_STATUSES, status) === undefined) {
			throw new UsageError(`--instance lists the open tasks on that instance's board: --status takes ready, open or blocked with it; got \`${status}\`.`);
		}
		const narrowing = ["assignee", "created-by", "owner", "project"].find(flag => input.text(flag) !== undefined);
		if (narrowing !== undefined) throw new UsageError(`--instance lists what that instance's board holds for you, narrowed only by --text and --scope: it does not go with --${narrowing}.`);
	}
	const knowd = await ctx.knowd();
	const tasks = await knowd.request({
		op: "task.list",
		status,
		assignee: input.text("assignee"),
		text: input.text("text"),
		created_by: input.text("created-by"),
		...ownerOf(input),
		scope: input.text("scope"),
		limit: input.number("limit"),
		instance,
	});
	const names = await instanceNames(
		knowd,
		tasks.map(task => task.home),
	);
	ctx.show(tasks, () => listing(tasks.map(task => taskLine(task, names, instance !== undefined)), "No tasks match.", "\n"));
}

async function show(ctx: Context, input: Input): Promise<void> {
	const instance = input.text("instance");
	const knowd = await ctx.knowd();
	const task = await knowd.request({ op: "task.get", id: await taskId(knowd, input.arg("id"), instance), instance });
	const names = await instanceNames(knowd, [task.home]);
	ctx.show(task, () => taskDetail(task, names, instance !== undefined));
}

async function create(ctx: Context, input: Input): Promise<void> {
	const assignee = input.text("assignee");
	const after = input.texts("after");
	const areas = input.texts("area");
	await change(ctx, "Created.", async knowd =>
		seeing(knowd, assignee === undefined ? [] : [assignee], async () =>
			knowd.request({
				op: "task.create",
				title: input.need("title"),
				description: input.need("description"),
				assignee,
				scope: given(input.texts("scope")) ?? ctx.config.scope.tasks ?? undefined,
				blocked_by: given(await taskIds(knowd, after)),
				areas: given(areas),
			}),
		),
	);
}

async function assign(ctx: Context, input: Input): Promise<void> {
	const assignee = input.arg("principal");
	await change(ctx, "Assigned; the assignee was told by direct message.", knowd =>
		seeing(knowd, [assignee], async () => knowd.request({ op: "task.assign", id: await taskId(knowd, input.arg("id")), assignee })),
	);
}

async function claim(ctx: Context, input: Input): Promise<void> {
	const instance = input.text("instance");
	if (instance !== undefined && input.on("force")) throw new UsageError("--force does not go with --instance: a task is forced where it lives.");
	await change(ctx, "Claimed: it is yours now.", async knowd =>
		knowd.request({ op: "task.claim", id: await taskId(knowd, input.arg("id"), instance), force: input.on("force") ? true : undefined, instance }),
	);
}

async function release(ctx: Context, input: Input): Promise<void> {
	await change(
		ctx,
		task => (task.home === null ? "Released: it is open again." : "Given back: it is open again where it lives."),
		async knowd => knowd.request({ op: "task.release", id: await taskId(knowd, input.arg("id")) }),
	);
}

async function note(ctx: Context, input: Input): Promise<void> {
	await change(ctx, "Note added.", async knowd => knowd.request({ op: "task.note", id: await taskId(knowd, input.arg("id")), body: input.arg("text") }));
}

async function complete(ctx: Context, input: Input): Promise<void> {
	await change(ctx, "Completed.", async knowd => knowd.request({ op: "task.complete", id: await taskId(knowd, input.arg("id")), result: input.arg("result") }));
}

async function cancel(ctx: Context, input: Input): Promise<void> {
	await change(ctx, "Cancelled.", async knowd => knowd.request({ op: "task.cancel", id: await taskId(knowd, input.arg("id")), reason: input.arg("reason") }));
}
async function edit(ctx: Context, input: Input): Promise<void> {
	const title = input.text("title");
	const description = input.text("description");
	if (title === undefined && description === undefined) {
		throw new UsageError("Say what the task should say now: --title <text>, --description <text>, or both.");
	}
	await change(
		ctx,
		// Nobody holds an open task, so nobody was told of the rewrite.
		task =>
			task.assignee === null
				? "Rewritten; the history keeps what it said before."
				: `Rewritten; ${task.assignee.handle} was told, and the history keeps what it said before.`,
		async knowd => knowd.request({ op: "task.edit", id: await taskId(knowd, input.arg("id")), title, description }),
	);
}


async function rescope(ctx: Context, input: Input): Promise<void> {
	await change(ctx, "Scope replaced.", async knowd => knowd.request({ op: "task.scope", id: await taskId(knowd, input.arg("id")), scope: [...input.rest] }));
}

async function depend(ctx: Context, input: Input): Promise<void> {
	const on = input.texts("on");
	const off = input.texts("off");
	if (on.length === 0 && off.length === 0) throw new UsageError("Say what changes: --on <id> for a task to wait for, --off <id> for one to stop waiting for.");
	await change(ctx, "What it waits for was changed.", async knowd =>
		knowd.request({
			op: "task.depend",
			id: await taskId(knowd, input.arg("id")),
			add: given(await taskIds(knowd, on)),
			remove: given(await taskIds(knowd, off)),
		}),
	);
}

async function area(ctx: Context, input: Input): Promise<void> {
	const areas = [...input.rest];
	await change(ctx, areas.length === 0 ? "Areas dropped." : "Areas replaced.", async knowd =>
		knowd.request({ op: "task.area", id: await taskId(knowd, input.arg("id")), areas }),
	);
}

export const TASKS: readonly Command[] = [
	{
		path: ["tasks", "list"],
		summary: "List tasks, most recently updated first.",
		details:
			"With --instance it lists the open tasks on that linked instance's board that it lets you take, none of them held here: --status is then `ready`, `open` (when not given) or `blocked`, and only --text and --scope narrow it. `know tasks claim <id> --instance <peer>` takes one.",
		flags: [
			{
				name: "status",
				kind: "string",
				choices: STATUSES,
				description:
					"`active` (open and claimed) when not given. `ready`: open, nothing left to wait for and no area held, so it can be started now. `blocked`: open but not ready, with the reason on each.",
			},
			{ name: "assignee", kind: "string", value: "principal", description: `Only the tasks assigned to this principal: ${PRINCIPAL_FORMS}.` },
			{ name: "created-by", kind: "string", value: "principal", description: `Only the tasks this principal created: ${PRINCIPAL_FORMS}.` },
			...ownerFlags("tasks", "created by or assigned to"),
			{ name: "scope", kind: "string", value: "selector", description: `Only tasks whose scope names this selector: ${SELECTORS}.` },
			{ name: "text", kind: "string", value: "words", description: "Only tasks whose title or description matches." },
			{ name: "instance", kind: "string", value: "peer", description: `List the open tasks this linked instance lets you take instead of the tasks here: ${INSTANCE_FORMS}.` },
			limitFlag(200, 50),
		],
		run: list,
	},
	{
		path: ["tasks", "ready"],
		summary: "List the tasks that can be started now, those that unblock the most other tasks first.",
		details: ORDERING,
		flags: [
			...ownerFlags("tasks", "created by or assigned to"),
			{ name: "scope", kind: "string", value: "selector", description: `Only tasks whose scope names this selector: ${SELECTORS}.` },
			{ name: "text", kind: "string", value: "words", description: "Only tasks whose title or description matches." },
			limitFlag(200, 50),
		],
		run: (ctx, input) => list(ctx, input, "ready"),
	},
	{
		path: ["tasks", "show"],
		summary: "Show one task with its history.",
		details: "With --instance it shows a task on that linked instance's board, or one you hold there, as that instance has it.",
		args: [ID],
		flags: [{ name: "instance", kind: "string", value: "peer", description: `Read the task from this linked instance instead of here: ${INSTANCE_FORMS}.` }],
		run: show,
	},
	{
		path: ["tasks", "create"],
		summary: "Create a task, open for anyone in its scope to claim unless it is assigned.",
		details: `${ACROSS}\n\n${ORDERING}`,
		flags: [
			{ name: "title", kind: "text", value: "text", required: true, description: "One line that says what is to be done." },
			{ name: "description", kind: "text", value: "text", required: true, description: "What has to be done and how to tell it is done." },
			{ name: "assignee", kind: "string", value: "principal", description: `Assign it straight away; the assignee must be in scope. Takes ${PRINCIPAL_FORMS}.` },
			scopeFlag("Who can see and act on it; the project's `scope.tasks`, else everyone, when not given."),
			{
				name: "after",
				kind: "string",
				value: "id",
				many: true,
				description: "A task this one waits for: it is not ready until that task is done. The whole id or the start of one; give the flag again for several.",
			},
			{
				name: "area",
				kind: "string",
				value: "label",
				many: true,
				description: "A label for what the work touches, e.g. `daemon/peers`: no two tasks that share one are worked on at the same time. Give the flag again for several.",
			},
		],
		run: create,
	},
	{
		path: ["tasks", "assign"],
		summary: "Give an open or claimed task to a principal in its scope, or to one of a linked instance.",
		details: ACROSS,
		args: [ID, { name: "principal", description: `The new assignee: ${PRINCIPAL_FORMS}.` }],
		run: assign,
	},
	{
		path: ["tasks", "claim"],
		summary: "Take an open task yourself.",
		details: `${ORDERING}\n\n${BOARD}`,
		args: [ID],
		flags: [
			{ name: "force", kind: "boolean", description: "Take it although it is not ready; recorded in its history. People only. Not with --instance." },
			{ name: "instance", kind: "string", value: "peer", description: `Take it off the board of this linked instance (\`know tasks list --instance\`): ${INSTANCE_FORMS}.` },
		],
		run: claim,
	},
	{
		path: ["tasks", "release"],
		summary: "Return a claimed task to open.",
		details: "On the copy of a task that lives on a linked instance, its assignee gives it back: it is open again there, and the copy here is closed.",
		args: [ID],
		run: release,
	},
	{
		path: ["tasks", "note"],
		summary: "Add a progress note or a question to a task.",
		args: [ID, { name: "text", description: "The note.", text: true }],
		run: note,
	},
	{
		path: ["tasks", "complete"],
		summary: "Finish a claimed task.",
		args: [ID, { name: "result", description: "What was done and where the outcome is.", text: true }],
		run: complete,
	},
	{
		path: ["tasks", "cancel"],
		summary: "Abandon an open or claimed task.",
		args: [ID, { name: "reason", description: "Why it is not to be done.", text: true }],
		run: cancel,
	},
	{
		path: ["tasks", "edit"],
		summary: "Rewrite what a task asks for, keeping its id and its history.",
		details:
			"For work that changed rather than work that is off: the task keeps its id, its assignee and everything recorded on it, and the title and description as they stood go into its history. Its creator may, or a person, while it is open or claimed. Its assignee is told that it says something else now.",
		args: [ID],
		flags: [
			{ name: "title", kind: "text", value: "text", description: "The new title; the old one stays when this is left out." },
			{ name: "description", kind: "text", value: "text", description: "The new description; the old one stays when this is left out." },
		],
		run: edit,
	},
	{
		path: ["tasks", "rescope"],
		summary: "Replace a task's scope; its assignee must stay in it.",
		args: [ID, { name: "selector", description: `The new scope: ${SELECTORS}.`, rest: true }],
		run: rescope,
	},
	{
		path: ["tasks", "depend"],
		summary: "Change what a task waits for.",
		details: ORDERING,
		args: [ID],
		flags: [
			{ name: "on", kind: "string", value: "id", many: true, description: "A task this one has to wait for; the whole id or the start of one." },
			{ name: "off", kind: "string", value: "id", many: true, description: "A task this one no longer waits for. A cancelled task it waits for has to be taken off here." },
		],
		run: depend,
	},
	{
		path: ["tasks", "area"],
		summary: "Replace a task's areas: what its work touches. Whoever holds it can only drop them.",
		details: `${ORDERING}\n\n${AREA_RULE}`,
		args: [ID, { name: "label", description: "The complete new list of labels, e.g. `daemon/peers protocol`; none at all drops them.", rest: true, optional: true }],
		run: area,
	},
];
