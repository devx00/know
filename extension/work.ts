/**
 * `/workqueue` and `/delegate`: standing arrangements between sessions, set up by the person
 * driving one of them.
 *
 * - `/workqueue <instructions>` turns the session into a worker: it takes the tasks assigned to
 *   its identity as they arrive and handles each under the instructions. knowd is told, so the
 *   directory shows who takes work and of what kind.
 * - `/delegate <identity> <what>` has the session's agent hand a kind of work to another agent by
 *   creating tasks assigned to it.
 *
 * Both outlive the turn that set them up, so they are session state: recorded as a session entry
 * and rebuilt from the branch like the state of `toolsets.ts` and `commands.ts`. The agent is
 * reminded of them wherever its context may have lost them: when the session is resumed, after a
 * compaction. Task pushes carry only the current task state, not these instructions again.
 */
import type { MessagePush, PrincipalInfo, TaskDetail } from "@know/protocol";
import { READY_RULE } from "@know/protocol/guidance.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describePrincipals, indent, oneLine } from "./channels.ts";
import type { Client } from "./client.ts";
import { errorText, field, form, principalArg, section, shift, showOutput, UsageError, UUID } from "./commands.ts";
import type { Presence } from "./presence.ts";
import { formatTaskLine } from "./tasks.ts";
import type { Toolset, Toolsets } from "./toolsets.ts";

/** `customType` of the session entry that records the work queue and the delegations of a session. */
const STATE_ENTRY = "know.work";
/** `customType` of the context-only notes that tell the agent what changed or is still in force. */
const NOTE_TYPE = "know.standing";
/** Longest `workqueue` text the protocol takes in `hello` and `session.update`. */
const ANNOUNCEMENT_MAX = 2000;
const PRINCIPAL_REF_MAX = 170;
/** How much of a title or of queue instructions one line of the agent picker shows. */
const CLIP = 70;

const WORKQUEUE_USAGE =
	"/workqueue [--open] <how to handle the tasks> | /workqueue status | /workqueue stop (--open also takes the ready open tasks in this session's scope, not only what is assigned to it)";
const DELEGATE_USAGE =
	"/delegate <agent> <what to delegate> | /delegate list | /delegate stop <agent> (an agent by handle, e.g. api/review, by address, e.g. @api or @sam:laptop/api, or by id)";

interface Queue {
	/** How to handle the tasks that arrive, and under which constraints; the person's words. */
	instructions: string;
	/** Whether the queue also takes the ready open tasks of this session's scope off the board. */
	open: boolean;
}

/** What `/delegate` was given: whom the work goes to, as typed (a handle or an id) or as picked (an id). */
interface Asked {
	to: string;
	what: string;
}

interface Delegation {
	/**
	 * Id of the agent the work goes to: it is that agent whatever its handle becomes. In a session
	 * recorded before principals had ids this is its handle, until the directory is next listed.
	 */
	to: string;
	/** The handle that agent had when the directory was last listed: what it is called. */
	handle: string;
	/** Which work is handed over; the person's words. */
	what: string;
}

function goesTo(delegation: Delegation, principal: { id: string; handle: string }): boolean {
	return delegation.to === principal.id || delegation.to === principal.handle;
}

/** Payload of a {@link STATE_ENTRY} session entry: the whole state, so the newest one on a branch is that branch's. */
interface WorkState {
	/** A list so that a session may run several queues later; the commands keep at most one. */
	queues: Queue[];
	/** At most one per target. */
	delegations: Delegation[];
}

export interface WorkDeps {
	client: Client;
	toolsets: Toolsets;
	/** Loaded when a queue or a delegation starts: both are carried out with the task tools. */
	tasks: Toolset;
	/** Told what is set up here: a session that runs a queue or awaits delegated work is waiting, not idle. */
	presence: Presence;
}

export interface Work {
	/** This session's work queue and delegations, as lines for `/know status`. */
	describe(): string[];
	/** Adds what this session's queue or delegations say about the task a pushed message is about. */
	annotate(push: MessagePush, text: string): Promise<string>;
	/**
	 * Makes `instructions` this session's work queue without prompting the agent again: for a
	 * session started by `/workers`, which was given the same text as its brief. Does nothing when
	 * the session already runs a queue, so a resume keeps the one it restored.
	 */
	adoptQueue(instructions: string, open: boolean): Promise<void>;
}

