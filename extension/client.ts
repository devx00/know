/** One omp session's connection to knowd: requests, reconnects, and push delivery into the session. */
import type { Agent, EventPush, MessagePush, RequestInput, ResponseFrame, Results, ServerPush } from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const KNOWD_URL = process.env.KNOW_URL ?? "ws://127.0.0.1:7575/ws";
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** Text shown to the agent for each kind of push. */
export interface PushDescribers {
	event(push: EventPush): string;
	message(push: MessagePush): string;
}

/** A tool result holding one text block. */
export function text(value: string): { content: [{ type: "text"; text: string }] } {
	return { content: [{ type: "text", text: value }] };
}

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
	content: string;
	ack: RequestInput;
}

export class Client {
	readonly #pi: ExtensionAPI;
	readonly #describe: PushDescribers;
	#ctx: ExtensionContext | null = null;
	#agent: Agent | null = null;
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

	constructor(pi: ExtensionAPI, describe: PushDescribers) {
		this.#pi = pi;
		this.#describe = describe;
	}

	/** Points the client at `ctx`'s session; a changed session id drops the old connection. */
	bind(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		const id = ctx.agent.kind === "sub" ? `${sessionId}/${ctx.agent.id}` : sessionId;
		this.#ctx = ctx;
		if (this.#agent?.id === id) return;
		this.#agent = { id, name: ctx.agent.name, cwd: ctx.cwd };
		this.#reset("the session changed");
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
		const agent = this.#agent;
		if (!agent) return Promise.reject(new Error("know: no session bound yet"));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const ws = new WebSocket(KNOWD_URL);
		this.#ws = ws;
		this.#ready = promise;
		// These callbacks run outside omp's handler isolation, where a throw is fatal to the whole
		// session, so each body is guarded.
		ws.onopen = () =>
			this.#guard(() => {
				this.#send({ op: "hello", agent }).then(
					hello => {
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
			this.#deliver(frame as ServerPush);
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

	#delivery(push: ServerPush): Delivery {
		if (push.push === "event") {
			const seq = push.entry.seq;
			return {
				feed: `sub:${push.sub}`,
				seq,
				customType: "know.event",
				content: this.#describe.event(push),
				ack: { op: "ack", sub: push.sub, seq },
			};
		}
		const seq = push.message.seq;
		return {
			feed: `channel:${push.channel}`,
			seq,
			customType: "know.message",
			content: this.#describe.message(push),
			ack: { op: "channel.ack", channel: push.channel, seq },
		};
	}

	/** Injects a pushed entry or channel message into the session, then advances its feed's durable cursor. */
	#deliver(push: ServerPush): void {
		const { feed, seq, customType, content, ack } = this.#delivery(push);
		if ((this.#delivered.get(feed) ?? 0) < seq) {
			this.#pi.sendMessage(
				{ customType, content, display: true, details: push, attribution: "agent" },
				push.deliver === "nextTurn" ? { deliverAs: "nextTurn" } : { deliverAs: push.deliver, triggerTurn: true },
			);
			this.#delivered.set(feed, seq);
		}
		this.request(ack).catch(err => this.#pi.logger.warn(`know: ack failed: ${err}`));
	}

	#guard(body: () => void): void {
		try {
			body();
		} catch (err) {
			this.#pi.logger.warn(`know: ${err}`);
		}
	}
}
