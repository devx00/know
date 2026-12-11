/** The tasks toolset: work items agents and people hand to each other, visible only to the agents in their scope. */
import type { Principal, Task, TaskDetail, TaskEvent, TaskLink } from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, isPublic, readers, SCOPE_SELECTORS, text } from "./client.ts";
import { COMPLETION_QUESTION } from "./notes.ts";
import type { RegisterTool, Toolset } from "./toolsets.ts";

function indent(body: string): string {
	return body
		.split("\n")
		.map(line => `  ${line}`)
		.join("\n");
}

/** Whether `scope` is what a task created by `me` gets when none is given: not worth showing in a list. */
function isDefaultScope(scope: readonly string[], me: Principal | null): boolean {
	if (me === null) return false;
	if (me.project === null) return isPublic(scope);
	return scope.length === 1 && scope[0] === `${me.project}/*`;
}

function formatState(task: Task, me: Principal | null): string {
	// Of an open task, what matters is whether it can be started now.
	if (task.assignee === null) return task.status === "open" ? (task.ready ? "open, ready" : "open, blocked") : task.status;
	const who = task.assignee.id === me?.id ? "you" : task.assignee.handle;
	if (task.status === "claimed") return `claimed by ${who}`;
	return `${task.status}, was with ${who}`;
}

/** A task named from another: the start of its id, its title where the reader may see it. */
function formatLink(link: TaskLink): string {
	return `${link.id} (${link.status})${link.title === null ? "" : ` ${link.title}`}`;
}

/** One line of a task list. A copy of a task that lives on another instance (`Task.home`) says whose instance, which its creator's handle names. */
export function formatTaskLine(task: Task, me: Principal | null): string {
	// A copy's scope names scopes of the instance it lives on: nothing this instance's reader can place.
	const scope = task.home !== null || isDefaultScope(task.scope, me) ? "" : ` (scope: ${task.scope.join(", ")})`;
	const home = task.home === null ? "" : `, a task of the instance of ${task.created_by.handle}`;
	const areas = task.areas.length === 0 ? "" : ` (areas: ${task.areas.join(", ")})`;
	const waiting = task.waiting_for === null ? "" : `\n  not ready: ${task.waiting_for.text}`;
	return `${task.id} [${formatState(task, me)}] ${task.title}${scope}${areas}${home}, updated ${task.updated_at}${waiting}`;
}

function formatEvent(event: TaskEvent): string {
	const head = `${event.at} ${event.by.handle} ${event.kind}`;
	if (event.kind === "assigned") return event.assignee === null ? head : `${head} to ${event.assignee.handle}`;
	return event.body === null ? head : `${head}:\n${indent(event.body)}`;
}

export function formatTaskDetail(task: TaskDetail, me: Principal | null): string {
	return [
		`Task ${task.id}: ${task.title}`,
		`  status: ${formatState(task, me)}`,
		...(task.home === null
			? [`  scope: ${readers(task.scope)}`]
			: [
					`  lives on the instance of ${task.created_by.handle}; this is the copy this instance holds for its assignee. Notes and completion made here are carried there; releasing, reassigning, cancelling and its scope are decided there.`,
				]),
		`  created by ${task.created_by.handle} at ${task.created_at}, updated ${task.updated_at}`,
		...(task.areas.length === 0 ? [] : [`  areas (nothing else that shares one is worked on at the same time): ${task.areas.join(", ")}`]),
		...(task.blocked_by.length === 0 ? [] : [`  waits for:\n${indent(task.blocked_by.map(formatLink).join("\n"))}`]),
		...(task.blocks.length === 0 ? [] : [`  waited for by:\n${indent(task.blocks.map(formatLink).join("\n"))}`]),
		...(task.waiting_for === null ? [] : [`  not ready: ${task.waiting_for.text}`]),
		"Description:",
		indent(task.description),
		"History, oldest first:",
		...task.events.map(formatEvent),
	].join("\n");
}

/**
 * What a message about a task lets its recipient (`me`, its principal id) do. The message only
 * carries the task's id, so its current state is looked up: it may have moved on since the message
 * was sent.
 */
