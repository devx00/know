/** The page's one WebSocket to knowd: handshake, requests, reconnects and activity pushes. */
import type { ActivityPush, Principal, RequestInput, Results, ServerFrame } from "@know/protocol";

const REQUEST_TIMEOUT_MS = 15_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 10_000;

export interface ConnectionState {
	/** `connecting`: the first attempt for an identity. `offline`: an attempt failed and retries are running. */
	status: "connecting" | "online" | "offline";
	/** Who knowd says this page is; null until `hello` is answered. */
	principal: Principal | null;
	/** Why the last attempt failed, while offline. */
	error: string | null;
	/** Counts completed handshakes. Activity is not replayed, so a change means anything fetched earlier may be out of date. */
	epoch: number;
}

interface Login {
	session: string;
	name: string;
}

interface Pending {
	resolve(result: unknown): void;
	reject(err: Error): void;
	timer: number;
}

export class Connection {
	#state: ConnectionState = { status: "offline", principal: null, error: null, epoch: 0 };
	#login: Login | null = null;
	#ws: WebSocket | null = null;
	/** What the daemon answered to a failed handshake on the current socket. */
	#refusal: string | null = null;
	readonly #pending = new Map<number, Pending>();
	#nextId = 1;
	#retryMs = RECONNECT_MIN_MS;
	#retryTimer: number | null = null;
	readonly #stateListeners = new Set<() => void>();
	readonly #activityListeners = new Set<(push: ActivityPush) => void>();

	readonly subscribe = (listener: () => void): (() => void) => {
		this.#stateListeners.add(listener);
		return () => this.#stateListeners.delete(listener);
	};

	readonly getState = (): ConnectionState => this.#state;

	/** Every entry, channel message and task change committed while the page is online. */
	onActivity(listener: (push: ActivityPush) => void): () => void {
		this.#activityListeners.add(listener);
		return () => this.#activityListeners.delete(listener);
	}

	/** Connects as `user/<name>`, replacing any connection under another identity, and keeps reconnecting. */
	identify(session: string, name: string): void {
		if (this.#login?.session === session && this.#login.name === name) return;
		this.#login = { session, name };
		this.#drop("the identity changed");
		this.#retryMs = RECONNECT_MIN_MS;
		this.#setState({ status: "connecting", principal: null, error: null });
		this.#open();
	}

	request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		if (this.#state.status !== "online") return Promise.reject(new Error("not connected to knowd"));
		return this.#send(req);
	}

	#send<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("not connected to knowd"));
		const id = this.#nextId++;
		// The daemon answers each request with that op's result type (see @know/protocol Results).
		const { promise, resolve, reject } = Promise.withResolvers<Results[R["op"]]>();
		const timer = window.setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`knowd did not answer ${req.op} within ${REQUEST_TIMEOUT_MS / 1000}s`));
		}, REQUEST_TIMEOUT_MS);
		this.#pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
		ws.send(JSON.stringify({ id, req }));
		return promise;
	}

	#open(): void {
		const login = this.#login;
		if (!login) return;
		const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
		this.#ws = ws;
		this.#refusal = null;
		ws.onopen = () => {
			if (this.#ws === ws) void this.#handshake(ws, login);
		};
		ws.onmessage = event => {
			// knowd is the trusted peer; its frames follow @know/protocol.
			if (this.#ws === ws) this.#onFrame(JSON.parse(String(event.data)) as ServerFrame);
		};
		ws.onclose = () => {
			// A socket replaced by `identify` is no longer ours to react to.
			if (this.#ws !== ws) return;
			const error = this.#refusal ?? "knowd is unreachable";
			this.#drop("the connection to knowd was lost");
			this.#setState({ status: "offline", error });
			this.#retryTimer = window.setTimeout(() => {
				this.#retryTimer = null;
				this.#open();
			}, this.#retryMs);
			this.#retryMs = Math.min(this.#retryMs * 2, RECONNECT_MAX_MS);
		};
	}

	/** `hello`, then `watch`: only after both is the page told it is online. */
	async #handshake(ws: WebSocket, login: Login): Promise<void> {
		try {
			const hello = await this.#send({
				op: "hello",
				session: login.session,
				identity: { kind: "user", name: login.name },
			});
			await this.#send({ op: "watch" });
			if (this.#ws !== ws) return;
			this.#retryMs = RECONNECT_MIN_MS;
			this.#setState({ status: "online", principal: hello.principal, error: null, epoch: this.#state.epoch + 1 });
		} catch (err) {
			if (this.#ws !== ws) return;
			// Closing hands over to the close handler, which reports this and schedules the retry.
			this.#refusal = err instanceof Error ? err.message : String(err);
			ws.close();
		}
	}

	/** Forgets the current socket and any scheduled retry, and fails the requests in flight. */
	#drop(reason: string): void {
		const ws = this.#ws;
		this.#ws = null;
		if (this.#retryTimer !== null) window.clearTimeout(this.#retryTimer);
		this.#retryTimer = null;
		for (const pending of this.#pending.values()) {
			window.clearTimeout(pending.timer);
			pending.reject(new Error(reason));
		}
		this.#pending.clear();
		ws?.close();
	}

	#onFrame(frame: ServerFrame): void {
		if ("push" in frame) {
			// The page joins no topic channel, so a message pushed to it is from a direct channel this
			// person takes part in. `watch` already carries it, so it is only acknowledged: otherwise
			// knowd would keep it as undelivered and send the whole backlog again after each reconnect.
			if (frame.push === "activity") for (const listener of this.#activityListeners) listener(frame);
			else if (frame.push === "message") this.#send({ op: "channel.ack", channel: frame.channel, seq: frame.message.seq }).catch(() => {});
			return;
		}
		const pending = this.#pending.get(frame.id);
		if (!pending) return;
		this.#pending.delete(frame.id);
		window.clearTimeout(pending.timer);
		if (frame.ok) pending.resolve(frame.result);
		else pending.reject(new Error(frame.error));
	}

	#setState(change: Partial<ConnectionState>): void {
		this.#state = { ...this.#state, ...change };
		for (const listener of this.#stateListeners) listener();
	}
}
