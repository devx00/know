/** One WebSocket to knowd for the length of a command: handshake, requests and pushes, as the web UI does it. */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { RequestInput, Results, ServerFrame, ServerPush } from "@know/protocol";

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

/** The same for every run of this person on this machine, so the session's channel memberships and cursors persist. */
export function sessionId(user: string): string {
	return `cli-${createHash("sha256").update(`${hostname()}\0${user}`).digest("hex").slice(0, 32)}`;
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
	/** The person the command acts as: `user/<user>`. */
	user: string;
	cwd: string;
}

export class Client {
	readonly url: string;
	readonly #ws: WebSocket;
	readonly #pending = new Map<number, Pending>();
	#pushListener: ((push: ServerPush) => void) | null = null;
	/** Pushes nobody has listened for yet: knowd sends waiting messages as soon as `hello` is answered. */
	readonly #unheard: ServerPush[] = [];
	readonly #ended = Promise.withResolvers<string>();
	#nextId = 1;
	#hello: Results["hello"] | null = null;

	private constructor(url: string, ws: WebSocket) {
		this.url = url;
		this.#ws = ws;
		ws.onmessage = event => {
			// knowd is the trusted peer; its frames follow @know/protocol.
			this.#onFrame(JSON.parse(String(event.data)) as ServerFrame);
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

	/** Connects and identifies as the person `user/<user>`. */
	static async connect(options: ConnectOptions): Promise<Client> {
		const client = new Client(options.url, await open(options.url));
		try {
			client.#hello = await client.request({
				op: "hello",
				session: sessionId(options.user),
				identity: { kind: "user", name: options.user },
				cwd: options.cwd.slice(0, 1000),
			});
		} catch (err) {
			client.close();
			if (err instanceof Unreachable) throw err;
			throw new Error(
				`knowd at ${options.url} did not accept user/${options.user}: ${err instanceof Error ? err.message : String(err)}. Check \`user.name\` (\`know config get user.name\`).`,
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

	/**
	 * Everything knowd pushes to this session: watched activity and the messages of its direct and joined
	 * channels. What arrived before is handed over first.
	 */
	onPush(listener: (push: ServerPush) => void): void {
		this.#pushListener = listener;
		for (const push of this.#unheard.splice(0)) listener(push);
	}

	/** Settles, with the reason, when the connection ends for any cause. */
	get ended(): Promise<string> {
		return this.#ended.promise;
	}

	close(): void {
		this.#ws.close();
	}

	#onFrame(frame: ServerFrame): void {
		if ("push" in frame) {
			if (this.#pushListener === null) this.#unheard.push(frame);
			else this.#pushListener(frame);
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