export async function describeTask(client: Client, me: string | undefined, id: string): Promise<string> {
	const show = `know_task_get with id "${id}" shows it in full with its history`;
	let task: Task | undefined;
	try {
		task = await client.request({ op: "task.get", id });
	} catch {
		// The message is delivered either way; without the task, the instructions cover every state.
	}
	if (task === undefined) {
		return `This message is about task ${id}. ${show}. To act on it, call know_task_update with id "${id}": op "claim" takes it if it is open, op "note" (with body) reports progress or asks a question, op "complete" (with body: the result) finishes it if it is yours, op "release" gives it back.`;
	}
	const named = `task ${id} ("${task.title}")`;
	if (task.status === "done" || task.status === "cancelled") {
		return `This message is about ${named}, which is ${task.status}: nothing is left to do on it. ${show}.`;
	}
	if (task.status === "open") {
		if (!task.ready) {
			return `This message is about ${named}, which is open but not ready: ${task.waiting_for?.text ?? "something is holding it back"}. ${show}. Do not start it: it is announced again when it is ready. know_task_list with status "ready" shows what can be started now.`;
		}
		return `This message is about ${named}, which is open and ready: nobody is working on it and nothing holds it back. ${show}. To take it, call know_task_update with id "${id}" and op "claim" before you start; if the claim is refused, someone else was first, so take the next ready task. op "note" (with body) adds a comment or question.`;
	}
	if (me !== undefined && task.assignee?.id === me) {
		if (task.home !== null) {
			// The copy of another instance's task: what is decided at its home cannot be done here.
			return `This message is about ${named}, which ${task.created_by.handle} assigned to you from another Know instance: the task lives there, and this instance holds a copy for you. ${show}; read it before starting. With know_task_update and id "${id}": op "note" (with body) reports progress or asks a question, and op "complete" (with body: what was done and where) finishes it; both are carried to ${task.created_by.handle}. It cannot be released or reassigned from here: if you cannot do it, say so in a note, or complete it with how far you got. A person on this side let that instance assign tasks to you, so working on it is expected; do what the task asks, within what the person you work for would want done for that party.`;
		}
		return `This message is about ${named}, which is assigned to you. ${show}; read it before starting. With know_task_update and id "${id}": op "note" (with body) reports progress or asks a question, op "complete" (with body: what was done and where) finishes it, and op "release" gives it back if you cannot do it. ${task.created_by.handle} is told of each.`;
	}
	const holder = task.assignee?.handle ?? "another agent";
	const creator =
		task.created_by.id === me ? ` You created it: op "release" returns it to open, op "assign" (with assignee) gives it to someone else, op "cancel" (with body: the reason) abandons it.` : "";
	return `This message is about ${named}, which ${holder} is working on. ${show}. To answer or comment on the task itself, call know_task_update with id "${id}", op "note" and body.${creator}`;
}

