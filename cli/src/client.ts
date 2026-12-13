/** One WebSocket to knowd for the length of a command: handshake, requests and pushes, as the web UI does it. */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import {
	type Handoff,
	type HandoffPush,
	MAIN_AGENT,
	type NoteStatus,
	type NotesPush,
	type Notification,
	type NotifyPush,
	principalHandle,
	type RequestInput,
	type Results,
	type ServerFrame,
	type ServerPush,
	CLIENT_PROTOCOL,
} from "@know/protocol";

/** What this client is, as `hello` declares it; `know agents` shows it and knowd uses the protocol. */
const CLIENT = { kind: "cli", protocol: CLIENT_PROTOCOL } as const;

/** A CLI command that runs on its own rather than for a person at a terminal: `know notify`, the hand-off watcher. */
export interface ServiceClient {
	/** One line, what it does; the directory shows it in place of the session's state. */
	does: string;
	/** Whether a direct message to the principal reaches someone through this session. */
	reads?: boolean;
	/** What to do instead of writing to it, when it reads nothing. */
	instead?: string;
}

const CONNECT_TIMEOUT_MS = 5_000;
/** Generous: a bulk write of a thousand entries is one request. */
const REQUEST_TIMEOUT_MS = 120_000;

/** knowd cannot be reached, or the connection to it broke. Exit code 2. */
export class Unreachable extends Error {
	override name = "Unreachable";
}

function unreachable(url: string, why: string): Unreachable {
	return new Unreachable(
		`Cannot reach knowd at ${url}: ${why}.\nStart it with \`docker compose up -d\` in the Know repository, or point \`daemon.url\` at where it runs (\`know config set daemon.url <url>\`, or KNOW_URL).`,
	);
}

/**
 * The same for every run of this person on this machine (and, as `agent`, of that agent of theirs),
 * so the session's channel memberships and cursors persist.
 */
export function sessionId(user: string, agent?: string): string {
	const who = agent === undefined ? user : `${user}\0${agent}`;
	return `cli-${createHash("sha256").update(`${hostname()}\0${who}`).digest("hex").slice(0, 32)}`;
}

function open(url: string): Promise<WebSocket> {
	const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
	let ws: WebSocket;
	try {
		ws = new WebSocket(url);
	} catch (err) {
		reject(unreachable(url, err instanceof Error ? err.message : String(err)));
		return promise;
	}
	const timer = setTimeout(() => {
		ws.close();
		reject(unreachable(url, `no answer within ${CONNECT_TIMEOUT_MS / 1000}s`));
	}, CONNECT_TIMEOUT_MS);
	ws.onopen = () => {
		clearTimeout(timer);
		resolve(ws);
	};
	ws.onclose = () => {
		clearTimeout(timer);
		reject(unreachable(url, "the connection was refused or dropped"));
	};
	return promise;
}

interface Pending {
	resolve(result: unknown): void;
	reject(err: Error): void;
	timer: Timer;
}

export interface ConnectOptions {
	url: string;
	/** The person the command acts as: `user/<user>`. With `agent`, the person the agent works for. */
	user: string;
	cwd: string;
	/**
	 * Act as this agent of the person instead of as the person. Without `name` it is the project's
	 * main agent. `principal` is the id an earlier connection was given for it, so that a reconnect
	 * stays that principal whatever it is called by then.
	 */
	agent?: { project: string; name?: string; title: string; principal?: string };
	/** Declares the session a service rather than a person at a terminal: a command that runs on its own. */
	service?: ServiceClient;
}

export class Client {
	readonly url: string;
	readonly #ws: WebSocket;
	readonly #pending = new Map<number, Pending>();
	#pushListener: ((push: ServerPush) => void) | null = null;
	#notesListener: ((status: NoteStatus) => void) | null = null;
	#notifyListener: ((notification: Notification) => void) | null = null;
	#handoffListener: ((handoff: Handoff) => void) | null = null;
	readonly #ended = Promise.withResolvers<string>();
	#nextId = 1;
	#hello: Results["hello"] | null = null;

	private constructor(url: string, ws: WebSocket) {
		this.url = url;
		this.#ws = ws;
		ws.onmessage = event => {
			// knowd is the trusted peer; its frames follow @know/protocol.
			this.#onFrame(JSON.parse(String(event.data)) as ServerFrame | NotesPush | NotifyPush | HandoffPush);
		};
		ws.onclose = () => {
			const lost = unreachable(url, "the connection was lost");
			for (const pending of this.#pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(lost);
			}
			this.#pending.clear();
			this.#ended.resolve(lost.message);
		};
	}

