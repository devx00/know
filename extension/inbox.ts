/**
 * The person's side of a session: what arrived for the person driving it (`notify.watch`), shown
 * to them where they are, with the actions knowd offers for it, and the `/inbox` and `/block`
 * commands.
 *
 * The inbox and blocks are a person's: an agent may neither read nor answer them. So this holds a
 * second connection to knowd, which says `hello` as the person the session works for; the
 * session's own connection (`client.ts`) stays the agent's. Nothing here reaches the model: it is
 * the person who answers, sets aside, blocks or hands over. What they hand to this session's
 * agent arrives over the agent's connection like any direct message (`channels.ts` frames it).
 *
 * Several omp sessions run on one machine, and knowd tells every watcher of every notification.
 * A session shows one only after creating its claim file (`<KNOW_HOME>/run/notified/<id>.<time>`)
 * with `O_EXCL`: the file system lets exactly one creator win, so one session per host and
 * configuration directory presents a notification, and a later notification of the same thing
 * (same id, later time) is claimed anew. Everything stays in `/inbox` whoever was shown it.
 */
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
	asksPerson,
	CLIENT_PROTOCOL,
	type Block,
	type ContactRequest,
	type InboxItem,
	type Message,
	type Notification,
	type NotifyAction,
	type Principal,
	type PrincipalInfo,
	type RequestInput,
	type ResponseFrame,
	type Results,
} from "@know/protocol";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { durationMs, globalDir } from "../config/index.ts";
import { formatMessage, indent, oneLine } from "./channels.ts";
import type { Client } from "./client.ts";
import { errorText, OUTPUT_TYPE, principalArg, shift, showOutput, UsageError, UUID } from "./commands.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** How long a notification's choice of actions stays up before it is left to `/inbox`: the person may be away. */
const PROMPT_TIMEOUT_MS = 120_000;
/** Claims older than this are removed: what they were for is long answered or in the inbox. */
const CLAIM_KEPT_MS = 14 * 86_400_000;
/** `block.create` and `inbox.dismiss`: the shortest time a block may last, in seconds. */
const BLOCK_MIN_S = 60;
const PREVIEW = 160;
/** How much of the first line of what was written stands in the title of a dialog about it. */
const SAID = 160;
/** How many agents the choice of whom to hand a conversation to lists before "another". */
const AGENTS_OFFERED = 12;

const INBOX_USAGE =
	"/inbox [all] | /inbox respond <item> <text> | /inbox dismiss <item> | /inbox block <item> [<time>] | /inbox hand <item> <agent>|here|new [<instruction>] (<item>: its number in the list or its id; <time>: 30m, 12h, 7d, 2w)";
const BLOCK_USAGE =
	"/block [all] | /block <who> [<time>] [<reason>] | /block person <who> [<time>] [<reason>] | /block instance <name> [<time>] [<reason>] | /block lift <block> (<who>: a handle, address or id; <time>: 30m, 12h, 7d, 2w, default until lifted)";

interface Pending {
	resolve(result: unknown): void;
	reject(err: Error): void;
	timer: Timer;
}

/** A request whose op knowd named in a {@link NotifyAction}: sent as it is given. */
type ActionRequest = { op: string } & Record<string, unknown>;

/**
 * The connection that acts as the person the session works for. Opened by the first request and,
 * once {@link watch} was called, kept open: every connection then asks for the notifications.
 */
class PersonLink {
	readonly #pi: ExtensionAPI;
	readonly #client: Client;
	#ctx: ExtensionContext | null = null;
	#ws: WebSocket | null = null;
	#ready: Promise<void> | null = null;
	/** Whom the current socket says hello as, and where: another person, daemon or session needs another socket. */
	#key = "";
	readonly #pending = new Map<number, Pending>();
	#nextId = 1;
	#retryMs = RECONNECT_MIN_MS;
	#retryTimer: Timer | null = null;
	#watcher: { waiting(list: Notification[]): void; arrived(notification: Notification): void } | null = null;

	constructor(pi: ExtensionAPI, client: Client) {
		this.#pi = pi;
		this.#client = client;
	}

	bind(ctx: ExtensionContext): void {
		this.#ctx = ctx;
	}

	/** Keeps the connection open and reports what waits for the person and what arrives from then on. */
	watch(watcher: { waiting(list: Notification[]): void; arrived(notification: Notification): void }): void {
		this.#watcher = watcher;
		void this.#connect().catch(() => {});
	}

	/** Whether this session watches the person's notifications. */
	get watching(): boolean {
		return this.#watcher !== null;
	}

