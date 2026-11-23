/** One omp session's connection to knowd: requests, reconnects, and push delivery into the session. */
import { basename, dirname } from "node:path";
import type {
	DmPush,
	EventPush,
	Identity,
	MessagePush,
	Op,
	Principal,
	RequestInput,
	ResponseFrame,
	Results,
	ServerPush,
} from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export const KNOWD_URL = process.env.KNOW_URL ?? "ws://127.0.0.1:7575/ws";
const GIT_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** Longest `title` the protocol takes in `hello` and `session.update`. */
const TITLE_MAX = 200;

/** The pushes that are injected into the session: all but the activity pushes of `watch`. */
export type SessionPush = EventPush | MessagePush | DmPush;

/** How the session reacts to a pushed entry, channel message or direct message. */
export interface PushHandlers {
	/** Runs before the push is injected, e.g. to load the tools the agent needs to act on it. */
	prepare(push: SessionPush): Promise<void>;
	/** Text shown to the agent. */
	event(push: EventPush): string;
	message(push: MessagePush): string;
	/** Async: a message about an access request is explained from that request's current state. */
	dm(push: DmPush): Promise<string>;
}

/** A tool result holding one text block. */
export function text(value: string): { content: [{ type: "text"; text: string }] } {
	return { content: [{ type: "text", text: value }] };
}

/** A scope that admits everyone; it is the default and is not worth showing. */
export function isPublic(scope: readonly string[]): boolean {
	return scope.includes("*");
}

/** Who a scope admits, as a phrase for tool results. */
export function readers(scope: readonly string[]): string {
	return isPublic(scope) ? "everyone" : `${scope.join(", ")} (and its creator and people)`;
}

/** The selector forms of a scope, for tool parameter descriptions. */
export const SCOPE_SELECTORS =
	"`*` (everyone), `<project>/*` (every agent of a project, e.g. `billing/*`), `<project>/<name>` (one agent, by the principal id know_agents shows, e.g. `billing/main`), `@<group>` (a named group; know_access op=groups lists them)";

interface Pending {
	resolve(result: unknown): void;
	reject(err: Error): void;
	timer: Timer;
}

/** A push reduced to what delivery needs. */
interface Delivery {
	/** The feed it came from; redeliveries are dropped per feed. */
	feed: string;
	seq: number;
	/** `customType` of the injected session message. */
	customType: string;
	/** Text of the injected session message; only asked for when the push is not a redelivery. */
	content(): string | Promise<string>;
	ack: RequestInput;
}

/** The session `bind` pointed the client at. */
interface Bound {
	/** Session id sent in `hello`. */
	id: string;
	cwd: string;
	/** omp's agent definition name, e.g. `main` or `explore`. */
	agentName: string;
	/** Whether it is a top-level session rather than a subagent's. */
	main: boolean;
	/** The identity derived for this session; resolved on first need and reused for every reconnect. */
	derived: Promise<AgentIdentity> | null;
}

/** An agent's identity: the only kind an omp session declares. */
export type AgentIdentity = Extract<Identity, { kind: "agent" }>;

/** The identity knowd gave a session in place of the one it asked for. */
export interface Assignment {
	identity: AgentIdentity;
	/** The derived identity the session asked for, which another connected session held. */
	wanted: AgentIdentity;
}

/**
 * Where the identity a session declares comes from:
 * - `derived` from the repository name and the agent's role;
 * - `assigned` by knowd, because another connected session held the derived one;
 * - `environment` when KNOW_PROJECT or KNOW_AGENT replaced either part of the derived one;
 * - `chosen` with `setIdentity`.
 */
export type IdentityOrigin = "derived" | "assigned" | "environment" | "chosen";

export interface DeclaredIdentity {
	identity: AgentIdentity;
	origin: IdentityOrigin;
	/** For `assigned`: the derived identity that was asked for first. Null otherwise. */
	wanted: AgentIdentity | null;
	/**
	 * Whether `hello` asks for an identity no other connected session holds. A top-level session
	 * does unless its identity was named explicitly (`environment`, `chosen`): whoever named it
	 * asked for that one. Subagents of one role share a principal.
	 */
	exclusive: boolean;
}

function sameIdentity(a: AgentIdentity | null, b: AgentIdentity | null): boolean {
	return a === b || (a !== null && b !== null && a.project === b.project && a.name === b.name);
}