/** One line of at most `CLIP` characters: titles and instructions are written by other sessions. */
function clip(value: string): string {
	return oneLine(value, CLIP);
}

function runsQueue(principal: PrincipalInfo): boolean {
	return principal.sessions.some(session => session.workqueue !== null);
}

/** One option of the agent picker: who, whether it is reachable now, whether it takes work, what it is doing. */
function pickerLabel(principal: PrincipalInfo): string {
	// Of an agent of a linked instance this one knows its handle, which names the instance, and nothing of its sessions.
	if (principal.home !== null) return `${principal.handle} · on a linked instance: what it is doing, and whether it runs a work queue, is not known here`;
	const parts = [principal.handle, principal.online ? "online" : `offline, last seen ${principal.last_seen}`];
	const queues = principal.sessions.flatMap(session => session.workqueue ?? []);
	parts.push(queues[0] === undefined ? "no work queue" : `work queue: ${clip(queues[0])}`);
	// Several sessions of one principal are rare: the picker shows the first.
	const [session] = principal.sessions;
	if (session !== undefined) {
		const { status, detail } = session.state;
		parts.push(clip(detail === null || detail === session.title ? status : `${status}: ${detail}`));
	}
	if (session !== undefined && session.title !== null) parts.push(`session "${clip(session.title)}"`);
	else if (principal.last_title !== null) parts.push(`last worked on "${clip(principal.last_title)}"`);
	return parts.join(" · ");
}

/**
 * The linked instances that let this session take open tasks off their boards, by the names they
 * have here. Each is asked what it grants, so one that cannot be reached now is left out, as is
 * everything when this knowd or that instance is of a build without boards.
 */
async function boardsOf(client: Client): Promise<string[]> {
	try {
		const linked = (await client.request({ op: "peer.list" })).filter(peer => peer.status === "accepted" && !peer.missing.includes("tasks.claim"));
		const granted = await Promise.allSettled(linked.map(peer => client.request({ op: "peer.granted", peer: peer.name })));
		return linked.flatMap((peer, at) => {
			const answer = granted[at];
			const claim = answer?.status === "fulfilled" ? (answer.value?.claim ?? []) : [];
			return claim === "all" || claim.length > 0 ? [peer.name] : [];
		});
	} catch {
		return [];
	}
}

/**
 * What the agent is told when a work queue starts, or when its instructions are replaced.
 * `boards`: the linked instances an open queue may also take ready tasks from.
 */
function queuePrompt(me: string, queue: Queue, replaced: boolean, boards: readonly string[]): string {
	const { instructions, open } = queue;
	return [
		replaced
			? `The instructions of the Know work queue you run as ${me} have changed. These replace the earlier ones, from the next task on:`
			: open
				? `You now run a Know work queue as ${me}: you take the ready open tasks in your scope as well as the tasks assigned to ${me}, and work on them as they arrive. My instructions for every task in this queue:`
				: `You now run a Know work queue as ${me}: other agents and people assign tasks to ${me}, and you work on them as they arrive. My instructions for every task in this queue:`,
		"",
		indent(instructions),
		"",
		"How to run the queue:",
		"- The task tools are loaded. Work through the tasks already assigned to you (know_task_list with mine: true), oldest first.",
		...(open
			? [
					`- You also take tasks nobody holds: know_task_list with status "ready" lists what can be started now, in the order to take it. ${READY_RULE}`,
					'- If a task you hold turns out to need another task done first, add that with know_task_update op "depend" and give yours back with op "release", instead of doing the other task\'s work inside yours.',
					...(boards.length === 0
						? []
						: [
								`- You also take ready tasks off the board${boards.length === 1 ? "" : "s"} of ${boards.join(", ")}, ${boards.length === 1 ? "a linked instance that lets" : "linked instances that let"} you: know_task_list with status "ready" and \`instance\` set to that name lists what can be started there, and know_task_update with op "claim" and the same \`instance\` takes one. That instance decides the claim; once it is yours it is in your own list, and note, complete and release take just its id. List each board once now, so that it tells you when a task on it becomes ready.`,
							]),
				]
			: []),
		`- New assignments arrive on their own and wake you${open ? `, and so does a task in your scope${boards.length === 0 ? "" : ", or on a board you listed,"} that becomes ready` : ""}. Do not poll and do not wait in a loop.`,
		'- For each task: read it with know_task_get, do the work under the instructions above, use op "note" for progress worth reporting or a question to its creator, and finish with op "complete" and a result that says what was done and where to find it. If you cannot do a task, say why in a note and give it back with op "release". Finish one before starting the next, unless the instructions above say otherwise.',
		open
			? "- When no ready task is left, say so in a sentence and stop. The next assignment, and the next task that becomes ready, wakes you."
			: "- When no task is left, say so in a sentence and stop. The next assignment wakes you.",
	].join("\n");
}