	stop(): void {
		this.#watcher = null;
		if (this.#retryTimer !== null) this.#ctx?.clearTimer(this.#retryTimer);
		this.#retryTimer = null;
		this.#reset("the session shut down");
	}

	async request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		await this.#connect();
		// The daemon answers each request with that op's result type (see @know/protocol Results).
		return (await this.#send(req)) as Results[R["op"]];
	}

	/** Sends the request of a {@link NotifyAction}, whose op and parameters knowd chose. */
	async act(req: ActionRequest): Promise<unknown> {
		await this.#connect();
		return this.#send(req);
	}

	#send(req: ActionRequest): Promise<unknown> {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`not connected to knowd at ${this.#client.url}`));
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`knowd did not answer ${req.op} within ${REQUEST_TIMEOUT_MS / 1000}s`));
		}, REQUEST_TIMEOUT_MS);
		this.#pending.set(id, { resolve, reject, timer });
		ws.send(JSON.stringify({ id, req }));
		return promise;
	}

	#connect(): Promise<void> {
		const session = this.#client.sessionId;
		if (session === null) return Promise.reject(new Error("know: no session bound yet"));
		let owner: string;
		try {
			owner = this.#client.project.owner();
		} catch (err) {
			this.#scheduleReconnect();
			return Promise.reject(err instanceof Error ? err : new Error(String(err)));
		}
		const url = this.#client.url;
		const key = `${url}\n${owner}\n${session}`;
		if (this.#ready !== null && this.#key === key) return this.#ready;
		if (this.#ready !== null) this.#reset("the session, its person or its daemon changed");
		this.#key = key;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const ws = new WebSocket(url);
		this.#ws = ws;
		this.#ready = promise;
		// These callbacks run outside omp's handler isolation, where a throw is fatal to the whole
		// session, so each body is guarded.
		ws.onopen = () =>
			this.#guard(() => {
				// A session id of its own: knowd keeps the agent's session and the person's apart.
				// The person's own watcher, not the agent's: what arrives here reaches them.
				this.#send({ op: "hello", session: `${session}/person`, identity: { kind: "user", name: owner }, client: { kind: "extension", protocol: CLIENT_PROTOCOL, role: "person" } } satisfies RequestInput)
					.then(async () => {
						this.#retryMs = RECONNECT_MIN_MS;
						resolve();
						const watcher = this.#watcher;
						if (watcher === null) return;
						const waiting = (await this.#send({ op: "notify.watch" })) as Results["notify.watch"];
						if (this.#ws === ws) this.#guard(() => watcher.waiting(waiting));
					})
					.catch(err => {
						reject(err instanceof Error ? err : new Error(String(err)));
						this.#pi.logger.warn(`know: the person's connection to knowd failed: ${errorText(err)}`);
						ws.close();
					});
			});
		ws.onmessage = event =>
			this.#guard(() => {
				if (this.#ws === ws) this.#onFrame(JSON.parse(String(event.data)));
			});
		ws.onclose = () =>
			this.#guard(() => {
				reject(new Error(`knowd is unreachable at ${url} (is the know compose stack up?)`));
				if (this.#ws !== ws) return;
				this.#reset("the connection to knowd was lost");
				this.#scheduleReconnect();
			});
		return promise;
	}

	#reset(reason: string): void {
		const ws = this.#ws;
		this.#ws = null;
		this.#ready = null;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error(`knowd request abandoned: ${reason}`));
		}
		this.#pending.clear();
		ws?.close();
	}

	/** Only a watching session reconnects by itself: a command connects when it is run. */
	#scheduleReconnect(): void {
		if (this.#watcher === null || this.#ctx === null || this.#retryTimer !== null) return;
		this.#retryTimer = this.#ctx.setTimeout(() => {
			this.#retryTimer = null;
			void this.#connect().catch(() => {});
		}, this.#retryMs);
		this.#retryMs = Math.min(this.#retryMs * 2, RECONNECT_MAX_MS);
	}

	#onFrame(frame: unknown): void {
		if (typeof frame !== "object" || frame === null) return;
		if ("push" in frame) {
			// A person's connection is also pushed their direct messages; those are read in the inbox,
			// not here, and stay unread until the person reads them.
			if (frame.push === "notify" && "notification" in frame) this.#watcher?.arrived(frame.notification as Notification);
			return;
		}
		const response = frame as ResponseFrame;
		const pending = this.#pending.get(response.id);
		if (!pending) return;
		this.#pending.delete(response.id);
		clearTimeout(pending.timer);
		if (response.ok) pending.resolve(response.result);
		else pending.reject(new Error(response.error));
	}

	#guard(body: () => void): void {
		try {
			body();
		} catch (err) {
			this.#pi.logger.warn(`know: ${errorText(err)}`);
		}
	}
}

/** Where sessions of this machine claim the notifications they show. */
function claimDir(): string {
	return join(globalDir(), "run", "notified");
}

/**
 * Whether this session is the one that shows `notification`: it is if it creates the claim file,
 * which exactly one process can. A directory that cannot be written decides nothing, and the
 * notification is shown rather than lost.
 */
function claim(notification: Notification, session: string, warn: (message: string) => void): boolean {
	const time = Date.parse(notification.at);
	const name = `${notification.id.replace(/[^A-Za-z0-9_-]/g, "_")}.${Number.isNaN(time) ? notification.at.replace(/[^A-Za-z0-9_-]/g, "_") : time}`;
	try {
		mkdirSync(claimDir(), { recursive: true });
		const file = openSync(join(claimDir(), name), "wx");
		writeSync(file, `${process.pid} ${session}\n`);
		closeSync(file);
		return true;
	} catch (err) {
		if (typeof err === "object" && err !== null && "code" in err && err.code === "EEXIST") return false;
		warn(`know: ${claimDir()} cannot be written (${errorText(err)}), so every session on this machine shows this notification`);
		return true;
	}
}

function pruneClaims(): void {
	try {
		const dir = claimDir();
		const oldest = Date.now() - CLAIM_KEPT_MS;
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).mtimeMs < oldest) rmSync(path, { force: true });
		}
	} catch {
		// Nothing was claimed yet, or another session removes them at this moment.
	}
}

