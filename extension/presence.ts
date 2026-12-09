/**
 * What the session is doing, for knowd's directory: `working` while a run is going, `waiting` when
 * it cannot go on until someone else acts, `idle` otherwise. Derived only from what omp and this
 * extension's own tools let it observe, and told to the client whenever any of that changes; the
 * client sends what is new (`Client.setState`).
 *
 * The directory is readable by every agent, so the `detail` never quotes what the person typed (a
 * prompt, the instructions of a work queue, what is delegated) and names a task only when everyone
 * may read that task.
 */
import { basename } from "node:path";
import type { SessionState, Task } from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type Client, isPublic } from "./client.ts";

/** Longest `detail` the protocol takes. */
const DETAIL_MAX = 300;
/** omp's tool that puts a question to the person and returns when they have answered. */
const ASK_TOOL = "ask";

/** The Know task a run is about, as far as the directory may say. */
interface CurrentTask {
	id: string;
	/** Null unless everyone may read the task: to those outside its scope a task does not exist. */
	title: string | null;
}

/** Something another agent has to do before this session goes on. */
interface Awaited {
	detail: string;
	/** The task it is about, when it is about exactly one. */
	task: string | undefined;
}

export class Presence {
	readonly #client: Client;
	/** Whether a run of the agent is going. */
	#running = false;
	/** Whether the last run ended to wait for background work it started, which resumes it. */
	#background = false;
	/** What the person is asked for, by what asks: while any of it is open a run is not working. */
	readonly #asked = new Map<string, string>();
	/** The task the agent last read or changed in the current run, while it holds it. */
	#task: CurrentTask | null = null;
	#queue = false;
	/** The agents this session delegates work to, each by id or, in a session recorded before principals had ids, by handle. */
	#delegations: readonly string[] = [];
	/** What the settled session waits for from other agents, as last looked up. */
	#awaited: Awaited | null = null;
	/** Counts runs starting and ending: a lookup that one of them overtook is dropped. */
	#moment = 0;