/** What the agent is told when the person delegates work to `target`. */
function delegationPrompt(target: PrincipalInfo, what: string, replaced: boolean): string {
	const to = target.handle;
	const queues = target.sessions.flatMap(session => session.workqueue ?? []);
	const presence =
		target.home !== null
			? `${to} is an agent of another Know instance: a task assigned to it stays here, and its instance keeps a copy for it and wakes it. That instance has to let you assign tasks to it; if it refuses, or cannot be reached, nothing is created and the error says why, which you then tell me.`
			: target.online
				? `${to} is online now.`
				: `${to} is offline (last seen ${target.last_seen}); a task assigned to it waits and wakes its next session.`;
	const guidance =
		target.home !== null
			? `Whether ${to} runs a work queue is not known here, and it sees nothing of this instance, neither its entries nor its files.`
			: queues[0] === undefined
				? `${to} does not run a work queue, so it has no standing guidance and works on a task when it gets to it.`
				: `${to} runs a work queue: it works on the tasks assigned to it as they arrive. What it says it takes:\n${indent(queues[0])}`;
	return [
		`From now on, delegate this work to the Know agent ${to} instead of doing it yourself${replaced ? " (this replaces what I delegated to it before)" : ""}:`,
		"",
		indent(what),
		"",
		`${presence} ${guidance}`,
		"",
		"How to delegate:",
		`- The task tools are loaded. Create one task per separable piece of work with know_task_create and assignee "${to}". ${to} has none of this conversation's context: every description must stand on its own, with the repository, files, ids and facts it needs, and how to tell that the task is done.`,
		`- A message in the direct channel you share with ${to} tells you when it completes a task, notes on it or releases it, and wakes you, so do not poll. On completion, read the result with know_task_get, check it, and use it.`,
		`- Do not do delegated work yourself unless ${to} releases or refuses it. This stays in force for the rest of this session, until I end it.`,
		"",
		"Create the tasks for any such work that is already due now. If none is, say so and carry on.",
	].join("\n");
}