/** Seconds of `30m`, `12h`, `7d` or `2w`; null for anything else or for less than a block may last. */
function seconds(value: string): number | null {
	const ms = durationMs(value.trim().toLowerCase());
	return ms === null || ms < BLOCK_MIN_S * 1000 ? null : Math.round(ms / 1000);
}

/** Sets `value` in `target` at a dotted path (`block.for_seconds`), as {@link NotifyAction} names its inputs. */
function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
	const keys = path.split(".");
	let at = target;
	for (const key of keys.slice(0, -1)) {
		const inner = at[key];
		const next: Record<string, unknown> = typeof inner === "object" && inner !== null ? { ...inner } : {};
		at[key] = next;
		at = next;
	}
	const last = keys.at(-1);
	if (last !== undefined) at[last] = value;
}

/** The actions an inbox item has when knowd did not send them with a notification: the same four. */
function itemActions(item: InboxItem): NotifyAction[] {
	const from = item.from.handle;
	return [
		{
			id: "respond",
			label: `Answer ${from}`,
			op: "inbox.respond",
			params: { id: item.id },
			inputs: [{ name: "body", kind: "text", label: `Your answer to ${from}`, required: true }],
		},
		{ id: "dismiss", label: "Set aside without answering", op: "inbox.dismiss", params: { id: item.id }, inputs: [] },
		{
			id: "block",
			label: `Set aside and block ${from}`,
			op: "inbox.dismiss",
			params: { id: item.id, block: { what: "principal" } },
			inputs: [{ name: "block.for_seconds", kind: "seconds", label: `Block ${from} for how long`, required: false }],
		},
		{
			id: "hand",
			label: "Hand to an agent",
			op: "inbox.hand",
			params: { id: item.id },
			inputs: [
				{ name: "to", kind: "principal", label: "Hand the conversation to", required: false },
				{ name: "prompt", kind: "text", label: "Instruction for the agent", required: false },
			],
		},
	];
}

const STATE: Record<InboxItem["state"], string> = {
	new: "waits for you",
	answered: "answered",
	dismissed: "set aside",
	handed: "handed to an agent",
};

/**
 * One item of a list, with the state it is in. An open item that only **shows** something is
 * marked as such: the list it stands in is headed "Waiting for …", and nothing of it waits.
 */
export function formatItem(item: InboxItem, number: number): string {
	const state =
		item.state === "handed"
			? item.handed_to !== null
				? `handed to ${item.handed_to.handle}`
				: "handed to a new session, which has not started yet"
			: item.state === "new" && !asksPerson(item)
				? "shown, not waiting"
				: STATE[item.state];
	const lines = [
		`${number}. from ${item.from.handle}: ${state}; ${item.messages} message${item.messages === 1 ? "" : "s"}, latest ${item.last.created_at} by ${item.last.created_by.handle}`,
		indent(oneLine(item.last.body, PREVIEW) || "(no text)"),
	];
	if (item.prompt !== null) lines.push(indent(`your instruction: ${oneLine(item.prompt, PREVIEW)}`));
	lines.push(indent(`id ${item.id}, in #${item.channel}`));
	return lines.join("\n");
}

function formatBlock(block: Block, number: number): string {
	// A person without a person key is blocked by their principal here: knowd then names that and no person.
	const person = block.person?.name ?? block.principal?.handle;
	const who =
		block.what === "principal"
			? (block.principal?.handle ?? "a principal")
			: block.what === "person"
				? `the person ${person ?? "?"}, with their instances and the agents that work for them`
				: `the instance ${block.instance?.name ?? "?"}, with everyone on it`;
	const until = block.lifted_at !== null ? `lifted ${block.lifted_at}` : block.expires === null ? "until lifted" : `until ${block.expires}`;
	const lines = [`${number}. ${who}: ${block.active ? "blocked" : "no longer blocked"}, ${until}; by ${block.created_by.handle} at ${block.created_at}`];
	if (block.reason !== null) lines.push(indent(`reason: ${block.reason}`));
	lines.push(indent(`id ${block.id}`));
	return lines.join("\n");
}