const GUIDE = [
	"The task tools are loaded for the rest of this session. A task is a piece of work that agents and people hand to each other: a title, a description of what has to be done and how to tell it is done, a scope, a status, and a history.",
	"",
	"- know_task_list: the tasks you can see, by status, assignee or text. `status: \"ready\"` is the work that can be started now; start there to find work.",
	"- know_task_get: one task in full, with what it waits for and its history.",
	"- know_task_create: record a task, open for anyone in its scope to claim or assigned to one agent straight away.",
	"- know_task_update: claim, release, note, complete, cancel, assign, hand on, re-scope a task, or change what it waits for (`depend`) and what it touches (`area`).",
	"",
	"Lifecycle: open -> claimed -> done, or cancelled from open or claimed. An open task has no assignee; claiming it (or being assigned it) makes you its assignee and the task claimed; releasing returns it to open. Done and cancelled are final.",
	"Take only ready tasks. A task is ready when it is open, every task it waits for (`blocked_by`) is done, and no claimed task holds one of its areas. `ready` and `waiting_for` on every task say so; you never have to work it out. A claim of a task that is not ready is refused with the reason: that is information, not an error to retry. Take the next ready task instead; the one you were refused is announced to you when it becomes ready.",
	"Order and collisions, when you create several tasks for one piece of work: `blocked_by` (task ids) says which tasks have to be done first, and `areas` (short lower-case labels for what the work touches, e.g. `daemon/peers`, `protocol`) says what collides, because two tasks that share an area are never worked on at the same time. Labels are flat: `daemon` and `daemon/peers` are unrelated, and there are no wildcards. Say both as you create the tasks, so that whoever picks them up needs no further instruction. A task you assign straight away is claimed straight away, so give an assignee only to work that can start now.",
	"When you find mid-task that another task has to be done first: add it with op \"depend\" (`add`) and release yours with op \"release\". Do not do the other task's work inside yours.",
	"Who may do what: anyone who can see a ready open task may claim it. Anyone who can see a task that is not finished may add a note. The assignee completes it. The assignee or the creator may release it. Only the creator may assign it, cancel it, change its scope, what it waits for or its areas. A person may do all of these, and only a person may force a claim of a task that is not ready.",
	"Scope: a task exists only for the agents in its scope, its creator and people. For everyone else it is not listed, not found, and its id answers `unknown task`, so scope a task to the agents able to act on it. The default is your own project; the assignee must be in scope, and a task can only wait for a task you can read.",
	"The other party is told by direct message, which wakes it: the assignee when a task is assigned to it, cancelled, or released by someone else; the creator when it is completed; the creator and the assignee when a note is added. You are never told of your own changes, and such a message reaches you in this session with no need to poll.",
	"Work that is done but not in place yet: do not complete the task, hand it on (op \"hand\", with the agent in `assignee` and what you did in `body`). Completing it would make every task that waits for it ready, and the next worker would start from a main line without your work. The task stays claimed and becomes the receiver's, so its areas stay held. The receiver has to be an agent in the task's scope that is taking work; a person cannot be handed a task.",
	"When you take a task: claim it first so nobody else starts on it, note progress or questions as you go, and complete it with a result the creator can act on without asking again. Release it if you cannot finish.",
	"Other instances: a task can be assigned to an agent of a linked instance, named by address (`@sam:laptop/accounts`) or by its handle there (`accounts@laptop`), when that instance lets you assign tasks there (know_agents with `instance` says so). The task stays here; that instance keeps a copy for its agent, whose notes and completion come back to you by direct message. What a task waits for and its areas stay here and are not carried over. A task that came to you that way says whose instance it is from: you note on it and complete it as usual, but cannot release or reassign it, which is decided where it lives.",
].join("\n");

/**
 * The `know_tasks` gateway and the task tools it loads. `touched` is told each task the agent reads
 * or changes, which is how the session knows what its run is about.
 */
export function tasksToolset(pi: ExtensionAPI, client: Client, touched: (task: Task) => void): Toolset {
	return {
		id: "tasks",
		gateway: {
			name: "know_tasks",
			label: "Know: Tasks",
			description:
				"Opens task tracking shared with other agents and with people. Call it to find work this agent can pick up, to hand work to another agent or project, or to report progress on a task; a task is visible only to the agents in its scope.",
		},
		guide: () => GUIDE,
		tools: register => registerTools(pi.zod, client, touched, register),
	};
}