	constructor(pi: ExtensionAPI, client: Client) {
		this.#client = client;
		const reset = (_event: unknown, ctx: ExtensionContext): void => {
			// Bound first: the state is this session's, not the one the client served before.
			client.bind(ctx);
			this.#moment++;
			this.#running = !ctx.isIdle();
			this.#background = false;
			this.#asked.clear();
			this.#task = null;
			this.#awaited = null;
			this.#publish();
		};
		pi.on("session_start", reset);
		pi.on("session_switch", reset);
		pi.on("agent_start", () => {
			this.#moment++;
			this.#running = true;
			this.#background = false;
			this.#awaited = null;
			this.#publish();
		});
		pi.on("agent_end", event => {
			const background = event.awaitingAsyncWork === true;
			// A run that omp continues by itself has not ended.
			if (event.willContinue === true && !background) return;
			this.#moment++;
			this.#running = false;
			this.#background = background;
			if (background) return this.#publish();
			// What was asked of the person ended with the run, and so did the run's hold on a task: the
			// next one says which task it is about by reading or changing it.
			this.#asked.clear();
			this.#task = null;
			void this.#settle(this.#moment);
		});
		// omp titles a session some time after its first exchange: what a run is working on may have a name by now.
		pi.on("turn_end", () => this.#publish());
		pi.on("tool_approval_requested", event => this.#ask(`approval:${event.toolCallId}`, `to approve a tool call (${event.toolName})`));
		pi.on("tool_approval_resolved", event => this.#answered(`approval:${event.toolCallId}`));
		pi.on("plan_review_requested", event => this.#ask(`plan:${event.reviewId}`, "to review a plan"));
		pi.on("plan_review_resolved", event => this.#answered(`plan:${event.reviewId}`));
		pi.on("tool_execution_start", event => {
			if (event.toolName === ASK_TOOL) this.#ask(`ask:${event.toolCallId}`, "to answer a question");
		});
		pi.on("tool_execution_end", event => {
			if (event.toolName === ASK_TOOL) this.#answered(`ask:${event.toolCallId}`);
		});
	}

	/**
	 * Says which task the agent just read or changed with its task tools. While the task is its own
	 * to do, that is what the current run is working on; once it is not (completed, released,
	 * reassigned), the run is no longer about it.
	 */
	touchTask(task: Task): void {
		const mine = task.status === "claimed" && task.assignee !== null && task.assignee.id === this.#client.principal?.id;
		if (mine) this.#task = { id: task.id, title: isPublic(task.scope) ? task.title : null };
		else if (this.#task?.id === task.id) this.#task = null;
		else return;
		this.#publish();
	}

	/** Says what the person set up for the session: whether it runs a work queue, and to whom it delegates. */
	setStanding(queue: boolean, delegations: readonly string[]): void {
		this.#queue = queue;
		this.#delegations = delegations;
		// What is awaited was looked up for the delegations as they were; the next settled run looks again.
		if (delegations.length === 0) this.#awaited = null;
		this.#publish();
	}

	#ask(key: string, what: string): void {
		this.#asked.set(key, what);
		this.#publish();
	}

	#answered(key: string): void {
		if (this.#asked.delete(key)) this.#publish();
	}

	/** A run ended for good: says so once it is known whether the session now waits for another agent. */
	async #settle(moment: number): Promise<void> {
		let awaited: Awaited | null = null;
		try {
			awaited = await this.#delegated();
		} catch {
			// Without knowd's answer nothing is known to be awaited: the session is said to be idle, or waiting for its queue.
		}
		if (moment !== this.#moment) return;
		this.#awaited = awaited;
		this.#publish();
	}

	/**
	 * The delegated work that is still out: the unfinished tasks this session's agent created and
	 * that are with an agent it delegates to. Null when there is none, and where knowd is not asked:
	 * a session that is not connected does not connect for this.
	 */
	async #delegated(): Promise<Awaited | null> {
		const client = this.#client;
		const me = client.principal?.id;
		const delegations = this.#delegations;
		if (delegations.length === 0 || me === undefined || !client.connected) return null;
		const created = await client.request({ op: "task.list", created_by: me, status: "active" });
		const out = created.flatMap(task => {
			const holder = task.assignee;
			const delegated = holder !== null && (delegations.includes(holder.id) || delegations.includes(holder.handle));
			return delegated ? [{ id: task.id, to: holder.handle }] : [];
		});
		const [first] = out;
		if (first === undefined) return null;
		const holders = [...new Set(out.map(task => task.to))].join(" and ");
		return {
			detail: `for ${holders} to finish ${out.length === 1 ? "a task delegated to it" : `${out.length} delegated tasks`}`,
			task: out.length === 1 ? first.id : undefined,
		};
	}

	/** What a running session is working on, as far as it can be named. */
	#work(): string {
		const task = this.#task;
		if (task !== null) return task.title === null ? "a Know task" : `the Know task "${task.title}"`;
		const { title, cwd } = this.#client;
		if (title !== undefined) return title;
		return cwd === undefined ? "an untitled session" : `an untitled session in ${basename(cwd)}`;
	}

	#state(): SessionState {
		const task = this.#task?.id;
		const [asked] = this.#asked.values();
		if (asked !== undefined) {
			const owner = this.#client.principal?.owner ?? null;
			const person = owner === null ? null : this.#client.knownHandle(owner);
			return { status: "waiting", detail: `for ${person ?? "the person it works for"} ${asked}`, task };
		}
		if (this.#running) return { status: "working", detail: this.#work(), task };
		if (this.#background) return { status: "waiting", detail: "for background work it started to finish" };
		if (this.#awaited !== null) return { status: "waiting", ...this.#awaited };
		if (this.#queue) return { status: "waiting", detail: "for tasks to be assigned to it: it runs a work queue" };
		return { status: "idle" };
	}

	#publish(): void {
		const state = this.#state();
		const detail = state.detail?.replace(/\s+/g, " ").trim();
		this.#client.setState({ ...state, detail: detail === undefined || detail.length <= DETAIL_MAX ? detail : `${detail.slice(0, DETAIL_MAX - 1)}…` });
	}
}