/** What became of an action, from what knowd answered: an inbox item for the inbox ops, anything for others. */
function outcome(action: NotifyAction, result: unknown): string {
	if (typeof result === "object" && result !== null && "state" in result && "from" in result) {
		const item = result as InboxItem;
		const from = item.from.handle;
		if (item.state === "answered") return `Answered ${from}: your answer is in the conversation, on every instance of yours.`;
		if (item.state === "dismissed") {
			return action.id === "block"
				? `Set aside, and ${from} is blocked: what the blocked sender asks of this instance is refused and logged, and nothing of it reaches you or your agents. /block lists blocks; /block lift <block> ends one.`
				: `Set aside without answering; ${from} is not told. A later message from them opens a new item.`;
		}
		if (item.state === "handed") {
			return item.handed_to === null
				? "Handed to a new session: `know handoff --watch` on one of your machines starts it, and it waits until one does (/inbox all shows whether it started)."
				: `Handed to ${item.handed_to.handle}: it was sent the conversation and your instruction by direct message, answers ${from} as itself, and reports back to you.`;
		}
	}
	if (typeof result === "object" && result !== null && "status" in result && "peer" in result) {
		const request = result as ContactRequest;
		const who = request.from?.handle ?? request.peer.name;
		if (request.status === "accepted") {
			const granted = `Being linked grants nothing by itself; grants are made with the know command or the web UI.`;
			// A code is asked for: the link waits until the person who asked enters the digits this
			// instance made for them, which only they can be given, and only by their person.
			return request.confirmation !== null && !request.confirmed
				? `Accepted, and waiting for the code: give ${request.confirmation} to whoever asked, by some other channel and only if you want them linked. ${request.peer.name} is linked once they enter it; nothing reaches them before that. ${granted}`
				: `Accepted: ${request.peer.name} is linked with this instance, and ${who} can reach what you grant it. ${granted}`;
		}
		if (request.status === "denied") return `Declined: nothing of ${request.peer.name} reaches this instance, and ${who} is told no more than that.`;
	}
	if (action.id === "confirm" && typeof result === "object" && result !== null && "linked" in result && "peer" in result) {
		const { peer, linked } = result as Results["peer.confirm"];
		return linked
			? `The code was right: ${peer.name} is linked now, and what its owner granted is in force. /know peers shows what this instance may do there.`
			: `The code was right. ${peer.name} is not linked yet: its owner has still to accept the request. You are told when they do.`;
	}
	return `Done: ${action.label}.`;
}

/** What a dialog is about, as much of it as {@link dialogTitle} says: who wrote, and what. */
export interface About {
	from: { handle: string } | null;
	/** What it is called when nobody wrote it: a request of another instance, a proposed write. */
	title: string;
	body: string;
}

/**
 * What every dialog about one thing is titled with: who wrote and the first line of what they
 * wrote, then what this dialog asks for. A field carrying its bare label ("Reply") says nothing
 * of what it belongs to, and a field waits as long as the person is away from the session, by
 * which time the notice that preceded it is far up the transcript.
 */
export function dialogTitle(about: About, label: string): string {
	const said = oneLine(about.body.split("\n").find(line => line.trim() !== "") ?? "", SAID);
	const who = about.from === null ? about.title : `${about.from.handle} wrote`;
	return `${who}${said === "" ? "" : `: ${said}`}\n${label}`;
}

/**
 * How much of what arrives for the person a session may show, by what the session is. A session
 * that runs a work queue works through tasks as they arrive with nobody in front of it: it leaves
 * the person's notifications to a session of theirs that runs no queue while one is connected
 * (`none`: it does not even claim them), and shows no dialog when it is the only one (`line`).
 * `queue` is what this session's queue takes, `theirs` the directory and `person` the id of the
 * person this session works for.
 *
 * A person's own connections (`role: "person"`) are not sessions of that kind: every watching
 * session opens one beside its agent's, so counting them would make every worker stand down.
 */
export function queueCap(queue: string | null, theirs: PrincipalInfo[], person: string | null): "ask" | "line" | "none" {
	if (queue === null) return "ask";
	if (person === null) return "line";
	const waits = theirs.some(
		principal =>
			(principal.id === person || principal.owner === person) &&
			principal.home === null &&
			principal.sessions.some(session => session.workqueue === null && (session.client?.role ?? (principal.kind === "user" ? "person" : "agent")) !== "person"),
	);
	return waits ? "none" : "line";
}

/** What the dialogs about one thing need of the session they are put up in. */
export interface Dialogs {
	ui: ExtensionUIContext;
	/** This session's own agent, offered first as the one to hand a conversation to; null before `hello`. */
	me: Principal | null;
	/** The agents that can be handed to, as the directory holds them. */
	agents(): Promise<PrincipalInfo[]>;
	/** Sends the request of the action the person chose, as the person. */
	act(request: ActionRequest): Promise<unknown>;
	/** Draws a conversation that was read where the person keeps it in front of them. */
	drew(label: string, messages: Message[]): void;
	warn(message: string): void;
}

/** What is said when a dialog about a notification was left unanswered for its time. */
const LEFT = "know: left in your inbox; /inbox shows it and lets you act on it";

/**
 * Puts one dialog up for the time the notification it belongs to has: `late` when that time ran
 * out, so that every field, and not only the first choice, hands the thing back to `/inbox`.
 */
async function put<T>(show: (options: { timeout?: number; onTimeout: () => void }) => Promise<T>, timeout: number | undefined): Promise<{ value: T } | "late"> {
	let late = false;
	const value = await show({
		timeout,
		onTimeout: () => {
			late = true;
		},
	});
	return late ? "late" : { value };
}

/**
 * Asks for one parameter of an action, under the title of the thing it is about. The value is in
 * `value`, `undefined` there for one left out; `null`: the person backed out of the action;
 * `late`: nobody answered it within the time.
 */