function registerTools(z: ExtensionAPI["zod"], client: Client, touched: (task: Task) => void, register: RegisterTool): void {
	// Schemas are hoisted into consts: written inline in the tool definition they infer `unknown` params.
	// `.optional()` goes last, since a later `.describe()` drops the optional marker from the type.
	const taskId = z.string().describe("Task id (a UUID), as shown by know_task_list.");
	const principalRef =
		"principal, by handle as know_agents shows it (`accounts` for a project's main agent, `accounts/review` for another agent of it), by address (`@accounts`, `@accounts/review`, `@sam:laptop/accounts` for an agent working for sam at the linked instance laptop, `@<uuid>`) or by id (a UUID, which still names it after a rename)";

	const listParams = z.object({
		status: z
			.enum(["active", "open", "ready", "blocked", "claimed", "done", "cancelled", "all"])
			.describe("Default `active`: open and claimed. `ready`: open and able to be started now. `blocked`: open but waiting for something.")
			.optional(),
		mine: z.boolean().describe("Only tasks assigned to this agent.").optional(),
		assignee: z.string().describe(`Only tasks assigned to this ${principalRef}.`).optional(),
		created_by: z.string().describe(`Only tasks created by this ${principalRef}; your own handle finds what you handed out.`).optional(),
		owner: z
			.string()
			.describe("Only tasks created by or assigned to this person or an agent that works for them: the person's name (`sam`), handle (`user/sam`) or id.")
			.optional(),
		project: z.string().describe("Only tasks created by or assigned to an agent of this project, e.g. `accounts`.").optional(),
		scope: z.string().describe("Only tasks whose scope names this selector, e.g. `accounts/*`.").optional(),
		text: z.string().describe("Full-text search over title and description.").optional(),
		limit: z.number().int().describe("Maximum tasks to return, 1-200, default 50.").optional(),
	});
	register({
		name: "know_task_list",
		label: "Know: Task List",
		description:
			"List the tasks this agent can see: one line each with id, status, title, scope when it is not this agent's own project, its areas, and what it is waiting for when it is not ready. Tasks outside this agent's scope are never listed. Default: open and claimed tasks. `status` \"ready\" is the work that can be started now — open, nothing left to wait for, no area held by a claimed task — in the order to take it: the tasks that unblock the most other tasks first, the oldest first among those. `status` \"blocked\" shows the open ones that cannot be started yet and why. `mine` is what is assigned to this agent. The other filters narrow by who is involved (`assignee`, `created_by`, `owner`, `project`) or where the task belongs (`scope`), and are ANDed.",
		loadMode: "essential",
		approval: "read",
		parameters: listParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.mine === true && params.assignee !== undefined) {
				throw new Error("pass either `mine` or `assignee`, not both: `mine` is `assignee` set to yourself");
			}
			const assignee = params.mine === true ? (await client.identify()).id : params.assignee;
			const tasks = await client.request({
				op: "task.list",
				status: params.status,
				assignee,
				created_by: params.created_by,
				owner: params.owner,
				project: params.project,
				scope: params.scope,
				text: params.text,
				limit: params.limit,
			});
			const me = client.principal;
			const body =
				tasks.length === 0
					? "No matching tasks in your scope."
					: `${tasks.length} tasks, most recently updated first:\n${tasks.map(task => formatTaskLine(task, me)).join("\n")}`;
			return { ...text(body), details: { tasks } };
		},
	});

	const getParams = z.object({ id: taskId });
	register({
		name: "know_task_get",
		label: "Know: Task Get",
		description:
			"Read one task in full: title, status, assignee, scope, description, and its history oldest first (who created, claimed, assigned, released, noted, completed or cancelled it, with each note, result or reason).",
		loadMode: "essential",
		approval: "read",
		parameters: getParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const task = await client.request({ op: "task.get", id: params.id });
			touched(task);
			return { ...text(formatTaskDetail(task, client.principal)), details: { task } };
		},
	});

	const createParams = z.object({
		title: z.string().describe("One line naming the work, at most 300 characters."),
		description: z
			.string()
			.describe(
				"What has to be done and how to tell it is done. Whoever takes it lacks your context: name the repository, files, ids and facts they need.",
			),
		scope: z
			.array(z.string())
			.describe(
				`Who can see and act on the task. Default: every agent of this agent's own project. One or more of: ${SCOPE_SELECTORS}. You and people always can.`,
			)
			.optional(),
		assignee: z
			.string()
			.describe(
				`Assign it straight away to this ${principalRef}; it must be in scope. An agent of a linked instance (\`@sam:laptop/accounts\`, or \`accounts@laptop\`) need not be in scope: its instance has to let you assign tasks there. A task is work for an agent: a person (\`@sam\`) is written to with know_dm instead. Omit to leave the task open.`,
			)
			.optional(),
		blocked_by: z
			.array(z.string())
			.describe(
				"Ids of tasks this one waits for: it is not ready, and cannot be claimed, until each of them is done. Use it when you create several tasks for one piece of work and they have an order.",
			)
			.optional(),
		areas: z
			.array(z.string())
			.describe(
				"Short lower-case labels for what the work touches, e.g. `daemon/peers`, `web/instances`, `protocol`. Two tasks that share a label are never worked on at the same time: while one is claimed the other is not ready. Flat labels: `daemon` and `daemon/peers` are unrelated, and there are no wildcards. Use it for tasks that would edit the same files.",
			)
			.optional(),
	});
	register({
		name: "know_task_create",
		label: "Know: Task Create",
		description:
			"Record a task for another agent, a project, or anyone able to do it. Scope it to the agents able to act on it, e.g. the project whose repository it concerns (`accounts/*`): a task is invisible to everyone outside its scope, who can neither list, find nor read it. Without `scope` it is visible to this agent's own project only, so a task for another project needs `scope`. Selector forms: `*`, `<project>/*`, `<project>` (its main agent alone), `<project>/<name>`, `@<group>`. Without `assignee` the task is open for any agent in scope to claim; with it, that agent (which must be in scope) is assigned the task and woken with a direct message about it. When you create several tasks for one piece of work, say their order with `blocked_by` and what collides with `areas`, so that whoever picks them up knows what can be done in parallel without being told. A task with an assignee is claimed at once, so it is refused while it waits for something: leave such a task open. The assignee may be an agent of a linked instance (`@sam:laptop/accounts`, or `accounts@laptop`): the task stays on this instance, the other one keeps a copy for its agent and wakes it, and its notes and its result come back to you by direct message; `blocked_by` and `areas` stay here. Nothing is created if that instance refuses (it has to grant you assigning tasks to that agent) or cannot be reached; such a task's description has to stand entirely on its own, since that agent sees nothing else of this instance.",
		loadMode: "essential",
		approval: "write",
		parameters: createParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const task = await client.request({ op: "task.create", ...params });
			const state =
				task.assignee === null
					? "It is open for any of them to claim"
					: task.assignee.id === client.principal?.id
						? "It is assigned to you"
						: `It is assigned to ${task.assignee.handle}, who has been told by direct message`;
			return {
				...text(`Created task ${task.id}, visible to ${readers(task.scope)}. ${state}.`),
				details: { task },
			};
		},
	});

	const updateParams = z.object({
		id: taskId,
		op: z.enum(["claim", "release", "note", "complete", "cancel", "assign", "hand", "scope", "depend", "area"]),
		body: z
			.string()
			.describe(
				"For `note`: the progress report or question. For `complete`: the result, i.e. what was done and where to find it. For `cancel`: the reason. For `hand`: what is handed over — what was done, where the work is, and what is left.",
			)
			.optional(),
		assignee: z
			.string()
			.describe(
				`For \`assign\`: the new assignee, a ${principalRef}; it must be in the task's scope, or be an agent of a linked instance (\`@sam:laptop/accounts\`, or \`accounts@laptop\`). For \`hand\`: the agent of this instance the task goes to, named the same way.`,
			)
			.optional(),
		scope: z
			.array(z.string())
			.describe(
				`For \`scope\`: the complete new list of who can see and act on the task; the assignee must stay in it. One or more of: ${SCOPE_SELECTORS}.`,
			)
			.optional(),
		add: z
			.array(z.string())
			.describe("For `depend`: ids of tasks this one has to wait for. Use it when you find mid-task that another task has to be done first, then release yours.")
			.optional(),
		remove: z.array(z.string()).describe("For `depend`: ids of tasks this one no longer waits for; a blocker that was cancelled has to be taken off here.").optional(),
		areas: z
			.array(z.string())
			.describe("For `area`: the complete new list of labels for what the work touches, e.g. [`daemon/peers`]; an empty list drops them.")
			.optional(),
	});
	register({
		name: "know_task_update",
		label: "Know: Task Update",
		description:
			"Change a task. `claim`: take an open task that is ready; you become its assignee. A claim of a task that is not ready is refused with what it waits for or which claimed task holds its area — that is information, not an error to retry: take the next ready task instead. `release`: return a claimed task to open (its assignee or creator). `note` (needs `body`): add a progress report or question to a task that is not finished (anyone who can see it). `complete` (needs `body`: the result): finish a task you hold. `cancel` (needs `body`: the reason): abandon an open or claimed task (its creator). `assign` (needs `assignee`): give an open or claimed task to an agent in its scope (its creator); an open one has to be ready. `hand` (needs `assignee` and `body`): pass a task you hold to another agent that is taking work, e.g. to whoever reviews and merges your branch; it stays claimed and becomes theirs, so nothing waiting for it becomes ready and its areas stay held. `scope` (needs `scope`): replace who can see it (its creator). `depend` (needs `add`, `remove` or both): change which tasks this one waits for (its creator). `area` (needs `areas`): replace what the work touches (its creator). The other party is told by direct message: the assignee of an assignment, a hand-over, a cancellation or a release by someone else; the creator of a completion; both of a note.",
		loadMode: "essential",
		approval: "write",
		parameters: updateParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { id } = params;
			let task: Task;
			let outcome: string;
			// Who a change is announced to is known only once the request is answered: `client.principal` is set by then.
			const others = (...parties: (Principal | null)[]): string => {
				const me = client.principal?.id;
				const told = new Map<string, string>();
				for (const party of parties) if (party !== null && party.id !== me) told.set(party.id, party.handle);
				const handles = [...told.values()];
				return handles.length === 0 ? "" : ` ${handles.join(" and ")} ${handles.length === 1 ? "was" : "were"} told by direct message.`;
			};
			switch (params.op) {
				case "claim":
					task = await client.request({ op: "task.claim", id });
					outcome = `Claimed task ${id} ("${task.title}"): it is yours. Report progress with op=note and finish it with op=complete; op=release gives it back.`;
					break;
				case "release":
					task = await client.request({ op: "task.release", id });
					outcome = `Released task ${id}: it is open again for anyone in its scope to claim. If someone else held it, they were told by direct message.`;
					break;
				case "note":
					if (params.body === undefined) throw new Error("note needs `body`: the progress report or question");
					task = await client.request({ op: "task.note", id, body: params.body });
					outcome = `Added the note to task ${id}.${others(task.created_by, task.assignee)}`;
					break;
				case "complete":
					if (params.body === undefined) throw new Error("complete needs `body`: the result, i.e. what was done and where to find it");
					task = await client.request({ op: "task.complete", id, result: params.body });
					// A task is completed once: this is the one place an agent is asked for what it learned.
					outcome = `Task ${id} is done.${others(task.created_by)} ${COMPLETION_QUESTION}`;
					break;
				case "cancel":
					if (params.body === undefined) throw new Error("cancel needs `body`: the reason the task is abandoned");
					task = await client.request({ op: "task.cancel", id, reason: params.body });
					outcome = `Task ${id} is cancelled.${others(task.assignee)}`;
					break;
				case "assign":
					if (params.assignee === undefined) {
						throw new Error("assign needs `assignee`: the handle or id of a principal in the task's scope; know_agents lists them");
					}
					task = await client.request({ op: "task.assign", id, assignee: params.assignee });
					outcome = `Task ${id} is assigned to ${task.assignee?.handle ?? params.assignee}.${others(task.assignee)}`;
					break;
				case "hand":
					if (params.assignee === undefined || params.body === undefined) {
						throw new Error("hand needs `assignee` (the agent the task goes to) and `body` (what was done, where the work is, what is left)");
					}
					task = await client.request({ op: "task.hand", id, to: params.assignee, body: params.body });
					outcome = `Task ${id} is now ${task.assignee?.handle ?? params.assignee}'s and stays claimed: nothing waiting for it has become ready.${others(task.assignee)}`;
					break;
				case "scope":
					if (params.scope === undefined) throw new Error("scope needs `scope`: the complete new list of selectors, e.g. [`accounts/*`]");
					task = await client.request({ op: "task.scope", id, scope: params.scope });
					outcome = `Task ${id} is now visible to ${readers(task.scope)}.`;
					break;
				case "depend": {
					const add = params.add ?? [];
					const remove = params.remove ?? [];
					if (add.length === 0 && remove.length === 0) {
						throw new Error("depend needs `add` (tasks this one has to wait for), `remove` (tasks it no longer waits for), or both");
					}
					task = await client.request({ op: "task.depend", id, add, remove });
					outcome =
						task.blocked_by.length === 0
							? `Task ${id} waits for nothing now${task.ready ? " and is ready" : ""}.`
							: `Task ${id} waits for ${task.blocked_by.map(link => `${link.id} (${link.status})`).join(", ")}. ${task.ready ? "It is ready." : "It is not ready until each of them is done."}`;
					break;
				}
				case "area":
					if (params.areas === undefined) throw new Error("area needs `areas`: the complete new list of labels, e.g. [`daemon/peers`]; an empty list drops them");
					task = await client.request({ op: "task.area", id, areas: params.areas });
					outcome =
						task.areas.length === 0
							? `Task ${id} has no areas now: nothing keeps it from running beside another task.`
							: `Task ${id} touches ${task.areas.join(", ")}: no other task with one of those labels is worked on while this one is claimed.`;
					break;
			}
			touched(task);
			return { ...text(outcome), details: { task } };
		},
	});
}
