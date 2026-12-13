/** One omp session's connection to knowd: requests, reconnects, and push delivery into the session. */
import { basename, dirname } from "node:path";
import type {
	EventPush,
	Identity,
	MessagePush,
	Op,
	Origin,
	Principal,
	PrincipalInfo,
	RequestInput,
	ResponseFrame,
	Results,
	ServerPush,
	SessionState,
} from "@know/protocol";
import { CLIENT_PROTOCOL } from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Homes, merged, type SearchInput } from "./federation.ts";
import { Project } from "./project.ts";

const GIT_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** Longest `title` the protocol takes in `hello` and `session.update`. */
const TITLE_MAX = 200;
/**
 * How long a changed state waits before knowd is told. What the session does can flip within a
 * moment (a run ends and the next push starts another): only what it settled on is worth showing.
 */
const STATE_SETTLE_MS = 1_000;
/** `ChannelName`s with this prefix are direct channels: the protocol reserves it for them. */
const DIRECT_PREFIX = "direct-";

/** What makes two states the same to knowd. */
function stateKey(state: SessionState): string {
	return `${state.status}\n${state.detail ?? ""}\n${state.task ?? ""}`;
}

/** The pushes that are injected into the session: all but the activity pushes of `watch`. */
export type SessionPush = EventPush | MessagePush;

/** How the session reacts to a pushed entry or message. */
export interface PushHandlers {
	/** Runs before the push is injected, e.g. to load the tools the agent needs to act on it. */
	prepare(push: SessionPush): Promise<void>;
	/** Text shown to the agent. */
	event(push: EventPush): string;
	/** Async: a direct message is explained from the current state of its channel and of the request or task it is about. */
	message(push: MessagePush): Promise<string>;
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
	"`*` (everyone), `<project>/*` (every agent of a project, its main one included, e.g. `api/*`), `<project>` (the project's main agent alone, e.g. `api`), `<project>/<name>` (one other agent, by the handle know_agents shows, e.g. `api/review`), `@<group>` (a named group; know_access op=groups lists them)";

/** The ways a tool parameter may name a principal, for parameter descriptions. */
export const PRINCIPAL_FORMS =
	"its handle as know_agents shows it (`api` is the main agent of the project api, `api/review` another agent of it, `user/sam` a person), an address (`@sam`: the person sam wherever they are, or the main agent of a project of that name; `@sam:laptop`: sam at the linked instance laptop; `@sam:laptop/api` or `@sam:laptop/api/review`: an agent working for sam there; `@api/review`: an agent here; `@<uuid>`: anyone by id), or its id (a UUID), which still names it after a rename";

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
	/** The identity this session has by itself; resolved on first need and reused for every reconnect. */
	derived: Promise<OwnIdentity> | null;
}

/** An agent's identity: the only kind an omp session declares. */
export type AgentIdentity = Extract<Identity, { kind: "agent" }>;

/** `MAIN_AGENT` of @know/protocol: the name of a project's main agent, which its handle leaves out. */
export const MAIN_AGENT = "main";

/**
 * `principalHandle` of @know/protocol for an agent, restated because that package is imported
 * for types only (omp loads these files with no dependencies): `<project>` for the main agent,
 * `<project>/<name>` for any other.
 */
export function agentHandle(identity: AgentIdentity): string {
	return identity.name === MAIN_AGENT ? identity.project : `${identity.project}/${identity.name}`;
}

/** A handle as sessions recorded it before the main agent's lost its `/main`, read as the handle it is now. */
export function currentHandle(handle: string): string {
	return handle.endsWith(`/${MAIN_AGENT}`) ? handle.slice(0, -MAIN_AGENT.length - 1) : handle;
}

/** The identity knowd gave a session in place of the one it asked for. */
export interface Assignment {
	identity: AgentIdentity;
	/** The identity the session asked for, which another connected session held. */
	wanted: AgentIdentity;
}

/**
 * Where the identity a session has by itself comes from: `derived` from the repository name and
 * the agent's role, or with either part replaced by KNOW_PROJECT or KNOW_AGENT (`environment`),
 * or else by `identity.project` or `identity.name` of the configuration (`config`).
 */
