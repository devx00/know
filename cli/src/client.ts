/** One WebSocket to knowd for the length of a command: handshake, requests and pushes, as the web UI does it. */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { NoteStatus, NotesPush, RequestInput, Results, ServerFrame, ServerPush } from "@know/protocol";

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
	 * Act as this agent of the person instead of as the person. `principal` is the id an earlier
	 * connection was given for it, so that a reconnect stays that principal whatever it is called by then.
	 */
	agent?: { project: string; name: string; title: string; principal?: string };
}

export class Client {
	readonly url: string;
	readonly #ws: WebSocket;
	readonly #pending = new Map<number, Pending>();
	#pushListener: ((push: ServerPush) => void) | null = null;
	#notesListener: ((status: NoteStatus) => void) | null = null;
	readonly #ended = Promise.withResolvers<string>();
	#nextId = 1;
	#hello: Results["hello"] | null = null;

	private constructor(url: string, ws: WebSocket) {
		this.url = url;
		this.#ws = ws;
		ws.onmessage = event => {
			// knowd is the trusted peer; its frames follow @know/protocol.
			this.#onFrame(JSON.parse(String(event.data)) as ServerFrame | NotesPush);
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
		const { agent, user } = options;
		const client = new Client(options.url, await open(options.url));
		const cwd = options.cwd.slice(0, 1000);
		try {
			client.#hello = await client.request(
				agent === undefined
					? { op: "hello", session: sessionId(user), identity: { kind: "user", name: user }, cwd }
					: {
							op: "hello",
							session: sessionId(user, `${agent.project}/${agent.name}`),
							identity: { kind: "agent", project: agent.project, name: agent.name },
							principal: agent.principal,
							owner: user,
							title: agent.title,
							cwd,
						},
			);
		} catch (err) {
			client.close();
			if (err instanceof Unreachable) throw err;
			const who = agent === undefined ? `user/${user}` : `${agent.project}/${agent.name} (working for user/${user})`;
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
		const { promise, resolve, reject } = Promise.withResolvers<Results[R["op"]]>();
		if (this.#ws.readyState !== WebSocket.OPEN) {
			reject(unreachable(this.url, "the connection was lost"));
			return promise;
		}
		const id = this.#nextId++;
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`knowd did not answer ${req.op} within ${REQUEST_TIMEOUT_MS / 1000}s. It may still be working on it; check before repeating a write.`));
		}, REQUEST_TIMEOUT_MS);
		this.#pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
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

	/** Settles, with the reason, when the connection ends for any cause. */
	get ended(): Promise<string> {
		return this.#ended.promise;
	}

	close(): void {
		this.#ws.close();
	}

	#onFrame(frame: ServerFrame | NotesPush): void {
		if ("push" in frame) {
			if (frame.push === "notes") this.#notesListener?.({ pending: frame.pending, oldest: frame.oldest });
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
