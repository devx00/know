/** One omp session's connection to knowd: requests, reconnects, and push delivery into the session. */
import { basename, dirname } from "node:path";
import type {
	DmPush,
	EventPush,
	Identity,
	MessagePush,
	Principal,
	RequestInput,
	ResponseFrame,
	Results,
	ServerPush,
} from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const KNOWD_URL = process.env.KNOW_URL ?? "ws://127.0.0.1:7575/ws";
const GIT_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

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
	/** Resolved on the first connect and reused for every reconnect of this session. */
	identity: Promise<Identity> | null;
}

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
		this.#session = { id, cwd: ctx.cwd, agentName: ctx.agent.name, identity: null };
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

	/** Who this session acts as. Never rejects: without git or a repository the cwd names the project. */
	async #identify(session: Bound): Promise<Identity> {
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

	async #hello(ws: WebSocket, session: Bound): Promise<Results["hello"]> {
		session.identity ??= this.#identify(session);
		const identity = await session.identity;
		// #send writes to the current socket, which may have replaced `ws` while git ran.
		if (this.#ws !== ws) throw new Error("knowd connection was replaced before hello");
		return this.#send({ op: "hello", session: session.id, identity, cwd: session.cwd });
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

	/** This session's own principal, connecting first when no request has been answered yet. */
	async identify(): Promise<Principal> {
		await this.#connect();
		const principal = this.#principal;
		if (principal === null) throw new Error(`knowd at ${KNOWD_URL} did not say who this session is`);
		return principal;
	}

	async request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		await this.#connect();
		return this.#send(req);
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
		ws.onmessage = event => this.#guard(() => this.#onFrame(JSON.parse(String(event.data))));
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
			this.#deliveries = this.#deliveries
				.then(() => this.#deliver(push))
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
	async #deliver(push: SessionPush): Promise<void> {
		const { feed, seq, customType, content, ack } = this.#delivery(push);
		if ((this.#delivered.get(feed) ?? 0) < seq) {
			await this.#handlers.prepare(push);
			this.#pi.sendMessage(
				{ customType, content: await content(), display: true, details: push, attribution: "agent" },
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