	/** Connects and identifies as the person `user/<user>`, or as the agent of theirs that `agent` names. */
	static async connect(options: ConnectOptions): Promise<Client> {
		const { agent, user, service } = options;
		const client = new Client(options.url, await open(options.url));
		const cwd = options.cwd.slice(0, 1000);
		// A command run by a person is a person's client; one of an agent of theirs is that agent's
		// session, and only a service says so.
		const declared =
			service === undefined
				? { ...CLIENT, role: agent === undefined ? ("person" as const) : ("agent" as const) }
				: { ...CLIENT, role: "service" as const, does: service.does, reads_messages: service.reads ?? false, ...(service.instead === undefined ? {} : { instead: service.instead }) };
		const handle = agent === undefined ? `user/${user}` : principalHandle({ kind: "agent", project: agent.project, name: agent.name ?? MAIN_AGENT });
		try {
			client.#hello = await client.request(
				agent === undefined
					? { op: "hello", session: sessionId(user), identity: { kind: "user", name: user }, cwd, client: declared }
					: {
							op: "hello",
							session: sessionId(user, handle),
							// A project's main agent declares no name: its handle is the project alone.
							identity: agent.name === undefined || agent.name === MAIN_AGENT ? { kind: "agent", project: agent.project } : { kind: "agent", project: agent.project, name: agent.name },
							principal: agent.principal,
							owner: user,
							title: agent.title,
							cwd,
							client: declared,
						},
			);
			// One line, once per run: the person should know their CLI is behind what knowd speaks.
			const spoken = client.#hello.protocol;
			if (spoken.stale) {
				process.stderr.write(
					`know: this CLI speaks version ${spoken.client} of the client protocol and knowd speaks ${spoken.version}. It still works; rebuild the CLI (\`bun run build:cli\`) to be sure of what it shows.\n`,
				);
			}
		} catch (err) {
			client.close();
			if (err instanceof Unreachable) throw err;
			const who = agent === undefined ? handle : `${handle} (working for user/${user})`;
			throw new Error(
				`knowd at ${options.url} did not accept ${who}: ${err instanceof Error ? err.message : String(err)}. Check \`user.name\` (\`know config get user.name\`).`,
			);
		}
		return client;
	}

	/** What knowd answered to `hello`: who this is to it, and where it searches by default. */
	get hello(): Results["hello"] {
		if (this.#hello === null) throw new Error("the connection is not identified yet");
		return this.#hello;
	}

	request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		// The daemon answers each request with that op's result type (see @know/protocol Results).
		return this.send(req) as Promise<Results[R["op"]]>;
	}

	/** A request as it goes on the wire, for the caller to say what answers it: see `planned.ts`. */
	send(req: { op: string }): Promise<unknown> {
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		if (this.#ws.readyState !== WebSocket.OPEN) {
			reject(unreachable(this.url, "the connection was lost"));
			return promise;
		}
		const id = this.#nextId++;
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`knowd did not answer ${req.op} within ${REQUEST_TIMEOUT_MS / 1000}s. It may still be working on it; check before repeating a write.`));
		}, REQUEST_TIMEOUT_MS);
		this.#pending.set(id, { resolve, reject, timer });
		this.#ws.send(JSON.stringify({ id, req }));
		return promise;
	}

	/** Everything knowd pushes to this connection from now on: what a person watches. */
	onPush(listener: (push: ServerPush) => void): void {
		this.#pushListener = listener;
	}

	/** What `note.watch` pushes from now on: the pending notes this principal may read, whenever that changes. */
	onNotes(listener: (status: NoteStatus) => void): void {
		this.#notesListener = listener;
	}

	/** What `notify.watch` pushes from now on: each thing the person should be told of. */
	onNotify(listener: (notification: Notification) => void): void {
		this.#notifyListener = listener;
	}

	/** What `handoff.watch` pushes from now on: each new hand-off to start a session for. */
	onHandoff(listener: (handoff: Handoff) => void): void {
		this.#handoffListener = listener;
	}

	/** Settles, with the reason, when the connection ends for any cause. */
	get ended(): Promise<string> {
		return this.#ended.promise;
	}

	close(): void {
		this.#ws.close();
	}

	#onFrame(frame: ServerFrame | NotesPush | NotifyPush | HandoffPush): void {
		if ("push" in frame) {
			if (frame.push === "notes") this.#notesListener?.({ pending: frame.pending, oldest: frame.oldest });
			else if (frame.push === "notify") this.#notifyListener?.(frame.notification);
			else if (frame.push === "handoff") this.#handoffListener?.(frame.handoff);
			else this.#pushListener?.(frame);
			return;
		}
		const pending = this.#pending.get(frame.id);
		if (pending === undefined) return;
		this.#pending.delete(frame.id);
		clearTimeout(pending.timer);
		if (frame.ok) pending.resolve(frame.result);
		else pending.reject(new Error(frame.error));
	}
}
