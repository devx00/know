/** Tasks: work handed between agents and people. */
import type { Task } from "@know/protocol";
import type { Command, Input } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { dim, listing, taskDetail, taskLine } from "../format.ts";
import { choice, given, idByPrefix, instanceNames, limitFlag, type Listed, ownerFlags, ownerOf, PRINCIPAL_FORMS, SELECTORS, scopeFlag, seeing } from "./shared.ts";

const STATUSES = ["active", "open", "claimed", "done", "cancelled", "all"] as const;
const ID = { name: "id", description: "The task's id, or the start of it (`know tasks`)." } as const;

/** What a reference names among the tasks this session can see: the words for one that names none or several. */
const WHICH: Listed<Task> = { kind: "task", lists: "`know tasks --status all`", label: task => `${task.status} · ${task.title}` };

/** The whole id of a task, from a whole one or the start of one. */
function taskId(knowd: Client, ref: string): Promise<string> {
	return idByPrefix(ref, WHICH, () => knowd.request({ op: "task.list", status: "all", limit: 200 }));
}

const ACROSS =
	"A task can be assigned to an agent or person of a linked instance (`@dana:laptop/accounts`, `accounts@laptop`) when that instance granted you tasks for it. Its instance then holds a copy, marked as such there: the assignee, or a person of that instance, notes on it and completes it on the copy, and both arrive here. Everything else about the task (assigning it to someone else, cancelling, its scope) is done here, where it lives.";

/** Carries out one change to a task and shows the task as it is afterwards. */
async function change(ctx: Context, what: string, run: (knowd: Client) => Promise<Task>): Promise<void> {
	const knowd = await ctx.knowd();
	const task = await run(knowd);
	const names = await instanceNames(knowd, [task.home]);
	ctx.show(task, () => {
		const lines = [what, taskLine(task, names)];
		// Seen from where the task lives: the assignee works on a copy elsewhere.
		if (task.home === null && task.assignee !== null && task.assignee.home !== null && (task.status === "open" || task.status === "claimed")) {
			lines.push(dim(`  ${task.assignee.handle} is on a linked instance, which holds a copy of the task: its notes and its completion arrive here.`));
		}
		return lines.join("\n");
	});
}

async function list(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const tasks = await knowd.request({
		op: "task.list",
		status: choice(STATUSES, input.text("status")),
		assignee: input.text("assignee"),
		text: input.text("text"),
		created_by: input.text("created-by"),
		...ownerOf(input),
		scope: input.text("scope"),
		limit: input.number("limit"),
	});
	const names = await instanceNames(
		knowd,
		tasks.map(task => task.home),
	);
	ctx.show(tasks, () => listing(tasks.map(task => taskLine(task, names)), "No tasks match.", "\n"));
}

async function show(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const task = await knowd.request({ op: "task.get", id: await taskId(knowd, input.arg("id")) });
	const names = await instanceNames(knowd, [task.home]);
	ctx.show(task, () => taskDetail(task, names));
}

async function create(ctx: Context, input: Input): Promise<void> {
	const assignee = input.text("assignee");
	await change(ctx, "Created.", knowd =>
		seeing(knowd, assignee === undefined ? [] : [assignee], () =>
			knowd.request({
				op: "task.create",
				title: input.need("title"),
				description: input.need("description"),
				assignee,
				scope: given(input.texts("scope")) ?? ctx.config.scope.tasks ?? undefined,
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
	await change(ctx, "Claimed: it is yours now.", async knowd => knowd.request({ op: "task.claim", id: await taskId(knowd, input.arg("id")) }));
}

async function release(ctx: Context, input: Input): Promise<void> {
	await change(ctx, "Released: it is open again.", async knowd => knowd.request({ op: "task.release", id: await taskId(knowd, input.arg("id")) }));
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

async function rescope(ctx: Context, input: Input): Promise<void> {
	await change(ctx, "Scope replaced.", async knowd => knowd.request({ op: "task.scope", id: await taskId(knowd, input.arg("id")), scope: [...input.rest] }));
}

export const TASKS: readonly Command[] = [
	{
		path: ["tasks", "list"],
		summary: "List tasks, most recently updated first.",
		flags: [
			{ name: "status", kind: "string", choices: STATUSES, description: "`active` (open and claimed) when not given." },
			{ name: "assignee", kind: "string", value: "principal", description: `Only the tasks assigned to this principal: ${PRINCIPAL_FORMS}.` },
			{ name: "created-by", kind: "string", value: "principal", description: `Only the tasks this principal created: ${PRINCIPAL_FORMS}.` },
			...ownerFlags("tasks", "created by or assigned to"),
			{ name: "scope", kind: "string", value: "selector", description: `Only tasks whose scope names this selector: ${SELECTORS}.` },
			{ name: "text", kind: "string", value: "words", description: "Only tasks whose title or description matches." },
			limitFlag(200, 50),
		],
		run: list,
	},
	{ path: ["tasks", "show"], summary: "Show one task with its history.", args: [ID], run: show },
	{
		path: ["tasks", "create"],
		summary: "Create a task, open for anyone in its scope to claim unless it is assigned.",
		details: ACROSS,
		flags: [
			{ name: "title", kind: "text", value: "text", required: true, description: "One line that says what is to be done." },
			{ name: "description", kind: "text", value: "text", required: true, description: "What has to be done and how to tell it is done." },
			{ name: "assignee", kind: "string", value: "principal", description: `Assign it straight away; the assignee must be in scope. Takes ${PRINCIPAL_FORMS}.` },
			scopeFlag("Who can see and act on it; the project's `scope.tasks`, else everyone, when not given."),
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
	{ path: ["tasks", "claim"], summary: "Take an open task yourself.", args: [ID], run: claim },
	{ path: ["tasks", "release"], summary: "Return a claimed task to open.", args: [ID], run: release },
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
		path: ["tasks", "rescope"],
		summary: "Replace a task's scope; its assignee must stay in it.",
		args: [ID, { name: "selector", description: `The new scope: ${SELECTORS}.`, rest: true }],
		run: rescope,
	},
];
