/** Tasks: work handed between agents and people. */
import type { Task } from "@know/protocol";
import type { Command, Input } from "../args.ts";
import type { Context } from "../context.ts";
import { listing, taskDetail, taskLine } from "../format.ts";
import { choice, given, limitFlag, ownerFlags, ownerOf, PRINCIPAL_FORMS, SELECTORS, scopeFlag } from "./shared.ts";

const STATUSES = ["active", "open", "claimed", "done", "cancelled", "all"] as const;
const ID = { name: "id", description: "The task's id." } as const;

function changed(ctx: Context, task: Task, what: string): void {
	ctx.show(task, () => `${what}\n${taskLine(task)}`);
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
	ctx.show(tasks, () => listing(tasks.map(taskLine), "No tasks match.", "\n"));
}

async function show(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const task = await knowd.request({ op: "task.get", id: input.arg("id") });
	ctx.show(task, () => taskDetail(task));
}

async function create(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const task = await knowd.request({
		op: "task.create",
		title: input.need("title"),
		description: input.need("description"),
		assignee: input.text("assignee"),
		scope: given(input.texts("scope")) ?? ctx.config.scope.tasks ?? undefined,
	});
	changed(ctx, task, "Created.");
}

async function assign(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.assign", id: input.arg("id"), assignee: input.arg("principal") }), "Assigned; the assignee was told by direct message.");
}

async function claim(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.claim", id: input.arg("id") }), "Claimed: it is yours now.");
}

async function release(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.release", id: input.arg("id") }), "Released: it is open again.");
}

async function note(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.note", id: input.arg("id"), body: input.arg("text") }), "Note added.");
}

async function complete(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.complete", id: input.arg("id"), result: input.arg("result") }), "Completed.");
}

async function cancel(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.cancel", id: input.arg("id"), reason: input.arg("reason") }), "Cancelled.");
}

async function rescope(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	changed(ctx, await knowd.request({ op: "task.scope", id: input.arg("id"), scope: [...input.rest] }), "Scope replaced.");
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
		summary: "Give an open or claimed task to a principal in its scope.",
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
