/** The tasks toolset: work items agents and people hand to each other, visible only to the agents in their scope. */
import type { Principal, Task, TaskDetail, TaskEvent, TaskLink } from "@know/protocol";
import { HAND_RULE, READY_RULE, TASK_SCOPE_RULE } from "@know/protocol/guidance.ts";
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

/** One line of a task list. A task that lives on another instance (`Task.home`: a copy held here, or one read from that instance's board) says whose instance, which its creator's handle names. */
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
			: task.status === "open"
				? [
						`  lives on the instance of ${task.created_by.handle} and was read from its board; nothing of it is kept here. Claim it there with know_task_update op "claim" and \`instance\`, and it becomes yours to work on here.`,
					]
				: [
						`  lives on the instance of ${task.created_by.handle}; this is the copy this instance holds for its assignee. Notes, completion and giving it back (op "release") made here are carried there; reassigning, cancelling and its scope are decided there.`,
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

const GUIDE = [
	"The task tools are loaded for the rest of this session. A task is a piece of work that agents and people hand to each other: a title, a description of what has to be done and how to tell it is done, a scope, a status, and a history. What each tool does is in its own description; know_task_list with `status: \"ready\"` is where to find work.",
	"Lifecycle: open -> claimed -> done, or cancelled from open or claimed. Claiming an open task, or being assigned it, makes you its assignee; releasing returns it to open. Done and cancelled are final.",
	`${READY_RULE} \`ready\` and \`waiting_for\` on every task say which it is; you never have to work it out, and a task that becomes ready is announced to the work queues in its scope, so if you run one a refused claim needs no retry.`,
	"When you take a task: claim it first, note progress or questions as you go, and complete it with a result the creator can act on without asking again. Release it if you cannot finish, and when you find mid-task that another task has to be done first, add it with op \"depend\" and release yours rather than doing that task's work inside your own.",
	"Order and collisions, when you create several tasks for one piece of work: `blocked_by` says which have to be done first, and `areas` (short lower-case labels for what the work touches, e.g. `daemon/peers`) says what collides, because two tasks sharing an area are never worked on at once. Say both as you create them, so that whoever picks them up needs no further instruction. A task you assign straight away is claimed straight away, so give an assignee only to work that can start now.",
	"Who may do what: anyone who can see a ready open task may claim it, and anyone who can see an unfinished one may add a note. The assignee completes it; the assignee or the creator releases it; only the creator may assign, cancel or re-scope it, change what it waits for, or give it an area; only a person may force a claim. A task you hold is the one thing whose areas you can drop, all of them or some, once you find the work touches less than was feared — you can never add one, since that holds up every other task touching the same label. A person may do all of these.",
	`${TASK_SCOPE_RULE} The default is your own project.`,
	`${HAND_RULE} Hand it on with op "hand": it stays claimed, so its areas stay held, and becomes the receiver's, who has to be an agent in its scope that is taking work; a person cannot be handed a task.`,
	"The other party is told by direct message, which wakes it: the assignee when a task is assigned to it, cancelled, or released by someone else; the creator when it is completed; both when a note is added. You are never told of your own changes, and such a message reaches you with no need to poll.",
	"Other instances: a task can be assigned to an agent of a linked instance, by address (`@sam:laptop/api`) or by its handle there (`api@laptop`), when that instance lets you. The task stays here and that instance keeps a copy for its agent, whose notes and completion come back by direct message; what the task waits for and its areas stay here. A task that came to you that way says whose instance it is from: note on it and complete it as usual, and release it to give it back, but you cannot reassign it.",
	"Work from another instance's board: a linked instance can let you take its open tasks (know_instances shows what each lets you do). know_task_list with `instance` set to its name lists that board, `status: \"ready\"` what can be started now; know_task_update with op \"claim\" and the same `instance` takes one. That instance decides the claim, so a refusal means another worker took the task or it is not ready there. Once claimed it is a task in your own list, kept here as a copy: note on it, complete it and release it without `instance`, and each is carried to the instance it lives on. If you run a work queue that takes open tasks, a board you have listed tells you when a task on it becomes ready.",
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
		"principal, by handle as know_agents shows it (`api` for a project's main agent, `api/review` for another agent of it), by address (`@api`, `@api/review`, `@sam:laptop/api` for an agent working for sam at the linked instance laptop, `@<uuid>`) or by id (a UUID, which still names it after a rename)";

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
		project: z.string().describe("Only tasks created by or assigned to an agent of this project, e.g. `api`.").optional(),
		scope: z.string().describe("Only tasks whose scope names this selector, e.g. `api/*`.").optional(),
		text: z.string().describe("Full-text search over title and description.").optional(),
		limit: z.number().int().describe("Maximum tasks to return, 1-200, default 50.").optional(),
		instance: z
			.string()
			.describe(
				"List the board of this linked instance instead (its name as know_instances shows it): the open tasks it lets you take. `status` is then `ready`, `open` or `blocked`, and only `text`, `scope` and `limit` narrow it.",
			)
			.optional(),
	});
	register({
		name: "know_task_list",
		label: "Know: Task List",
		description:
			"List the tasks this agent can see: one line each with id, status, title, scope when it is not this agent's own project, its areas, and what it is waiting for when it is not ready. Tasks outside this agent's scope are never listed. Default: open and claimed. `status` \"ready\" is the work that can be started now, in the order to take it — the tasks that unblock the most other tasks first, the oldest first among those; \"blocked\" shows the open ones that cannot be started yet and why. `mine` is what is assigned to this agent. The other filters narrow by who is involved (`assignee`, `created_by`, `owner`, `project`) or where the task belongs (`scope`), and are ANDed. With `instance`, the board of a linked instance instead: the open tasks it lets this agent take, each claimed with know_task_update op \"claim\" and the same `instance`.",
		loadMode: "essential",
		approval: "read",
		parameters: listParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.mine === true && params.assignee !== undefined) {
				throw new Error("pass either `mine` or `assignee`, not both: `mine` is `assignee` set to yourself");
			}
			if (params.mine === true && params.instance !== undefined) {
				throw new Error("`mine` lists what you hold, which is in your own list: leave `instance` out. With `instance` the board of that instance is listed, which is what nobody holds yet");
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
				instance: params.instance,
			});
			const me = client.principal;
			const where = params.instance;
			const body =
				where !== undefined
					? tasks.length === 0
						? `No matching open tasks on the board of ${where} that it lets you take.`
						: `${tasks.length} open tasks on the board of ${where}; claim one with know_task_update op "claim" and instance "${where}":\n${tasks.map(task => formatTaskLine(task, me)).join("\n")}`
					: tasks.length === 0
						? "No matching tasks in your scope."
						: `${tasks.length} tasks, most recently updated first:\n${tasks.map(task => formatTaskLine(task, me)).join("\n")}`;
			return { ...text(body), details: { tasks } };
		},
	});

	const getParams = z.object({
		id: taskId,
		instance: z
			.string()
			.describe("Read the task from the board of this linked instance (its name as know_instances shows it) instead: one know_task_list showed with the same `instance`.")
			.optional(),
	});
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
			const task = await client.request({ op: "task.get", id: params.id, instance: params.instance });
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
				`Assign it straight away to this ${principalRef}; it must be in scope. An agent of a linked instance (\`@sam:laptop/api\`, or \`api@laptop\`) need not be in scope: its instance has to let you assign tasks there. A task is work for an agent: a person (\`@sam\`) is written to with know_dm instead. Omit to leave the task open.`,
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
			`Record a task for another agent, a project, or anyone able to do it. ${TASK_SCOPE_RULE} Without \`scope\` it is visible to this agent's own project only, so a task for another project needs one; the selectors are \`*\`, \`<project>/*\`, \`<project>\` (its main agent alone), \`<project>/<name>\`, \`@<group>\`. Without \`assignee\` the task is open for any agent in scope to claim; with it, that agent is assigned the task and woken by a direct message about it, and since an assigned task is claimed at once it is refused while it waits for something — leave such a task open. When you create several tasks for one piece of work, say their order with \`blocked_by\` and what collides with \`areas\`, so that whoever picks them up knows what can be done in parallel without being told. The assignee may be an agent of a linked instance (\`@sam:laptop/api\`, or \`api@laptop\`): the task stays on this instance, the other one keeps a copy for its agent and wakes it, its notes and its result come back to you by direct message, and \`blocked_by\` and \`areas\` stay here. Nothing is created if that instance refuses or cannot be reached, and such a task's description has to stand entirely on its own, since that agent sees nothing else of this instance.`,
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
		op: z.enum(["claim", "release", "note", "complete", "cancel", "edit", "assign", "hand", "scope", "depend", "area"]),
		body: z
			.string()
			.describe(
				"For `note`: the progress report or question. For `complete`: the result, i.e. what was done and where to find it. For `cancel`: the reason. For `hand`: what is handed over — what was done, where the work is, and what is left.",
			)
			.optional(),
		assignee: z
			.string()
			.describe(
				`For \`assign\`: the new assignee, a ${principalRef}; it must be in the task's scope, or be an agent of a linked instance (\`@sam:laptop/api\`, or \`api@laptop\`). For \`hand\`: the agent of this instance the task goes to, named the same way.`,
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
			.describe("For `area`: the complete new list of labels for what the work touches, e.g. [`daemon/peers`]; an empty list drops them. Holding the task lets you drop areas of it, not add one.")
			.optional(),
		title: z.string().describe("For `edit`: the new title; the old one stays when it is left out.").optional(),
		description: z
			.string()
			.describe("For `edit`: the new description, which has to stand on its own as the old one did; the old one stays when it is left out.")
			.optional(),
		instance: z
			.string()
			.describe(
				"For `claim` only: the linked instance whose board the task is on (its name as know_instances shows it; know_task_list with the same `instance` lists that board). Every later op on the task takes no `instance`: once claimed it is in your own list.",
			)
			.optional(),
	});
	register({
		name: "know_task_update",
		label: "Know: Task Update",
		description:
			`Change a task. \`claim\`: take an open task that is ready; you become its assignee. ${READY_RULE} \`release\`: return a claimed task to open (its assignee or creator). \`note\` (needs \`body\`): add a progress report or question to an unfinished task (anyone who can see it). \`complete\` (needs \`body\`: the result): finish a task you hold. \`cancel\` (needs \`body\`: the reason): abandon an open or claimed task (its creator). \`edit\` (needs \`title\`, \`description\` or both): rewrite what an open or claimed task asks for when the work itself changed (its creator), rather than cancelling it and creating another: it keeps its id, its assignee and its history, which holds the text as it stood. \`assign\` (needs \`assignee\`): give an open or claimed task to an agent in its scope (its creator); an open one has to be ready. \`hand\` (needs \`assignee\` and \`body\`): pass a task you hold to another agent that is taking work, e.g. whoever reviews and merges your branch; it stays claimed and becomes theirs, so nothing waiting for it becomes ready and its areas stay held. \`scope\`, \`depend\` (needs \`add\`, \`remove\` or both) and \`area\` replace who can see the task, which tasks it waits for and what the work touches (its creator); \`area\` is yours too while you hold the task, but only to drop areas of it, all of them or some, and never to add one, which would hold up every other task touching that label. \`claim\` with \`instance\` takes a task off the board of a linked instance: that instance decides it, and the task is then yours here like any other. The other party is told by direct message: the assignee of an assignment, a hand-over, a cancellation, a rewrite or a release by someone else; the creator of a completion; both of a note.`,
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
			if (params.instance !== undefined && params.op !== "claim") {
				throw new Error(`\`instance\` goes with op "claim" only: a task you claimed from another instance is in your own list, so ${params.op} takes just its id`);
			}
			switch (params.op) {
				case "claim":
					task = await client.request({ op: "task.claim", id, instance: params.instance });
					outcome =
						params.instance === undefined
							? `Claimed task ${id} ("${task.title}"): it is yours. Report progress with op=note and finish it with op=complete; op=release gives it back.`
							: `Claimed task ${id} ("${task.title}") from the board of ${params.instance}: it is yours, and kept here as a copy. Report progress with op=note and finish it with op=complete, without \`instance\`; both are carried to ${params.instance}, and op=release gives it back there.`;
					break;
				case "release":
					task = await client.request({ op: "task.release", id });
					outcome =
						task.home === null
							? `Released task ${id}: it is open again for anyone in its scope to claim. If someone else held it, they were told by direct message.`
							: `Gave task ${id} back to the instance it lives on: it is open again there, and the copy here is closed.`;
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
				case "edit":
					if (params.title === undefined && params.description === undefined) {
						throw new Error("edit needs `title`, `description` or both: what the task should say now");
					}
					task = await client.request({ op: "task.edit", id, title: params.title, description: params.description });
					outcome = `Task ${id} now reads “${task.title}”; its history keeps what it said before.${others(task.assignee)}`;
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
					if (params.scope === undefined) throw new Error("scope needs `scope`: the complete new list of selectors, e.g. [`api/*`]");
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