/** The requests that create something with a scope; the session default scope stands in for a missing one. */
const SCOPED_CREATES: Partial<Record<Op, true>> = {
	"entry.put": true,
	"entry.bulk": true,
	"channel.create": true,
	"task.create": true,
};

/**
 * One segment of a principal id (`Slug` in @know/protocol). The daemon's 004 migration applies
 * the same rule to pre-identity rows, so an agent keeps its principal across the upgrade.
 */
function slug(value: string): string {
	const cleaned = value
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.slice(0, 80);
	return cleaned || "unknown";
}

export class Client {
	readonly #pi: ExtensionAPI;
	readonly #handlers: PushHandlers;
	#ctx: ExtensionContext | null = null;
	#session: Bound | null = null;
	#ws: WebSocket | null = null;
	/** Settles once `hello` is answered on the current socket. */
	#ready: Promise<void> | null = null;
	readonly #pending = new Map<number, Pending>();
	#nextId = 1;
	/** Reconnect in the background: set for main sessions and any session that follows a feed. */
	#persistent = false;
	#shutDown = false;
	#retryMs = RECONNECT_MIN_MS;
	#retryTimer: Timer | null = null;
	/** Highest seq delivered per feed, to drop at-least-once redeliveries. */
	readonly #delivered = new Map<string, number>();
	/** Pushes are injected one at a time, in arrival order. */
	#deliveries: Promise<void> = Promise.resolve();
	/** Who knowd says this session acts as; known once a request has been answered. */
	#principal: Principal | null = null;
	/** Set by `setIdentity`: who this session acts as instead of its derived identity. */
	#chosen: AgentIdentity | null = null;
	/** What knowd assigned this session, by `hello` or as `setIdentity` restored it. */
	#assigned: Assignment | null = null;
	/**
	 * Called when knowd answers `hello` with another identity than the one asked for. Whoever keeps
	 * the session's state records the assignment and hands it back through `setIdentity` on resume.
	 */
	onAssigned: ((assignment: Assignment, ctx: ExtensionContext) => void) | null = null;
	/** The title knowd has for the current connection; null when it has to be told again. */
	#sentTitle: string | null = null;
	/** What this session's work queue takes, as the directory is to show it; null without a queue. */
	#workqueue: string | null = null;
	/** The work queue knowd has for the current connection; undefined when it has to be told. */
	#sentWorkqueue: string | null | undefined = undefined;
	/** Counts changes of who this session acts as, to tell which principal a queued direct message was pushed for. */
	#identityEpoch = 0;
	/** Whether `hello` has been answered on the current socket. */
	#connected = false;
	#lastHello: Results["hello"] | null = null;
	/**
	 * The scope given to what this session creates without one (`entry.put`, `entry.bulk`,
	 * `channel.create`, `task.create`, whoever sends them); null leaves the daemon's defaults in place.
	 */
	defaultScope: readonly string[] | null = null;

	constructor(pi: ExtensionAPI, handlers: PushHandlers) {
		this.#pi = pi;
		this.#handlers = handlers;
	}