export type OwnOrigin = "derived" | "environment" | "config";

interface OwnIdentity {
	identity: AgentIdentity;
	origin: OwnOrigin;
	/** Whether the agent's name was given (KNOW_AGENT, `identity.name`) rather than taken from its role. */
	named: boolean;
}

/**
 * Where the identity a session declares comes from: its own (see {@link OwnOrigin}), `assigned`
 * by knowd because another connected session held its own, or `chosen` with `setIdentity`.
 */
export type IdentityOrigin = OwnOrigin | "assigned" | "chosen";

export interface DeclaredIdentity {
	identity: AgentIdentity;
	origin: IdentityOrigin;
	/** For `assigned`: the identity that was asked for first, and where that came from. Null otherwise. */
	wanted: { identity: AgentIdentity; origin: OwnOrigin } | null;
	/**
	 * Whether `hello` asks for an identity no other connected session holds. A top-level session
	 * does unless its name was given explicitly (`chosen`, KNOW_AGENT, `identity.name`): whoever
	 * named it asked for that one. Naming only the project leaves two sessions of it distinct.
	 * Subagents of one role share a principal.
	 */
	exclusive: boolean;
}

function sameIdentity(a: AgentIdentity | null, b: AgentIdentity | null): boolean {
	return a === b || (a !== null && b !== null && a.project === b.project && a.name === b.name);
}

/** What a session creates with a scope; each kind has its own default in the configuration (`scope.<kind>`). */
export type ScopeKind = "entries" | "tasks" | "channels";

/** The requests that create something with a scope; the default scope of their kind stands in for a missing one. */
const SCOPED_CREATES: Partial<Record<Op, ScopeKind>> = {
	"entry.put": "entries",
	"entry.bulk": "entries",
	"channel.create": "channels",
	"task.create": "tasks",
};