async function ask(dialogs: Dialogs, input: NotifyAction["inputs"][number], about: About, timeout: number | undefined): Promise<{ value: unknown } | null | "late"> {
	const { ui } = dialogs;
	const titled = (label: string): string => dialogTitle(about, label);
	if (input.kind === "text") {
		const given = await put(options => ui.input(titled(input.required ? input.label : `${input.label} (optional: leave empty for none)`), undefined, options), timeout);
		if (given === "late") return "late";
		const value = given.value?.trim();
		if (value === undefined) return null;
		if (value !== "") return { value };
		return input.required ? null : { value: undefined };
	}
	if (input.kind === "seconds") {
		const choices: Record<string, number> = { "1 hour": 3_600, "1 day": 86_400, "1 week": 604_800, "30 days": 2_592_000 };
		const forGood = "Until I lift it";
		const other = "Another length of time…";
		const chosen = await put(options => ui.select(titled(input.label), [...Object.keys(choices), ...(input.required ? [] : [forGood]), other], options), timeout);
		if (chosen === "late") return "late";
		const picked = chosen.value;
		if (picked === undefined) return null;
		if (picked === forGood) return { value: undefined };
		if (picked !== other) return { value: choices[picked] };
		const given = await put(options => ui.input(titled(`${input.label}: a number and m, h, d or w, e.g. 30m, 12h, 7d, 2w`), undefined, options), timeout);
		if (given === "late") return "late";
		const typed = given.value;
		if (typed === undefined) return null;
		const length = seconds(typed);
		if (length === null) {
			ui.notify(`know: "${typed}" is not a length of time of at least a minute (30m, 12h, 7d, 2w); nothing was done`, "warning");
			return null;
		}
		return { value: length };
	}
	const me = dialogs.me;
	const choices = new Map<string, string | undefined>();
	if (me !== null) choices.set(`This session's agent (${me.handle})`, me.id);
	try {
		const agents = (await dialogs.agents())
			.filter(principal => principal.kind === "agent" && principal.id !== me?.id)
			.sort((a, b) => Number(b.online) - Number(a.online) || b.last_seen.localeCompare(a.last_seen))
			.slice(0, AGENTS_OFFERED);
		for (const agent of agents) {
			const title = agent.sessions.find(session => session.title !== null)?.title;
			const state = agent.home !== null ? "on a linked instance" : agent.online ? "online" : "offline: wakes its next session";
			choices.set(`${agent.handle} (${state}${title ? `: ${oneLine(title, 60)}` : ""})`, agent.id);
		}
	} catch (err) {
		dialogs.warn(`know: the agents to hand to could not be listed: ${errorText(err)}`);
	}
	const other = "Another agent, by handle or address…";
	const fresh = "A new session (started by `know handoff --watch` on one of your machines; waits until one takes it)";
	const chosen = await put(options => ui.select(titled(input.label), [...choices.keys(), other, ...(input.required ? [] : [fresh])], options), timeout);
	if (chosen === "late") return "late";
	const picked = chosen.value;
	if (picked === undefined) return null;
	if (picked === fresh) return { value: undefined };
	if (picked !== other) return { value: choices.get(picked) };
	const given = await put(options => ui.input(titled(`${input.label}: a handle (api, api/review), an address (@api, @sam:laptop/api) or an id`), undefined, options), timeout);
	if (given === "late") return "late";
	const typed = given.value?.trim();
	if (typed === undefined || typed === "") return null;
	try {
		return { value: principalArg(typed) };
	} catch (err) {
		ui.notify(`know: ${errorText(err)}; nothing was done`, "warning");
		return null;
	}
}

/**
 * Asks for what `action` needs and sends its request as the person. `done`: it was carried out;
 * `shown`: it only showed something (reading the conversation), so the choice is offered again;
 * `backed-out`: the person left a dialog; `late`: one of them went unanswered for its time.
 */
async function perform(dialogs: Dialogs, action: NotifyAction, about: About, timeout: number | undefined): Promise<"done" | "shown" | "backed-out" | "late"> {
	const req: ActionRequest = { ...structuredClone(action.params), op: action.op };
	for (const input of action.inputs) {
		const given = await ask(dialogs, input, about, timeout);
		if (given === null) return "backed-out";
		if (given === "late") return "late";
		if (given.value !== undefined) setPath(req, input.name, given.value);
	}
	const result = await dialogs.act(req);
	if (action.id === "open" && Array.isArray(result)) {
		dialogs.drew(action.label, result as Message[]);
		return "shown";
	}
	dialogs.ui.notify(`know: ${outcome(action, result)}`, "info");
	return "done";
}

/**
 * Offers the actions of one thing and carries out the one chosen, until one settles it. Every
 * dialog of it is titled with who wrote and what ({@link dialogTitle}) and stands for the same
 * `timeout`, after which the thing is left in `/inbox` and the person told so.
 */
export async function choose(dialogs: Dialogs, about: About, actions: NotifyAction[], timeout?: number): Promise<void> {
	const { ui } = dialogs;
	// First of the list, where a stray Enter lands: leaving a thing where it is costs nothing,
	// while answering it, blocking its sender or handing it over in passing cannot be taken back.
	const later = "Later (it stays in /inbox)";
	const offered = actions.filter(action => action.op !== "");
	const title = dialogTitle(about, "What do you want to do?");
	for (;;) {
		const chosen = await put(options => ui.select(title, [later, ...offered.map(action => action.label)], options), timeout);
		if (chosen === "late") {
			ui.notify(LEFT, "info");
			return;
		}
		const action = offered.find(candidate => candidate.label === chosen.value);
		if (action === undefined) return;
		try {
			const what = await perform(dialogs, action, about, timeout);
			if (what === "shown") continue;
			if (what === "late") ui.notify(LEFT, "info");
			else if (what === "backed-out") ui.notify("know: nothing was done; it stays in /inbox", "info");
		} catch (err) {
			ui.notify(`know: ${action.label} failed: ${errorText(err)}`, "error");
		}
		return;
	}
}