	/** Points the client at `ctx`'s session; a changed session id or cwd drops the old connection. */
	bind(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		const id = ctx.agent.kind === "sub" ? `${sessionId}/${ctx.agent.id}` : sessionId;
		this.#ctx = ctx;
		if (this.#session?.id === id && this.#session.cwd === ctx.cwd) return;
		this.#session = { id, cwd: ctx.cwd, agentName: ctx.agent.name, main: ctx.agent.kind === "main", derived: null };
		this.#lastHello = null;
		this.#reset("the session changed");
	}

	/**
	 * The name of the repository `cwd` belongs to, or null outside one. Asks for the common git
	 * dir rather than the toplevel so that a linked worktree (omp isolates subagents in them)
	 * reports the main repository, keeping its agents in the same project.
	 */
	async #repositoryName(cwd: string): Promise<string | null> {
		try {
			const result = await this.#pi.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
				cwd,
				timeout: GIT_TIMEOUT_MS,
			});
			const gitDir = result.code === 0 ? result.stdout.trim() : "";
			if (!gitDir) return null;
			// `<repo>/.git` for a checkout; a bare repository is its own directory, usually `<repo>.git`.
			return basename(gitDir) === ".git" ? basename(dirname(gitDir)) : basename(gitDir).replace(/\.git$/, "");
		} catch {
			return null;
		}
	}

	/** The identity a session has unless one is chosen for it. Never rejects: without git or a repository the cwd names the project. */
	async #derive(session: Bound): Promise<AgentIdentity> {
		const named =
			process.env.KNOW_PROJECT || (await this.#repositoryName(session.cwd)) || basename(session.cwd);
		const project = slug(named);
		return {
			kind: "agent",
			// `user` is reserved for people.
			project: project === "user" ? "user-project" : project,
			name: slug(process.env.KNOW_AGENT || session.agentName),
		};
	}

	async #declare(session: Bound): Promise<DeclaredIdentity> {
		if (this.#chosen !== null) return { identity: this.#chosen, origin: "chosen", wanted: null, exclusive: false };
		session.derived ??= this.#derive(session);
		const derived = await session.derived;
		if (process.env.KNOW_PROJECT || process.env.KNOW_AGENT) {
			return { identity: derived, origin: "environment", wanted: null, exclusive: false };
		}
		const assigned = this.#assigned;
		// An assignment stands in for one derived identity: a session that would no longer derive it
		// (the repository was renamed, say) asks under its new name instead.
		if (session.main && assigned !== null && sameIdentity(assigned.wanted, derived)) {
			return { identity: assigned.identity, origin: "assigned", wanted: derived, exclusive: true };
		}
		return { identity: derived, origin: "derived", wanted: null, exclusive: session.main };
	}

	/** Who this session declares itself to be in `hello`, and where that comes from. */
	declared(): Promise<DeclaredIdentity> {
		const session = this.#session;
		if (!session) return Promise.reject(new Error("know: no session bound yet"));
		return this.#declare(session);
	}

	/**
	 * Sets what the session's own state says about its identity: `chosen` makes it act as that
	 * identity instead of its derived one, and `assigned` is what knowd gave it earlier, asked for
	 * again so that the session keeps it. With neither it asks for its derived identity. `hello`
	 * binds a connection to one principal, so a change drops the connection, and a session that
	 * stays connected reconnects at once. The daemon re-points the session at the new principal:
	 * its subscriptions and channel memberships stay, its inbox becomes that principal's.
	 */
	setIdentity(chosen: AgentIdentity | null, assigned: Assignment | null = null): void {
		const current = this.#assigned;
		const unchanged =
			sameIdentity(this.#chosen, chosen) &&
			sameIdentity(current?.identity ?? null, assigned?.identity ?? null) &&
			sameIdentity(current?.wanted ?? null, assigned?.wanted ?? null);
		if (unchanged) return;
		this.#chosen = chosen;
		this.#assigned = assigned;
		this.#forgetPrincipal();
		this.#lastHello = null;
		this.#reset("the session's identity changed");
		if (this.#persistent && !this.#shutDown && this.#session) void this.#connect().catch(() => {});
	}

	/** The session stops being the principal it was: nothing pushed for that one is this session's any more. */
	#forgetPrincipal(): void {
		this.#identityEpoch++;
		this.#principal = null;
		// The inbox cursor is the principal's: the old one's must not hide the new one's unread messages.
		this.#delivered.delete("dm");
	}

	/** What a top-level session is working on, as omp titles it. Subagents and untitled sessions have none. */
	#title(session: Bound): string | undefined {
		if (!session.main) return undefined;
		try {
			return this.#pi.getSessionName()?.trim().slice(0, TITLE_MAX) || undefined;
		} catch {
			// The title is a courtesy to other agents: a session whose name cannot be read still connects.
			return undefined;
		}
	}

	/**
	 * Tells knowd the session's title if it differs from the one knowd has. omp titles a session
	 * some time after its first exchange and announces no change, so this is called whenever a
	 * turn ends. Never throws and waits for nothing; while disconnected, the next `hello` carries it.
	 */
	syncTitle(): void {
		const session = this.#session;
		if (!session?.main || !this.#connected) return;
		const title = this.#title(session) ?? "";
		if (title === this.#sentTitle) return;
		this.#sentTitle = title;
		this.#send({ op: "session.update", title }).catch(() => {
			// Told again at the next check, or by the next `hello`.
			this.#sentTitle = null;
		});
	}

	/**
	 * Says whether this session runs a work queue and what it takes: knowd shows that in the
	 * directory while the session is connected. Every `hello` carries it, so it survives reconnects.
	 */
	setWorkqueue(workqueue: string | null): void {
		this.#workqueue = workqueue;
		this.#syncWorkqueue();
	}

	/** Tells knowd of the work queue if what it has differs; the next `hello` does while disconnected. */
	#syncWorkqueue(): void {
		const workqueue = this.#workqueue;
		if (!this.#connected || workqueue === this.#sentWorkqueue) return;
		this.#sentWorkqueue = workqueue;
		this.#send({ op: "session.update", workqueue }).catch(err => {
			this.#sentWorkqueue = undefined;
			this.#pi.logger.warn(`know: the directory was not told of this session's work queue: ${err}`);
		});
	}

	async #hello(ws: WebSocket, session: Bound): Promise<Results["hello"]> {
		const asked = await this.#declare(session);
		// #send writes to the current socket, which may have replaced `ws` while git ran.
		if (this.#ws !== ws) throw new Error("knowd connection was replaced before hello");
		const title = this.#title(session);
		const workqueue = this.#workqueue;
		const hello = await this.#send({
			op: "hello",
			session: session.id,
			identity: asked.identity,
			exclusive: asked.exclusive,
			cwd: session.cwd,
			title,
			workqueue: workqueue ?? undefined,
		});
		this.#sentTitle = title ?? "";
		this.#sentWorkqueue = workqueue;
		const { principal } = hello;
		// A reconnect can be answered with another identity than the session had, as below.
		if (this.#principal !== null && this.#principal.id !== principal.id) this.#forgetPrincipal();
		if (asked.exclusive && principal.project !== null) {
			const given: AgentIdentity = { kind: "agent", project: principal.project, name: principal.name };
			// Asked exclusively, knowd answers with another name when a connected session holds this one.
			if (!sameIdentity(asked.identity, given)) {
				const assignment: Assignment = { identity: given, wanted: asked.wanted ?? asked.identity };
				this.#assigned = assignment;
				const ctx = this.#ctx;
				if (ctx) this.#guard(() => this.onAssigned?.(assignment, ctx));
			}
		}
		return hello;
	}

	/** Connects now and keeps reconnecting, so pushes arrive without a tool call first. */
	start(): void {
		this.#persistent = true;
		this.#shutDown = false;
		void this.#connect().catch(() => {});
	}

	shutdown(): void {
		this.#shutDown = true;
		if (this.#retryTimer !== null) this.#ctx?.clearTimer(this.#retryTimer);
		this.#retryTimer = null;
		this.#reset("the session shut down");
	}

	/** This session's own principal, or null before its first answered request. */
	get principal(): Principal | null {
		return this.#principal;
	}

	/** Whether this session is connected to knowd and identified to it right now. */
	get connected(): boolean {
		return this.#connected;
	}

	/**
	 * What knowd answered this session's latest `hello` with: its subscriptions and channel
	 * memberships as they were then. Null before the first, and once the session or its identity changed.
	 */
	get lastHello(): Results["hello"] | null {
		return this.#lastHello;
	}

	/** This session's own principal, connecting first when no request has been answered yet. */
	async identify(): Promise<Principal> {
		await this.#connect();
		const principal = this.#principal;
		if (principal === null) throw new Error(`knowd at ${KNOWD_URL} did not say who this session is`);
		return principal;
	}

	async request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		await this.#connect();
		return this.#send(this.#scoped(req));
	}

	#scoped<R extends RequestInput>(req: R): R {
		const scope = this.defaultScope;
		if (scope === null || SCOPED_CREATES[req.op] !== true) return req;
		if ("scope" in req && req.scope !== undefined) return req;
		// A revision keeps its entry's scope: `entry.put` takes one only when creating.
		if ("update" in req && req.update === true) return req;
		return { ...req, scope: [...scope] };
	}

	#send<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`not connected to knowd at ${KNOWD_URL}`));
		const id = this.#nextId++;
		// The daemon answers each request with that op's result type (see @know/protocol Results).
		const { promise, resolve, reject } = Promise.withResolvers<Results[R["op"]]>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`knowd did not answer ${req.op} within ${REQUEST_TIMEOUT_MS / 1000}s`));
		}, REQUEST_TIMEOUT_MS);
		this.#pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
		ws.send(JSON.stringify({ id, req }));
		return promise;
	}

	#connect(): Promise<void> {
		if (this.#ready) return this.#ready;
		const session = this.#session;
		if (!session) return Promise.reject(new Error("know: no session bound yet"));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const ws = new WebSocket(KNOWD_URL);
		this.#ws = ws;
		this.#ready = promise;
		// These callbacks run outside omp's handler isolation, where a throw is fatal to the whole
		// session, so each body is guarded.
		ws.onopen = () =>
			this.#guard(() => {
				this.#hello(ws, session).then(
					hello => {
						this.#principal = hello.principal;
						this.#lastHello = hello;
						this.#connected = true;
						// It may have changed while `hello` was on its way.
						this.#syncWorkqueue();
						this.#retryMs = RECONNECT_MIN_MS;
						if (hello.subscriptions.length > 0 || hello.channels.length > 0) this.#persistent = true;
						resolve();
					},
					err => {
						reject(err);
						ws.close();
					},
				);
			});
		ws.onmessage = event =>
			this.#guard(() => {
				// A frame from a socket #reset replaced belongs to a connection, and possibly an identity,
				// this session no longer has.
				if (this.#ws === ws) this.#onFrame(JSON.parse(String(event.data)));
			});
		ws.onclose = () =>
			this.#guard(() => {
				reject(new Error(`knowd is unreachable at ${KNOWD_URL} (is the know compose stack up?)`));
				// A socket replaced by #reset is no longer ours to react to.
				if (this.#ws !== ws) return;
				this.#reset("the connection to knowd was lost");
				this.#scheduleReconnect();
			});
		return promise;
	}

	/** Forgets the current socket, if any, and fails its in-flight requests. */
	#reset(reason: string): void {
		const ws = this.#ws;
		this.#ws = null;
		this.#ready = null;
		this.#connected = false;
		this.#sentTitle = null;
		this.#sentWorkqueue = undefined;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error(`knowd request abandoned: ${reason}`));
		}
		this.#pending.clear();
		ws?.close();
	}

	#scheduleReconnect(): void {
		if (!this.#persistent || this.#shutDown || !this.#ctx) return;
		this.#retryTimer = this.#ctx.setTimeout(() => {
			this.#retryTimer = null;
			void this.#connect().catch(() => {});
		}, this.#retryMs);
		this.#retryMs = Math.min(this.#retryMs * 2, RECONNECT_MAX_MS);
	}

	#onFrame(frame: unknown): void {
		if (typeof frame !== "object" || frame === null) return;
		if ("push" in frame) {
			// knowd is the trusted peer; its frames follow @know/protocol.
			const push = frame as ServerPush;
			// Activity pushes answer `watch`, which this client never sends.
			if (push.push === "activity") return;
			const epoch = this.#identityEpoch;
			this.#deliveries = this.#deliveries
				.then(() => this.#deliver(push, epoch))
				.catch(err => this.#pi.logger.warn(`know: push delivery failed: ${err}`));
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

	#delivery(push: SessionPush): Delivery {
		if (push.push === "event") {
			const seq = push.entry.seq;
			return {
				feed: `sub:${push.sub}`,
				seq,
				customType: "know.event",
				content: () => this.#handlers.event(push),
				ack: { op: "ack", sub: push.sub, seq },
			};
		}
		const seq = push.message.seq;
		if (push.push === "dm") {
			return {
				// One inbox per principal: every direct message to it shares a cursor.
				feed: "dm",
				seq,
				customType: "know.dm",
				content: () => this.#handlers.dm(push),
				ack: { op: "dm.ack", seq },
			};
		}
		return {
			feed: `channel:${push.channel}`,
			seq,
			customType: "know.message",
			content: () => this.#handlers.message(push),
			ack: { op: "channel.ack", channel: push.channel, seq },
		};
	}

	/** Injects a pushed entry or message into the session, then advances its feed's durable cursor. */
	async #deliver(push: SessionPush, epoch: number): Promise<void> {
		// A direct message is addressed to a principal: one pushed before `setIdentity` is no longer
		// this session's to show, and recording or acknowledging it would move the new principal's
		// inbox cursor past messages it has not seen. Left alone, it stays unread for its recipient.
		if (push.push === "dm" && epoch !== this.#identityEpoch) return;
		const { feed, seq, customType, content, ack } = this.#delivery(push);
		if ((this.#delivered.get(feed) ?? 0) < seq) {
			await this.#handlers.prepare(push);
			const body = await content();
			// The identity may also have changed during the awaits above.
			if (push.push === "dm" && epoch !== this.#identityEpoch) return;
			this.#pi.sendMessage(
				{ customType, content: body, display: true, details: push, attribution: "agent" },
				push.deliver === "nextTurn" ? { deliverAs: "nextTurn" } : { deliverAs: push.deliver, triggerTurn: true },
			);
			this.#delivered.set(feed, seq);
		}
		await this.request(ack);
	}

	#guard(body: () => void): void {
		try {
			body();
		} catch (err) {
			this.#pi.logger.warn(`know: ${err}`);
		}
	}
}