/** The selectors among `candidates` that an error message of knowd names. */
function namedIn(message: string, candidates: readonly string[]): string[] {
	const words = new Set(message.split(/[\s,;:()`"']+/));
	return candidates.filter(selector => words.has(selector) || words.has(`${selector}.`));
}

/**
 * One segment of a principal's handle (`Slug` in @know/protocol). The daemon's 004 migration applies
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

/**
 * The principal a session was given: its `id`, which is who the session is whatever that principal
 * is called, and the handle the session `declared` to be given it. `hello` names the id for as
 * long as the session declares that handle, so that a rename takes nothing from it; a session
 * that declares another handle (its environment or configuration changed) asks to be someone else.
 */
export interface Self {
	id: string;
	declared: string;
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
	/**
	 * Who this session is, whatever handle that principal has now: kept from `hello`, or handed back
	 * through `setIdentity` on resume. Null until either, and once the session or its identity changed.
	 */
	#self: Self | null = null;
	/**
	 * Called when `hello` gave the session a principal that its state does not have yet. Whoever
	 * keeps that state records it and hands it back through `setIdentity`.
	 */
	onIdentified: ((self: Self, ctx: ExtensionContext) => void) | null = null;

	/** Told once per run when this extension's client protocol is behind the daemon's. */
	onStale: ((notice: string, ctx: ExtensionContext) => void) | null = null;
	#toldStale = false;
	/**
	 * Called when this session's principal turns out to have another handle than the session knew
	 * (`was`). Nothing about the session changes: it is still found by its id.
	 */
	onRenamed: ((principal: Principal, was: string, ctx: ExtensionContext) => void) | null = null;
	/** Handles by principal id, as knowd last gave them: what an `owner` id is shown as. */
	readonly #handles = new Map<string, string>();
	/** The title knowd has for the current connection; null when it has to be told again. */
	#sentTitle: string | null = null;
	/** What this session's work queue takes, as the directory is to show it; null without a queue. */
	#workqueue: string | null = null;
	/** Whether that queue also takes the ready open tasks of its scope. */
	#workqueueOpen = false;
	/** The work queue knowd has for the current connection; undefined when it has to be told. */
	#sentWorkqueue: string | null | undefined = undefined;
	/** The flag knowd has with it; undefined when it has to be told. */
	#sentWorkqueueOpen: boolean | undefined = undefined;
	/** What the session is doing, as `setState` was last told; every `hello` carries it. */
	#state: SessionState = { status: "idle" };
	/** The state knowd has for the current connection, as a `stateKey`; null when it has to be told. */
	#sentState: string | null = null;
	/** Set while a changed state waits out `STATE_SETTLE_MS`. */
	#stateTimer: Timer | null = null;
	/** Counts changes of who this session acts as, to tell which principal a queued direct message was pushed for. */
	#identityEpoch = 0;
	/** Whether `hello` has been answered on the current socket. */
	#connected = false;
	#lastHello: Results["hello"] | null = null;
	/**
	 * Set with `/know scope`: the scope given to whatever this session creates without one, in place
	 * of what the configuration says for each kind. See {@link scopeFor}.
	 */
	defaultScope: readonly string[] | null = null;
	/** What the session's working directory configures; read again whenever `bind` meets another session or directory. */
	readonly project: Project;
	/** The `scope.search` selectors knowd refused in this session, each with its reason: no longer sent. */
	readonly #refusedSearch = new Map<string, string>();
	/** Where the entries this session was shown are held; see `federation.ts`. */
	readonly homes = new Homes();

	constructor(pi: ExtensionAPI, handlers: PushHandlers) {
		this.#pi = pi;
		this.#handlers = handlers;
		this.project = new Project(pi);
	}

	/** Where knowd listens: KNOW_URL, else `daemon.url` of the configuration. */
	get url(): string {
		return process.env.KNOW_URL ?? this.project.config.daemon.url;
	}

	/** Points the client at `ctx`'s session; a changed session id or cwd drops the old connection and reads the configuration again. */
	bind(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		const id = ctx.agent.kind === "sub" ? `${sessionId}/${ctx.agent.id}` : sessionId;
		this.#ctx = ctx;
		if (this.#session?.id === id && this.#session.cwd === ctx.cwd) return;
		this.project.load(ctx);
		this.#refusedSearch.clear();
		this.homes.clear();
		this.#session = { id, cwd: ctx.cwd, agentName: ctx.agent.name, main: ctx.agent.kind === "main", derived: null };
		this.#lastHello = null;
		this.#self = null;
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

	/**
	 * The identity a session has unless one is chosen for it: each part from the environment, else
	 * from the configuration, else derived. Never rejects: without git or a repository the cwd names
	 * the project.
	 */
	async #derive(session: Bound): Promise<OwnIdentity> {
		const configured = this.project.config.identity;
		const envProject = process.env.KNOW_PROJECT;
		const envName = process.env.KNOW_AGENT;
		const project = slug(envProject || configured.project || (await this.#repositoryName(session.cwd)) || basename(session.cwd));
		return {
			identity: {
				kind: "agent",
				// `user` is reserved for people.
				project: project === "user" ? "user-project" : project,
				name: slug(envName || configured.name || session.agentName),
			},
			origin: envProject || envName ? "environment" : configured.project !== null || configured.name !== null ? "config" : "derived",
			named: Boolean(envName) || configured.name !== null,
		};
	}

	async #declare(session: Bound): Promise<DeclaredIdentity> {
		if (this.#chosen !== null) return { identity: this.#chosen, origin: "chosen", wanted: null, exclusive: false };
		session.derived ??= this.#derive(session);
		const { identity, origin, named } = await session.derived;
		if (named) return { identity, origin, wanted: null, exclusive: false };
		const assigned = this.#assigned;
		// An assignment stands in for one identity: a session that would no longer ask for it (the
		// repository was renamed, say) asks under its new name instead.
		if (session.main && assigned !== null && sameIdentity(assigned.wanted, identity)) {
			return { identity: assigned.identity, origin: "assigned", wanted: { identity, origin }, exclusive: true };
		}
		return { identity, origin, wanted: null, exclusive: session.main };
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
	 * again so that the session keeps it. With neither it asks for its derived identity. `self` is
	 * the principal that state was given: `hello` names it, so that the session stays that principal
	 * when it was renamed since. `hello` binds a connection to one principal, so a change
	 * drops the connection, and a session that stays connected reconnects at once. The daemon
	 * re-points the session at the new principal: its subscriptions and topic channel memberships
	 * stay, its direct channels become that principal's.
	 */
	setIdentity(chosen: AgentIdentity | null, assigned: Assignment | null = null, self: Self | null = null): void {
		const current = this.#assigned;
		const unchanged =
			sameIdentity(this.#chosen, chosen) &&
			sameIdentity(current?.identity ?? null, assigned?.identity ?? null) &&
			sameIdentity(current?.wanted ?? null, assigned?.wanted ?? null);
		if (unchanged) {
			this.#self ??= self;
			return;
		}
		this.#chosen = chosen;
		this.#assigned = assigned;
		this.#forgetPrincipal();
		this.#self = self;
		this.#lastHello = null;
		this.#reset("the session's identity changed");
		if (this.#persistent && !this.#shutDown && this.#session) void this.#connect().catch(() => {});
	}

	/** The session stops being the principal it was: nothing pushed for that one is this session's any more. */
	#forgetPrincipal(): void {
		this.#identityEpoch++;
		this.#principal = null;
		// Its direct channels are the principal's: what the old one was delivered must not hide the new one's unread messages.
		for (const feed of [...this.#delivered.keys()]) if (feed.startsWith("direct:")) this.#delivered.delete(feed);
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

	/** What omp titles this session, if it is a top-level session that has a title yet. */
	get title(): string | undefined {
		const session = this.#session;
		return session === null ? undefined : this.#title(session);
	}

	/** Where the bound session works. */
	get cwd(): string | undefined {
		return this.#session?.cwd;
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
	setWorkqueue(workqueue: string | null, open = false): void {
		this.#workqueue = workqueue;
		this.#workqueueOpen = workqueue !== null && open;
		this.#syncWorkqueue();
	}

	/** What this session's work queue takes; null when it runs none. */
	get workqueue(): string | null {
		return this.#workqueue;
	}

	/** Tells knowd of the work queue if what it has differs; the next `hello` does while disconnected. */
	#syncWorkqueue(): void {
		const workqueue = this.#workqueue;
		const open = this.#workqueueOpen;
		if (!this.#connected || (workqueue === this.#sentWorkqueue && open === this.#sentWorkqueueOpen)) return;
		this.#sentWorkqueue = workqueue;
		this.#sentWorkqueueOpen = open;
		this.#send({ op: "session.update", workqueue, workqueue_open: this.#workqueueOpen }).catch(err => {
			this.#sentWorkqueue = undefined;
			this.#pi.logger.warn(`know: the directory was not told of this session's work queue: ${err}`);
		});
	}

	/** What this session is doing, as knowd is told. */
	get state(): SessionState {
		return this.#state;
	}

	/**
	 * Says what the session is doing: knowd shows it in the directory while the session is connected.
	 * A state knowd already has is not sent again, and one that changes again within
	 * `STATE_SETTLE_MS` is never sent. Every `hello` carries the current one.
	 */
	setState(state: SessionState): void {
		this.#state = state;
		const ctx = this.#ctx;
		if (ctx === null || this.#stateTimer !== null || !this.#connected || stateKey(state) === this.#sentState) return;
		this.#stateTimer = ctx.setTimeout(() => {
			this.#stateTimer = null;
			this.#guard(() => this.#syncState());
		}, STATE_SETTLE_MS);
	}

	/** Tells knowd of the state if what it has differs; the next `hello` does while disconnected. */
	#syncState(): void {
		const state = this.#state;
		const key = stateKey(state);
		if (!this.#connected || key === this.#sentState) return;
		this.#sentState = key;
		this.#send({ op: "session.update", state }).catch(() => {
			// Told again when it next changes, or by the next `hello`.
			this.#sentState = null;
		});
	}

	/**
	 * Records that this session's agent has read `channel` up to `seq` by itself, as when it read the
	 * channel's latest messages: knowd counts unread messages from there and pushes none before it.
	 * Never throws and waits for nothing: a position that was not recorded costs a repeated message.
	 */
	markRead(channel: string, seq: number): void {
		if (!this.#connected) return;
		// Kept apart from the topic channels' feeds, which are the session's: a direct channel's is its principal's.
		const feed = `${channel.startsWith(DIRECT_PREFIX) ? "direct" : "channel"}:${channel}`;
		// A push of what was just read may still be on its way: it is not shown again.
		if ((this.#delivered.get(feed) ?? 0) < seq) this.#delivered.set(feed, seq);
		this.#send({ op: "channel.ack", channel, seq }).catch(err => {
			this.#pi.logger.warn(`know: the read position of #${channel} was not recorded: ${err}`);
		});
	}

	async #hello(ws: WebSocket, session: Bound, owner: string): Promise<Results["hello"]> {
		const asked = await this.#declare(session);
		// #send writes to the current socket, which may have replaced `ws` while git ran.
		if (this.#ws !== ws) throw new Error("knowd connection was replaced before hello");
		const title = this.#title(session);
		const workqueue = this.#workqueue;
		const state = this.#state;
		const self = this.#self;
		// The handle is how a principal is found the first time; from then on the session is the one
		// it was given, which may have been renamed since.
		const kept = self !== null && self.declared === agentHandle(asked.identity) ? self.id : undefined;
		const hello = await this.#send({
			op: "hello",
			session: session.id,
			// The main agent declares no name: it is the project's agent, addressed by the project alone.
			identity: asked.identity.name === MAIN_AGENT ? { kind: "agent", project: asked.identity.project } : asked.identity,
			principal: kept,
			exclusive: asked.exclusive,
			cwd: session.cwd,
			owner,
			title,
			state,
			workqueue: workqueue ?? undefined,
			workqueue_open: this.#workqueueOpen ? true : undefined,
			client: { kind: "extension", protocol: CLIENT_PROTOCOL, role: "agent" },
		});
		// One notice per run of the extension: the person should know their omp is behind knowd.
		if (hello.protocol?.stale && !this.#toldStale) {
			this.#toldStale = true;
			const ctx = this.#ctx;
			if (ctx) {
				this.#guard(() =>
					this.onStale?.(
						`[know] This omp extension speaks version ${hello.protocol.client} of the Know client protocol and the daemon speaks ${hello.protocol.version}. Everything still works; update omp and start the session again (\`omp --continue\`) to be sure of what it shows.`,
						ctx,
					),
				);
			}
		}
		this.#sentTitle = title ?? "";
		this.#sentWorkqueue = workqueue;
		this.#sentWorkqueueOpen = this.#workqueueOpen;
		this.#sentState = stateKey(state);
		const { principal } = hello;
		// A reconnect can be answered with another identity than the session had, as below.
		if (this.#principal !== null && this.#principal.id !== principal.id) this.#forgetPrincipal();
		this.#handles.set(principal.id, principal.handle);
		// knowd finds or creates the person by the name `hello` gives: that is their handle right now.
		if (principal.owner !== null) this.#handles.set(principal.owner, `user/${owner}`);
		// Asked exclusively, knowd answers with another name when a connected session holds this one.
		// The principal the session named is its own under whatever handle: that is a rename, not an assignment.
		if (asked.exclusive && principal.project !== null && principal.id !== kept) {
			const given: AgentIdentity = { kind: "agent", project: principal.project, name: principal.name };
			if (!sameIdentity(asked.identity, given)) {
				const assignment: Assignment = { identity: given, wanted: asked.wanted?.identity ?? asked.identity };
				this.#assigned = assignment;
				const ctx = this.#ctx;
				if (ctx) this.#guard(() => this.onAssigned?.(assignment, ctx));
			}
		}
		// What the session declares from here on, an assignment just made included.
		const next = (await this.#declare(session)).identity;
		const now: Self = { id: principal.id, declared: agentHandle(next) };
		if (self?.id !== now.id || self.declared !== now.declared) {
			this.#self = now;
			const ctx = this.#ctx;
			// Subagents of one role share a principal and are not resumed: nothing of theirs is kept.
			if (ctx && session.main) this.#guard(() => this.onIdentified?.(now, ctx));
		}
		const known = this.#principal;
		if (known !== null && known.handle !== principal.handle) this.#renamed(principal, known.handle);
		return hello;
	}

	/**
	 * This session's principal has another handle than the session knew (`was`). It stays the same
	 * principal and goes on declaring what it did: `hello` finds it by its id.
	 */
	#renamed(renamed: Principal, was: string): void {
		const { id, handle, kind, project, name, owner, home } = renamed;
		const principal: Principal = { id, handle, kind, project, name, owner, home };
		this.#handles.set(id, handle);
		if (this.#principal?.id === id) this.#principal = principal;
		if (this.#lastHello?.principal.id === id) this.#lastHello = { ...this.#lastHello, principal };
		const ctx = this.#ctx;
		if (ctx) this.#guard(() => this.onRenamed?.(principal, was, ctx));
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
		if (principal === null) throw new Error(`knowd at ${this.url} did not say who this session is`);
		return principal;
	}

	/**
	 * The directory, or the principals in it whose handle or work matches `text`. What it says of
	 * handles is remembered for {@link handle}, and a new handle of this session's own principal is
	 * noticed: someone else may have renamed it.
	 */
	async directory(text?: string): Promise<PrincipalInfo[]> {
		const listed = await this.request({ op: "principal.list", text });
		for (const principal of listed) this.#handles.set(principal.id, principal.handle);
		const me = this.#principal;
		const now = me === null ? undefined : listed.find(candidate => candidate.id === me.id);
		if (me !== null && now !== undefined && now.handle !== me.handle) this.#renamed(now, me.handle);
		return listed;
	}

	/**
	 * The handle of the principal with this id, which is how a principal is shown; null for an id
	 * knowd does not know or cannot be asked about. The directory is asked only for an id not seen
	 * before, so a principal renamed since may be shown under its earlier handle until it is listed again.
	 */
	async handle(id: string): Promise<string | null> {
		const known = this.#handles.get(id);
		if (known !== undefined) return known;
		try {
			await this.directory();
		} catch {
			return null;
		}
		return this.#handles.get(id) ?? null;
	}

	/** {@link handle} without asking: null for an id whose handle this session has not seen. */
	knownHandle(id: string): string | null {
		return this.#handles.get(id) ?? null;
	}

	/**
	 * The principal that `ref` names: a handle, an address (`@sam`, `@sam:laptop/api`) or an id.
	 * knowd resolves it, so that every form it takes anywhere is taken here, and refuses what names
	 * nobody or several; throws as well when the directory does not list whom it resolved to.
	 */
	async find(ref: string): Promise<PrincipalInfo> {
		const { principal } = await this.request({ op: "address.resolve", address: ref });
		const listed = await this.directory();
		const found = listed.find(candidate => candidate.id === principal.id);
		if (found === undefined) {
			throw new Error(`${ref} names ${principal.handle}, which the directory does not list; /know agents lists who does`);
		}
		return found;
	}

	/** The id of the bound session as `hello` gives it; null before a session is bound. */
	get sessionId(): string | null {
		return this.#session?.id ?? null;
	}

	/**
	 * Gives this session's principal another handle. It stays the same principal, with everything it
	 * wrote, takes part in and was assigned, and this session stays it: `hello` names it by id.
	 */
	async rename(handle: string): Promise<Principal> {
		const me = await this.identify();
		const renamed = await this.#send({ op: "principal.rename", principal: me.id, handle });
		this.#renamed(renamed, me.handle);
		return renamed;
	}

	/**
	 * Sends a request, with what the session and its configuration add to it whoever sends it: the
	 * default scope of what it creates, the feature branch it writes on, and where it searches.
	 */
	async request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		await this.#connect();
		const scoped = this.#scoped(req);
		// What another instance is asked is asked as it stands: what follows adds this instance's scopes, branch and marks.
		if ("instance" in req && req.instance !== undefined) return this.#send(scoped);
		// The vocabulary in use, and the notes a search left out, are counted where the session's searches look.
		if (req.op === "entry.query" || req.op === "entry.topics" || req.op === "entry.tags" || req.op === "note.matching") {
			return this.#query(scoped);
		}
		if (req.op === "entry.put" || req.op === "entry.bulk") return this.#send(await this.#marked(scoped));
		return this.#send(scoped);
	}

	/**
	 * The scope given to what this session creates without one (`entry.put` and `entry.bulk`,
	 * `task.create`, `channel.create`): the one set with `/know scope` for all three, else what the
	 * configuration says for that kind. Null leaves the daemon's default in place.
	 */
	scopeFor(kind: ScopeKind): readonly string[] | null {
		return this.defaultScope ?? this.project.config.scope[kind];
	}

	#scoped<R extends RequestInput>(req: R): R {
		const kind = SCOPED_CREATES[req.op];
		const scope = kind === undefined ? null : this.scopeFor(kind);
		if (scope === null) return req;
		if ("scope" in req && req.scope !== undefined) return req;
		// A revision keeps its entry's scope: `entry.put` takes one only when creating.
		if ("update" in req && req.update === true) return req;
		// What is recorded on another instance is scoped by that instance: these defaults name scopes of this one.
		if ("instance" in req && req.instance !== undefined) return req;
		return { ...req, scope: [...scope] };
	}

	/**
	 * Where this session writes right now, when that is a feature branch whose content is marked
	 * (`branches.mode`); null otherwise, and before the session knows its project. Asked anew for
	 * every write, because the branch can change under a session.
	 */
	async origin(): Promise<Origin | null> {
		const project = this.#principal?.project ?? null;
		if (project === null) return null;
		const checkout = await this.project.branch();
		return checkout === null ? null : { project, branch: checkout.name, commit: checkout.commit };
	}

	/** `req`, an `entry.put` or `entry.bulk`, with the feature branch it is written on. */
	async #marked<R extends RequestInput>(req: R): Promise<R> {
		if ("origin" in req && req.origin !== undefined) return req;
		const origin = await this.origin();
		return origin === null ? req : { ...req, origin };
	}

	/** `req`, a search, kept off what other unmerged branches wrote when `branches.mode` is `isolate`. */
	async #isolated<R extends RequestInput>(req: R): Promise<R> {
		if (this.project.config.branches.mode !== "isolate") return req;
		if ("on_branch" in req && req.on_branch !== undefined) return req;
		const origin = await this.origin();
		return origin === null ? req : { ...req, on_branch: { project: origin.project, name: origin.branch } };
	}

	/**
	 * What `scope.search` of the configuration adds to this session's searches, and the selectors of
	 * it that knowd refused, with its reason for each.
	 */
	searchScopes(): { added: string[]; refused: ReadonlyMap<string, string> } {
		const configured = [...new Set(this.project.config.scope.search)];
		return { added: configured.filter(selector => !this.#refusedSearch.has(selector)), refused: this.#refusedSearch };
	}

	/**
	 * A search of this instance and of linked ones (`entry.search`), with what the session adds to
	 * every search. `scope.search` names scopes of this instance, which another one would refuse or
	 * read as its own: where the configuration adds any, this instance is asked by itself with them
	 * and the others without, and the two answers are merged as knowd merges them.
	 */
	async search(search: SearchInput): Promise<Results["entry.search"]> {
		await this.#connect();
		const { added } = this.searchScopes();
		const federated = await this.#isolated({ op: "entry.search" as const, ...search });
		let result: Results["entry.search"];
		if (added.length === 0 || search.scopes !== undefined || search.add_scopes !== undefined || search.local === false) {
			result = await this.#send(federated);
		} else {
			const { instances: _instances, local: _local, wait_ms: _wait, ...filters } = search;
			const [here, elsewhere] = await Promise.all([this.request({ op: "entry.query", ...filters }), this.#send({ ...federated, local: false })]);
			result = { entries: merged(search, here, elsewhere.entries), instances: elsewhere.instances };
		}
		this.homes.named(result.instances.map(answer => ({ id: answer.instance, name: answer.name })));
		this.homes.see(result.entries);
		return result;
	}

	/**
	 * Sends a search (`entry.query`, `entry.topics`, `entry.tags`) that also looks in the configured
	 * scopes, unless it names its scopes itself. A configured selector knowd refuses is not the
	 * asker's mistake: it is left out for the rest of the session, the user is told once, and the
	 * search runs again without it.
	 */
	async #query<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		const query = await this.#isolated(req);
		if (("scopes" in query && query.scopes !== undefined) || ("add_scopes" in query && query.add_scopes !== undefined)) {
			return this.#send(query);
		}
		for (;;) {
			const { added } = this.searchScopes();
			if (added.length === 0) return this.#send(query);
			const widened: R = { ...query, add_scopes: added };
			try {
				return await this.#send(widened);
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				const refused = namedIn(reason, added);
				// Not about a configured selector: the query itself is at fault, or the connection.
				if (refused.length === 0) throw err;
				for (const selector of refused) this.#refusedSearch.set(selector, reason);
				this.#guard(() =>
					this.#ctx?.ui.notify(
						`know: ${refused.join(", ")} of the configuration's scope.search ${refused.length === 1 ? "is" : "are"} left out of this session's searches from here on, because knowd refused: ${reason.split(/\.\s/)[0]}. Remove ${refused.length === 1 ? "it" : "them"} from scope.search, or have a person open the scope or grant this identity access.`,
						"warning",
					),
				);
			}
		}
	}

	#send<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`not connected to knowd at ${this.url}`));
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
		let owner: string;
		try {
			owner = this.project.owner();
		} catch (err) {
			// `hello` needs the person this session works for. A session that stays connected looks
			// again by itself, so that setting the name is enough to bring it online.
			this.#scheduleReconnect();
			return Promise.reject(err instanceof Error ? err : new Error(String(err)));
		}
		const url = this.url;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const ws = new WebSocket(url);
		this.#ws = ws;
		this.#ready = promise;
		// These callbacks run outside omp's handler isolation, where a throw is fatal to the whole
		// session, so each body is guarded.
		ws.onopen = () =>
			this.#guard(() => {
				this.#hello(ws, session, owner).then(
					hello => {
						this.#principal = hello.principal;
						this.#lastHello = hello;
						this.#connected = true;
						// They may have changed while `hello` was on its way.
						this.#syncWorkqueue();
						this.#syncState();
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
				reject(new Error(`knowd is unreachable at ${url} (is the know compose stack up?)`));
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
		this.#sentState = null;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error(`knowd request abandoned: ${reason}`));
		}
		this.#pending.clear();
		ws?.close();
	}

	#scheduleReconnect(): void {
		if (!this.#persistent || this.#shutDown || !this.#ctx || this.#retryTimer !== null) return;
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
			// Activity pushes answer `watch`, which this client never sends. A removal reaches a
			// session that holds the channel; the extension reads channels afresh, so nothing to do.
			if (push.push === "activity" || push.push === "removal") return;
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
		return {
			// Read positions are kept per channel, direct ones too: each channel is a feed of its own.
			feed: `${push.direct ? "direct" : "channel"}:${push.channel}`,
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
		// cursor past messages it has not seen. Left alone, it stays unread for its recipient.
		const addressed = push.push === "message" && push.direct;
		if (addressed && epoch !== this.#identityEpoch) return;
		const { feed, seq, customType, content, ack } = this.#delivery(push);
		if ((this.#delivered.get(feed) ?? 0) < seq) {
			await this.#handlers.prepare(push);
			const body = await content();
			// The identity may also have changed during the awaits above.
			if (addressed && epoch !== this.#identityEpoch) return;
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