/** Registers `/workqueue` and `/delegate` with one session's `pi` and keeps what they set up across resumes. */
export function registerWork(pi: ExtensionAPI, deps: WorkDeps): Work {
	const { client, toolsets } = deps;
	let state: WorkState = { queues: [], delegations: [] };
	/** Handles of the other agents in the directory as last listed, for completions; null until listed. */
	let agents: string[] | null = null;
	let listing = false;
	const z = pi.zod;
	const storedState = z.object({
		queues: z.array(
			z
				.object({ instructions: z.string().min(1), open: z.boolean().optional() })
				// Without the flag the entry is from before queues could take open tasks: it takes only what is assigned.
				.transform(({ instructions, open }): Queue => ({ instructions, open: open === true })),
		),
		delegations: z.array(
			z
				.object({
					to: z.string().min(1).max(PRINCIPAL_REF_MAX),
					handle: z.string().min(1).max(PRINCIPAL_REF_MAX).optional(),
					what: z.string().min(1),
				})
				// Without a handle the entry is from before principals had ids: `to` is the handle.
				.transform(({ to, handle, what }): Delegation => ({ to, handle: handle ?? to, what })),
		),
	});

	/**
	 * Makes `next` this session's arrangements, and tells its reported state: with a queue it waits
	 * for tasks rather than being idle, with delegations for their results.
	 */
	const adopt = (next: WorkState): void => {
		state = next;
		deps.presence.setStanding(
			next.queues.length > 0,
			next.delegations.map(delegation => delegation.to),
		);
	};

	const save = (next: WorkState): void => {
		adopt(next);
		pi.appendEntry<WorkState>(STATE_ENTRY, next);
	};

	/** Adds `content` to the agent's context without showing it or starting a turn. */
	const tell = (content: string): void =>
		pi.sendMessage({ customType: NOTE_TYPE, content, display: false, attribution: "user" }, { deliverAs: "nextTurn" });

	/** What the directory shows of a queue: its instructions, as far as the protocol takes them. */
	const announce = (queue: Queue | undefined): void => {
		if (queue === undefined) return client.setWorkqueue(null);
		const { instructions } = queue;
		client.setWorkqueue(
			instructions.length > ANNOUNCEMENT_MAX ? `${instructions.slice(0, ANNOUNCEMENT_MAX - 1)}…` : instructions,
			queue.open,
		);
	};

	/** The arrangements in force, restated for an agent whose context may have lost them; null when there are none. */
	const standing = (why: string): string | null => {
		const queue = state.queues[0];
		if (queue === undefined && state.delegations.length === 0) return null;
		const lines = [`[know] ${why} What the user set up for this session earlier is still in force:`];
		if (queue !== undefined) {
			lines.push(
				`- You run a work queue: tasks assigned to you are announced by messages in your direct channels that wake you, and you work through them one at a time (know_task_get to read one, know_task_update to note progress and to complete it with what was done and where), then stop and wait for the next.${queue.open ? ' It also takes work off the board: the ready open tasks in your scope (know_task_list with status "ready"), each claimed (op "claim") before you start on it, and a refused claim means someone else was first.' : ""} The user's instructions for every task:\n${indent(indent(queue.instructions))}`,
			);
		}
		for (const delegation of state.delegations) {
			lines.push(
				`- You delegate this work to ${delegation.handle} instead of doing it yourself, by creating tasks assigned to it (know_task_create with assignee "${delegation.handle}", each description standing on its own), and you check and use the results it reports:\n${indent(indent(delegation.what))}`,
			);
		}
		return lines.join("\n");
	};

	const restore = (ctx: ExtensionContext): void => {
		let restored: WorkState = { queues: [], delegations: [] };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
			const stored = storedState.safeParse(entry.data);
			if (stored.success) restored = stored.data;
		}
		agents = null;
		// Bound first: the announcement and the state are for this session, not the one the client served before.
		client.bind(ctx);
		adopt(restored);
		announce(restored.queues[0]);
	};
	// A session that is opened again may have been compacted, or be read by an agent that no longer
	// has the turn that set these up in view: it is told once, in context.
	const resume = (_event: unknown, ctx: ExtensionContext): void => {
		restore(ctx);
		const note = standing("This session was resumed.");
		if (note !== null) tell(note);
	};
	pi.on("session_start", resume);
	pi.on("session_switch", resume);
	// A branch carries its own history: what it says about the queue and the delegations is already in it.
	pi.on("session_branch", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	// Compaction summarizes the turns that set these up; the note is the first thing after the summary.
	pi.on("session_compact", () => {
		const note = standing("The conversation was compacted.");
		if (note !== null) tell(note);
	});

	/** Runs a command body with this session bound, turning what it throws into a notice instead of a stack trace. */
	const run = async (ctx: ExtensionCommandContext, usage: string, body: () => Promise<void>): Promise<void> => {
		try {
			client.bind(ctx);
			await body();
		} catch (err) {
			if (err instanceof UsageError) ctx.ui.notify(`${err.message}. Usage: ${usage}`, "warning");
			else ctx.ui.notify(errorText(err), "error");
		}
	};

	/**
	 * The directory, remembering the other agents in it for completions. `me` is this session's
	 * principal id. A delegation whose agent was renamed since, or that still names it by handle, is
	 * brought up to date.
	 */
	const directory = async (me: string): Promise<PrincipalInfo[]> => {
		const principals = await client.directory();
		agents = principals.filter(principal => principal.kind === "agent" && principal.id !== me).map(principal => principal.handle);
		const delegations = state.delegations.map(delegation => {
			const target = principals.find(principal => goesTo(delegation, principal));
			return target === undefined || (target.id === delegation.to && target.handle === delegation.handle)
				? delegation
				: { ...delegation, to: target.id, handle: target.handle };
		});
		if (delegations.some((delegation, index) => delegation !== state.delegations[index])) save({ ...state, delegations });
		return principals;
	};

	const queueStatus = async (): Promise<string> => {
		const me = await client.identify();
		const queue = state.queues[0];
		const tasks = await client.request({ op: "task.list", assignee: me.id });
		const ready = queue?.open === true ? await client.request({ op: "task.list", status: "ready", limit: 20 }) : [];
		return [
			queue === undefined
				? `No work queue is active: ${me.handle} is not waiting for tasks. /workqueue <instructions> starts one, /workqueue --open <instructions> one that also takes open tasks off the board.`
				: `Work queue: active as ${me.handle}. Tasks assigned to ${me.handle}${queue.open ? ", and the ready open tasks in its scope," : ""} are worked on as they arrive, under these instructions:\n${indent(queue.instructions)}`,
			section(
				`Active tasks assigned to ${me.handle}`,
				tasks.map(task => formatTaskLine(task, me)),
			),
			...(queue?.open === true ? [section("Open tasks that can be started now", ready.map(task => formatTaskLine(task, me)))] : []),
		].join("\n");
	};

	const startQueue = async (ctx: ExtensionCommandContext, instructions: string, open: boolean): Promise<void> => {
		const me = (await client.identify()).handle;
		const replaced = state.queues[0] !== undefined;
		const queue: Queue = { instructions, open };
		save({ ...state, queues: [queue] });
		announce(queue);
		await toolsets.load(deps.tasks);
		// Assignments, and tasks that become ready, are pushed: stay connected to receive them.
		client.start();
		const shortened =
			instructions.length > ANNOUNCEMENT_MAX
				? ` The directory shows the first ${ANNOUNCEMENT_MAX} characters of the instructions; the agent has all of them.`
				: "";
		const takes = open ? " It takes the ready open tasks in its scope as well as what is assigned to it." : "";
		ctx.ui.notify(
			`${replaced ? `Work queue of ${me}: the instructions were replaced.` : `Work queue started as ${me}.`}${takes}${shortened} /workqueue status shows it, /workqueue stop ends it.`,
			"info",
		);
		const boards = open ? await boardsOf(client) : [];
		// Not awaited: it settles only when the turn it starts is over, and omp reports a prompt it dropped itself.
		void pi
			.sendUserMessage(queuePrompt(me, queue, replaced, boards))
			.catch(err => pi.logger.warn(`know: /workqueue could not start a turn: ${err}`));
	};

	const stopQueue = (ctx: ExtensionCommandContext): void => {
		const me = client.principal?.handle ?? "this session";
		if (state.queues[0] === undefined) return showOutput(pi, ctx, "/workqueue stop", "No work queue is active.");
		save({ ...state, queues: [] });
		announce(undefined);
		tell(
			`[know] The user ended the work queue you ran as ${me}: you no longer wait for tasks, and its instructions no longer apply. Finish or release (know_task_update) the task you are on; tasks still assigned to you stay yours until you complete or release them.`,
		);
		showOutput(
			pi,
			ctx,
			"/workqueue stop",
			`Ended the work queue of ${me}: the directory no longer shows it, and the agent has been told. Tasks already assigned to ${me} stay assigned (/workqueue status lists them), and others can still assign more; they are no longer worked on as they arrive.`,
		);
	};

	/** The other agents of the directory, those that take work first, as `<option>`s; `me` is this session's principal id. */
	const agentOptions = async (me: string): Promise<string> => {
		const candidates = (await directory(me)).filter(principal => principal.kind === "agent" && principal.id !== me);
		if (candidates.length === 0) throw new Error("No other agent has connected to knowd yet: there is nobody to delegate to.");
		// Those known to take work first; the agents of linked instances last, of which nothing of the kind is known.
		const rank = (principal: PrincipalInfo): number => (principal.home !== null ? 3 : runsQueue(principal) ? 0 : principal.online ? 1 : 2);
		candidates.sort((a, b) => rank(a) - rank(b) || b.last_seen.localeCompare(a.last_seen));
		return candidates
			.map(principal => `<option value="${Bun.escapeHTML(principal.id)}">${Bun.escapeHTML(pickerLabel(principal))}</option>`)
			.join("");
	};

	/** Asks for whichever of the two parameters of `/delegate` is missing; undefined when the person cancelled. */
	const askDelegation = async (ctx: ExtensionCommandContext, me: string, to: string, what: string): Promise<Asked | undefined> => {
		const whatField = `<label>What to delegate <textarea name="what" required placeholder="A kind of work, e.g. every change to the retry path and its tests">${Bun.escapeHTML(what)}</textarea></label>`;
		const data = await form(
			ctx,
			to === "" ? "name the agent to delegate to and what to delegate" : "say what to delegate",
			async () => {
				if (to === "") {
					return `<form><p>This session's agent will hand the work to the agent you pick, by creating tasks assigned to it. Agents that run a work queue come first: they work on tasks as they arrive.</p><label>Agent <select name="to" required>${await agentOptions(me)}</select></label>${whatField}</form>`;
				}
				const target = await client.find(to);
				const row = (await describePrincipals(client, [target])).join("\n");
				return `<form><p>This session's agent will hand the work to ${Bun.escapeHTML(target.handle)}, by creating tasks assigned to it.</p><pre>${Bun.escapeHTML(row)}</pre>${whatField}</form>`;
			},
		);
		if (data === undefined) return undefined;
		const answer: Asked = { to: to === "" ? field(data, "to") : to, what: field(data, "what") };
		return answer.to === "" || answer.what === "" ? undefined : answer;
	};

	const delegate = async (ctx: ExtensionCommandContext, { to: asked, what }: Asked): Promise<void> => {
		const target = await client.find(asked);
		const to = target.handle;
		const before = state.delegations.find(delegation => goesTo(delegation, target));
		save({
			...state,
			delegations: [...state.delegations.filter(delegation => !goesTo(delegation, target)), { to: target.id, handle: to, what }],
		});
		const row = await describePrincipals(client, [target]);
		await toolsets.load(deps.tasks);
		// Completions, notes and releases are pushed: stay connected to receive them.
		client.start();
		showOutput(
			pi,
			ctx,
			`/delegate ${to}`,
			[
				`Delegating to ${to}:\n${indent(what)}`,
				...(before === undefined ? [] : [`This replaces what was delegated to it before:\n${indent(before.what)}`]),
				...row,
				target.home !== null
					? `${to} belongs to another instance: each task is carried there if that instance lets this agent assign tasks to it, and it gets no guidance beyond the text of each task.`
					: runsQueue(target)
						? `${to} runs a work queue: it works on tasks as they arrive, under the instructions shown above.`
						: `${to} does not run a work queue: it gets no standing guidance beyond the text of each task, and takes a task up when it gets to it${target.online ? "" : " (it is offline: a task wakes its next session)"}.`,
				`The agent has been told to create tasks for this work. /delegate list shows the delegations, /delegate stop ${to} ends this one.`,
			].join("\n"),
		);
		void pi
			.sendUserMessage(delegationPrompt(target, what, before !== undefined))
			.catch(err => pi.logger.warn(`know: /delegate could not start a turn: ${err}`));
	};

	const listDelegations = async (): Promise<string> => {
		if (state.delegations.length === 0) return "This session delegates nothing. /delegate <agent> <what> starts a delegation.";
		const me = (await client.identify()).id;
		const principals = await directory(me);
		const rows: string[] = [];
		for (const delegation of state.delegations) {
			const target = principals.find(principal => goesTo(delegation, principal));
			const shown =
				target === undefined
					? `${delegation.handle} is no longer in the directory.`
					: (await describePrincipals(client, [target])).join("\n");
			rows.push(`To ${delegation.handle}:\n${indent(delegation.what)}\n${shown}`);
		}
		return rows.join("\n\n");
	};

	const stopDelegation = (ctx: ExtensionCommandContext, arg: string): void => {
		const only = state.delegations.length === 1 ? state.delegations[0] : undefined;
		// With one delegation there is no doubt which is meant.
		const named = arg === "" && only !== undefined ? only.to : principalArg(arg);
		const ended = state.delegations.find(
			delegation => delegation.to === named || delegation.handle === named || `@${delegation.handle}` === named,
		);
		if (ended === undefined) {
			return showOutput(pi, ctx, `/delegate stop ${named}`, `This session delegates nothing to ${named}. /delegate list shows the delegations.`);
		}
		const to = ended.handle;
		save({ ...state, delegations: state.delegations.filter(delegation => delegation !== ended) });
		tell(
			`[know] The user ended the delegation to ${to}: do this work yourself again instead of creating tasks for ${to}:\n${indent(ended.what)}\nTasks you already assigned to ${to} stay with it; cancel or reassign one with know_task_update if it should not be done there.`,
		);
		showOutput(
			pi,
			ctx,
			`/delegate stop ${to}`,
			`Ended the delegation to ${to}; the agent has been told. Tasks it already created for ${to} stay assigned.`,
		);
	};

	pi.registerCommand("workqueue", {
		description: "Work on the tasks assigned to this session's identity as they arrive, and with --open on the ready open tasks in its scope too, under the instructions you give (status, stop)",
		getArgumentCompletions: prefix => {
			// Nothing for the bare command, so that Enter submits it instead of accepting a subcommand.
			if (prefix === "" || /\s/.test(prefix)) return null;
			const subcommands = [
				{ value: "--open ", label: "--open", description: "also take the ready open tasks in this session's scope, not only what is assigned to it" },
				{ value: "status", label: "status", description: "whether a queue is active, its instructions, and the tasks assigned" },
				{ value: "stop", label: "stop", description: "end the work queue" },
			].filter(item => item.label.startsWith(prefix.toLowerCase()));
			return subcommands.length > 0 ? subcommands : null;
		},
		handler: (args, ctx) =>
			run(ctx, WORKQUEUE_USAGE, async () => {
				const text = args.trim();
				if (text === "stop") return stopQueue(ctx);
				if (text === "status" || (text === "" && state.queues[0] !== undefined)) {
					return showOutput(pi, ctx, "/workqueue status", await queueStatus());
				}
				// `--open` before the instructions: the queue takes the ready open tasks of its scope as well.
				const flagged = /^--open\b\s*/.exec(text);
				const asked = flagged === null ? text : text.slice(flagged[0].length).trim();
				if (asked !== "") return startQueue(ctx, asked, flagged !== null);
				const data = await form(
					ctx,
					"give the instructions for handling the tasks",
					() =>
						'<form><p>This session will wait for tasks and work on them as they arrive. The directory shows these instructions, so that others know what to send here.</p><label>How to handle the tasks, and any constraints <textarea name="instructions" required placeholder="e.g. Review tasks for this repository only: read the diff named in the task, run the tests, report findings; never push"></textarea></label><label>What it takes <select name="takes"><option value="assigned">only the tasks assigned to this session</option><option value="open">also the ready open tasks in its scope, claimed before they are started</option></select></label></form>',
				);
				const instructions = data === undefined ? "" : field(data, "instructions");
				if (instructions !== "") await startQueue(ctx, instructions, data !== undefined && field(data, "takes") === "open");
			}),
	});

	pi.registerCommand("delegate", {
		description: "Have this session's agent hand a kind of work to another agent, by creating tasks assigned to it (list, stop)",
		getArgumentCompletions: prefix => {
			if (prefix === "") return null;
			const stopping = /^stop\s+(\S*)$/i.exec(prefix);
			if (stopping !== null) {
				const targets = state.delegations
					.filter(delegation => delegation.handle.startsWith(stopping[1] ?? ""))
					.map(delegation => ({ value: `stop ${delegation.handle}`, label: delegation.handle, description: clip(delegation.what) }));
				return targets.length > 0 ? targets : null;
			}
			if (/\s/.test(prefix)) return null;
			// The directory is asked once a completion is wanted; it is there for the keystrokes after this one.
			if (agents === null && !listing && client.connected && client.principal !== null) {
				listing = true;
				void directory(client.principal.id)
					.catch(() => {})
					.finally(() => {
						listing = false;
					});
			}
			const typed = prefix.toLowerCase();
			const items = [
				{ value: "list", label: "list", description: "this session's delegations" },
				{ value: "stop ", label: "stop", description: "end the delegation to an agent" },
				...(agents ?? []).map(id => ({ value: `${id} `, label: id, description: "delegate to this agent" })),
			].filter(item => item.label.startsWith(typed));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) =>
			run(ctx, DELEGATE_USAGE, async () => {
				const [first, rest] = shift(args);
				if (first === "list" && rest === "") return showOutput(pi, ctx, "/delegate list", await listDelegations());
				if (first === "stop") return stopDelegation(ctx, rest);
				const me = await client.identify();
				// A first word shaped like a handle or an id names the agent; anything else is already the work.
				// A project's main agent has a handle that reads like any word (`api`): it names the
				// agent when the directory has it, and `@api` always does.
				const named =
					first.includes("/") ||
					first.startsWith("@") ||
					UUID.test(first) ||
					(rest !== "" && (await directory(me.id)).some(principal => principal.kind === "agent" && principal.handle === first));
				const given: Asked = named ? { to: principalArg(first), what: rest } : { to: "", what: args.trim() };
				if (given.to === me.id || given.to === me.handle) throw new UsageError(`${me.handle} is this session's own identity`);
				const asked = given.to !== "" && given.what !== "" ? given : await askDelegation(ctx, me.id, given.to, given.what);
				if (asked !== undefined) await delegate(ctx, asked);
			}),
	});

	return {
		describe: () => {
			const queue = state.queues[0];
			return [
				queue === undefined
					? "Work queue: none (/workqueue <instructions> starts one, /workqueue --open <instructions> one that also takes open tasks off the board)"
					: `Work queue: active; tasks assigned to this identity${queue.open ? ", and the ready open tasks in its scope," : ""} are worked on as they arrive, under these instructions:\n${indent(queue.instructions)}`,
				section(
					"Delegations",
					state.delegations.map(delegation => `to ${delegation.handle}:\n${indent(delegation.what)}`),
				),
			];
		},
		adoptQueue: async (instructions, open) => {
			if (state.queues[0] !== undefined) return;
			const queue: Queue = { instructions, open };
			save({ ...state, queues: [queue] });
			announce(queue);
			await toolsets.load(deps.tasks);
			// Assignments, hand-overs and tasks that become ready are pushed: stay connected to receive them.
			client.start();
		},
		annotate: async (push, text) => {
			const { message } = push;
			const queue = state.queues[0];
			if (message.task === null || (queue === undefined && state.delegations.length === 0)) return text;
			const me = client.principal;
			// Pushed to a connected session, which knows who it is.
			if (me === null) return text;
			let task: TaskDetail | null = null;
			try {
				task = await client.request({ op: "task.get", id: message.task });
			} catch {
				// Preserve delivery; a missing task cannot establish assignment or completion.
			}
			const lines = [text];
			const mine = task !== null && task.status === "claimed" && task.assignee?.id === me.id;
			// A queue that takes open tasks is told of each that becomes ready: it has to claim it first.
			const takeable = queue?.open === true && task !== null && task.status === "open" && task.ready;
			if (task !== null) lines.push(`Task ${task.id}: ${task.status}${task.assignee === null ? "" : `; assignee=${task.assignee.handle}`}.`);
			if (queue !== undefined && (task === null || mine || takeable)) {
				lines.push(
					task === null
						? "Work queue: task unavailable; applies only if assigned to you."
						: takeable
							? 'Work queue: ready; claim before starting (know_task_update op "claim"); a refused claim means another worker took it.'
							: "Work queue: assigned to you.",
				);
			}
			const assignee = task?.assignee ?? null;
			// Who worked the task, read from the task: a notice is sent by knowd, which no delegation names.
			const actors =
				task === null
					? []
					: [
							...(assignee === null ? [] : [assignee]),
							...task.events.flatMap(event => (event.assignee === null ? [event.by] : [event.by, event.assignee])),
						].filter(actor => actor.id !== me.id);
			const delegation =
				task !== null && task.created_by.id === me.id
					? state.delegations.find(candidate => actors.some(actor => goesTo(candidate, actor)))
					: undefined;
			if (delegation !== undefined) {
				// Whoever holds or acted on the task is the delegation's agent: its handle there is the current one.
				const held = actors.find(actor => goesTo(delegation, actor));
				const to = held === undefined ? delegation.handle : held.handle;
				lines.push(
					`Delegated to ${to}.${task?.status === "done" ? " Check and use the result (know_task_get)." : task?.status === "open" && task.assignee === null ? " Unassigned." : ""}`,
				);
			}
			return lines.join("\n");
		},
	};
}