export function registerInbox(pi: ExtensionAPI, client: Client): void {
	const link = new PersonLink(pi, client);
	let ui: ExtensionUIContext | null = null;
	/** The latest notification of each thing, by id: a later one replaces the earlier, and `/inbox` takes its actions from here. */
	const latest = new Map<string, Notification>();
	/** One notification's dialogs at a time, in arrival order. */
	let prompts: Promise<void> = Promise.resolve();
	/** What `/inbox` and `/block` last listed, for naming one by its number. */
	let listedItems: InboxItem[] = [];
	let listedBlocks: Block[] = [];

	const warn = (message: string): void => pi.logger.warn(message);

	/** What the dialogs put up on `surface` need of this session, as it stands when they are. */
	const dialogsOf = (surface: ExtensionUIContext): Dialogs => ({
		ui: surface,
		me: client.principal,
		agents: () => client.directory(),
		act: request => link.act(request),
		drew: (label, messages) =>
			// Drawn rather than shown in a dialog: a conversation is longer than a notice, and the
			// person keeps it in front of them while they decide. It never reaches the model.
			pi.sendMessage({
				customType: OUTPUT_TYPE,
				content: `${label}\n\n${messages.length === 0 ? "No messages." : messages.map(message => formatMessage(message, false)).join("\n\n")}`,
				display: true,
				excludeFromContext: true,
			}),
		warn,
	});

	/**
	 * What the notice says: knowd's title and body. The body carries what the person has to act on,
	 * the digits to give the other side among it; nothing is added here, and no digits are ever
	 * shown beside a field that asks for them.
	 */
	const headline = (notification: Notification): string => {
		const body = oneLine(notification.body, 600);
		return `know: ${notification.title}${body === "" ? "" : `\n${body}`}`;
	};

	/**
	 * How much of what arrives for the person this session may show at all ({@link queueCap}): it
	 * reads the directory for the person's other sessions, which only a session running a work
	 * queue needs. A worker that cannot reach the directory holds to its line and opens no dialog.
	 */
	const showsAtMost = async (): Promise<"ask" | "line" | "none"> => {
		const queue = client.workqueue;
		if (queue === null) return "ask";
		try {
			return queueCap(queue, await client.directory(), client.principal?.owner ?? null);
		} catch (err) {
			warn(`know: the other sessions of this person could not be listed: ${errorText(err)}`);
			return "line";
		}
	};

	/**
	 * Whether `notification` is this session's to show, and how: `ask` offers the person a choice,
	 * `line` says it in one passive line and asks nothing. Which of the two it is is knowd's to say
	 * ({@link asksPerson}), so that every client agrees on what interrupts a person, and `cap` what
	 * this session may make of that. Either way a session shows it only once it claimed it against
	 * the others on this machine. knowd sends a notification again when what it is about changes
	 * (an item answered elsewhere), and such a replacement offers no action: there is nothing left
	 * to tell the person.
	 */
	const toShow = (notification: Notification, cap: "ask" | "line" | "none"): "ask" | "line" | null => {
		if (cap === "none") return null;
		if (!asksPerson(notification)) {
			if (notification.item !== null && notification.item.state !== "new") return null;
			return claim(notification, client.sessionId ?? "", warn) ? "line" : null;
		}
		if (notification.actions.filter(action => action.op !== "").length === 0) return null;
		if (!claim(notification, client.sessionId ?? "", warn)) return null;
		return cap;
	};

	const watcher = {
		/** What waited before this session looked: told in one line, since nobody wants a queue of dialogs on start. */
		waiting(list: Notification[]): void {
			for (const notification of list) latest.set(notification.id, notification);
			void (async () => {
				const cap = await showsAtMost();
				const mine = list.filter(notification => asksPerson(notification) && toShow(notification, cap) !== null);
				if (mine.length === 0 || ui === null) return;
				const titles = mine.slice(0, 3).map(notification => notification.title);
				ui.notify(
					`know: ${mine.length === 1 ? "something waits" : `${mine.length} things wait`} for you: ${titles.join("; ")}${mine.length > titles.length ? "; and more" : ""}. /inbox shows what was written to you and lets you answer, set aside, block or hand it to an agent.`,
					"info",
				);
			})().catch(err => warn(`know: what waits for you could not be told: ${errorText(err)}`));
		},
		arrived(notification: Notification): void {
			latest.set(notification.id, notification);
			void (async () => {
				const how = toShow(notification, await showsAtMost());
				if (how === null) return;
				const dialogs = ui;
				if (dialogs === null) return;
				dialogs.notify(headline(notification), "info");
				// Shown and not asked: that one line is the whole of it. It is in /inbox like anything
				// else, and the person can act on it there; nothing here waits for them to.
				if (how === "line") return;
				prompts = prompts
					.then(async () => {
						// Replaced while it waited its turn: the later one is in the queue, or another session shows it.
						if (latest.get(notification.id) !== notification) return;
						// Every dialog of it carries who wrote and the first line of what they wrote
						// ({@link dialogTitle}) and stands for the same time: what the person decides on has
						// to be in front of them, and the notice beside it may long have scrolled away.
						await choose(dialogsOf(dialogs), notification, notification.actions, PROMPT_TIMEOUT_MS);
					})
					.catch(err => warn(`know: a notification could not be shown: ${errorText(err)}`));
			})().catch(err => warn(`know: a notification could not be shown: ${errorText(err)}`));
		},
	};

	const attach = (_event: unknown, ctx: ExtensionContext): void => {
		// Subagents have nobody in front of them, and a session without dialogs cannot offer the actions.
		if (ctx.agent.kind !== "main") return;
		client.bind(ctx);
		link.bind(ctx);
		if (!ctx.hasUI) return;
		ui = ctx.ui;
		if (!link.watching) pruneClaims();
		// Again for a session that was switched to: its person's connection is a new one.
		link.watch(watcher);
	};
	pi.on("session_start", attach);
	pi.on("session_switch", attach);
	pi.on("session_branch", attach);
	pi.on("session_shutdown", () => link.stop());

	/** Runs a command's body and reports what it throws, as the other commands do. */
	const run = async (ctx: ExtensionCommandContext, usage: string, body: () => Promise<void>): Promise<void> => {
		try {
			client.bind(ctx);
			link.bind(ctx);
			await body();
		} catch (err) {
			if (err instanceof UsageError) ctx.ui.notify(`${err.message}. Usage: ${usage}`, "warning");
			else ctx.ui.notify(errorText(err), "error");
		}
	};

	/** The item `word` names: by its number in the last list, its id, or the start of its id. */
	const itemArg = async (word: string): Promise<InboxItem> => {
		if (word === "") throw new UsageError("name the item by its number in the list or by its id");
		if (/^[0-9]{1,3}$/.test(word) && listedItems.length > 0) {
			const item = listedItems[Number(word) - 1];
			if (item === undefined) throw new UsageError(`the last list has no item ${word}`);
			return item;
		}
		const items = await link.request({ op: "inbox.list", state: "all", limit: 200 });
		const found = items.filter(item => item.id.startsWith(word.toLowerCase()));
		if (found.length !== 1) throw new UsageError(found.length === 0 ? `no inbox item ${word}; /inbox all lists them` : `${word} names ${found.length} items; give more of the id`);
		return found[0] as InboxItem;
	};

	/** The actions of an item: those knowd sent with its notification, else the standard four. */
	const actionsOf = (item: InboxItem): NotifyAction[] => {
		for (const notification of latest.values()) {
			if (notification.item?.id === item.id && notification.item.updated_at === item.updated_at) return notification.actions;
		}
		return itemActions(item);
	};

	const act = async (ctx: ExtensionCommandContext, command: string, action: NotifyAction, req: ActionRequest): Promise<void> => {
		showOutput(pi, ctx, command, outcome(action, await link.act(req)));
	};

	const standard = (item: InboxItem, id: NotifyAction["id"]): NotifyAction => {
		const action = itemActions(item).find(candidate => candidate.id === id);
		if (action === undefined) throw new Error(`no ${id} action`);
		return action;
	};

	pi.registerCommand("inbox", {
		description:
			"What was written to you (the person) through Know and waits for you: answer, set aside, block the sender for a time, or hand the conversation to an agent with an instruction (all, respond, dismiss, block, hand)",
		getArgumentCompletions: prefix => {
			if (prefix === "" || /\s/.test(prefix)) return null;
			const items = [
				{ value: "all", label: "all", description: "also what you answered, set aside or handed over" },
				{ value: "respond ", label: "respond", description: "answer an item: your text is posted in its conversation as you" },
				{ value: "dismiss ", label: "dismiss", description: "set an item aside without answering" },
				{ value: "block ", label: "block", description: "set an item aside and block its sender, for a time or until lifted" },
				{ value: "hand ", label: "hand", description: "give an item to an agent (`here`: this session's) with an optional instruction" },
			].filter(item => item.label.startsWith(prefix.toLowerCase()));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) =>
			run(ctx, INBOX_USAGE, async () => {
				const [word, rest] = shift(args);
				if (word === "" || word === "all") {
					if (rest !== "") throw new UsageError("`all` takes nothing after it");
					const items = await link.request({ op: "inbox.list", state: word === "all" ? "all" : "open" });
					listedItems = items;
					const owner = client.project.owner();
					if (items.length === 0) {
						return showOutput(pi, ctx, `/inbox ${word}`.trim(), word === "all" ? `Nothing was written to ${owner} yet.` : `Nothing waits for ${owner}. /inbox all also shows what was answered, set aside or handed over.`);
					}
					showOutput(
						pi,
						ctx,
						`/inbox ${word}`.trim(),
						[
							`${word === "all" ? "Written to" : "Waiting for"} ${owner}, latest first:`,
							"",
							items.map((item, index) => formatItem(item, index + 1)).join("\n\n"),
							"",
							"/inbox respond <item> <text> answers as you; /inbox dismiss <item> sets it aside; /inbox block <item> [<time>] also blocks who wrote; /inbox hand <item> <agent>|here|new [<instruction>] gives it to an agent. The agent of this session sees none of this unless you hand it over.",
						].join("\n"),
					);
					const open = items.filter(item => item.state === "new");
					if (!ctx.hasUI || open.length === 0) return;
					const labels = new Map(open.map(item => [`${items.indexOf(item) + 1}. ${item.from.handle}: ${oneLine(item.last.body, 80) || "(no text)"}`, item]));
					const none = "Nothing now";
					const picked = await ctx.ui.select("Act on which one?", [...labels.keys(), none]);
					const item = picked === undefined ? undefined : labels.get(picked);
					if (item !== undefined) await choose(dialogsOf(ctx.ui), { from: item.from, title: `From ${item.from.handle}`, body: item.last.body }, actionsOf(item));
					return;
				}
				const [first, more] = shift(rest);
				if (word === "respond") {
					const item = await itemArg(first);
					if (more === "") throw new UsageError("give the text of your answer");
					return act(ctx, `/inbox respond ${first}`, standard(item, "respond"), { op: "inbox.respond", id: item.id, body: more });
				}
				if (word === "dismiss") {
					const item = await itemArg(first);
					if (more !== "") throw new UsageError("dismiss takes the item alone");
					return act(ctx, `/inbox dismiss ${first}`, standard(item, "dismiss"), { op: "inbox.dismiss", id: item.id });
				}
				if (word === "block") {
					const item = await itemArg(first);
					const length = more === "" ? undefined : seconds(more);
					if (length === null) throw new UsageError(`"${more}" is not a length of time of at least a minute`);
					return act(ctx, `/inbox block ${first} ${more}`.trim(), standard(item, "block"), {
						op: "inbox.dismiss",
						id: item.id,
						block: { what: "principal", for_seconds: length },
					});
				}
				if (word === "hand") {
					const item = await itemArg(first);
					const [target, prompt] = shift(more);
					if (target === "") throw new UsageError("say whom to hand it to: an agent, `here` for this session's agent, or `new` for a new session");
					const to = target === "new" ? undefined : target === "here" ? (await client.identify()).id : principalArg(target);
					return act(ctx, `/inbox hand ${first} ${target}`, standard(item, "hand"), {
						op: "inbox.hand",
						id: item.id,
						to,
						prompt: prompt === "" ? undefined : prompt,
					});
				}
				throw new UsageError(`unknown: /inbox ${word}`);
			}),
	});

	pi.registerCommand("block", {
		description:
			"Refuse a sender at the door: what a blocked agent, person or instance asks of this Know instance is refused and logged, and nothing of it reaches you or your agents; for a time or until lifted (all, person, instance, lift)",
		getArgumentCompletions: prefix => {
			if (prefix === "" || /\s/.test(prefix)) return null;
			const items = [
				{ value: "all", label: "all", description: "also blocks that ended or were lifted" },
				{ value: "person ", label: "person", description: "block a person with all their instances and the agents that work for them" },
				{ value: "instance ", label: "instance", description: "block a whole linked instance, by the name this instance has for it" },
				{ value: "lift ", label: "lift", description: "end a block" },
			].filter(item => item.label.startsWith(prefix.toLowerCase()));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) =>
			run(ctx, BLOCK_USAGE, async () => {
				const [word, rest] = shift(args);
				if (word === "" || word === "all") {
					if (rest !== "") throw new UsageError("`all` takes nothing after it");
					const blocks = await link.request({ op: "block.list", all: word === "all" });
					listedBlocks = blocks;
					return showOutput(
						pi,
						ctx,
						`/block ${word}`.trim(),
						blocks.length === 0
							? "Nobody is blocked. /block <who> [<time>] blocks one agent or person; /block person <who> a person with everything of theirs; /block instance <name> a whole instance."
							: [
									`${word === "all" ? "Blocks of this instance, ended ones included" : "Blocked on this instance"}; what a blocked sender asks is refused and logged, and reaches nobody:`,
									"",
									blocks.map((block, index) => formatBlock(block, index + 1)).join("\n\n"),
									"",
									"/block lift <block> ends one (by its number here or its id).",
								].join("\n"),
					);
				}
				if (word === "lift") {
					const [named, extra] = shift(rest);
					if (named === "" || extra !== "") throw new UsageError("name one block by its number in the list or by its id");
					const id = /^[0-9]{1,3}$/.test(named) ? listedBlocks[Number(named) - 1]?.id : named;
					if (id === undefined || !UUID.test(id)) throw new UsageError(`"${named}" is neither a number of the last /block list nor a block's id`);
					const block = await link.request({ op: "block.lift", id });
					return showOutput(pi, ctx, `/block lift ${named}`, `Lifted:\n${formatBlock(block, 1)}\nWhat they send reaches this instance again, as far as grants allow.`);
				}
				const what = word === "person" || word === "instance" ? word : "principal";
				const [who, tail] = what === "principal" ? [word, rest] : shift(rest);
				if (who === "") throw new UsageError(`name the ${what} to block`);
				const [maybeTime, afterTime] = shift(tail);
				const length = seconds(maybeTime);
				const reason = (length === null ? tail : afterTime).trim();
				const block = await link.request({
					op: "block.create",
					...(what === "instance" ? { instance: who } : what === "person" ? { person: principalArg(who) } : { principal: principalArg(who) }),
					for_seconds: length ?? undefined,
					reason: reason === "" ? undefined : reason,
				});
				listedBlocks = [block];
				showOutput(
					pi,
					ctx,
					`/block ${word} ${what === "principal" ? "" : who}`.trim(),
					`${formatBlock(block, 1)}\nFrom now on, what they ask of this instance is refused at the door and logged; nothing reaches you or your agents, and they are told only that they are blocked. /block lift 1 ends it.`,
				);
			}),
	});
}
