/**
 * The socket to `know-link`, this instance's endpoint to other instances (see "knowd ↔ know-link"
 * in the protocol). knowd asks it to carry a request to another instance and gets that instance's
 * answer back; what arrives from other instances comes in as `link.request` and is answered by
 * whoever attached this class (see `main.ts`).
 */
import type { LinkAlpn, LinkCode, LinkCommand, LinkDiscovery, LinkPeer, LinkPush, LinkSent, PeerRequest } from "@know/protocol";

/** How long another instance gets to answer before the request counts as unanswered. */
const SEND_TIMEOUT_MS = 20_000;
/** What `know-link` gets on top of that to report the timeout itself. */
const GRACE_MS = 5_000;

/** No response from the other instance was read; `code` says how far the request got. */
export class LinkFailure extends Error {
	constructor(
		readonly code: LinkCode,
		message: string,
	) {
		super(message);
	}

	/** Whether the request may have reached the other instance and been acted on. */
	get maybeDelivered(): boolean {
		return this.code === "timeout" || this.code === "lost";
	}
}

/** The other instance answered, and refused. Its message is written for whoever asked. */
export class PeerRefusal extends Error {
	constructor(
		readonly code: string | undefined,
		message: string,
	) {
		super(message);
	}
}

/** One end of a WebSocket, as far as this class needs it. */
export interface LinkSocket {
	send(text: string): unknown;
	close(code?: number, reason?: string): void;
}

interface Waiting {
	resolve(sent: LinkSent): void;
	reject(err: Error): void;
	timer: Timer;
}

/** Where to look for an instance there is no connection to. */
export interface Whereabouts {
	hints: string[];
	relays: string[];
}

export class Link {
	#socket: LinkSocket | null = null;
	#next = 1;
	readonly #waiting = new Map<number, Waiting>();

	get attached(): boolean {
		return this.#socket !== null;
	}

	/** `socket` is the endpoint from now on; one attached before is closed. */
	attach(socket: LinkSocket): void {
		const earlier = this.#socket;
		this.#socket = socket;
		if (earlier !== null && earlier !== socket) {
			this.#fail("the link endpoint was replaced before it answered");
			earlier.close(1000, "replaced");
		}
	}

	/** Call when a socket closed; returns whether it was the attached one. */
	detach(socket: LinkSocket): boolean {
		if (this.#socket !== socket) return false;
		this.#socket = null;
		this.#fail("the link endpoint disconnected before it answered");
		return true;
	}

	#fail(why: string): void {
		for (const waiting of this.#waiting.values()) {
			clearTimeout(waiting.timer);
			waiting.reject(new LinkFailure("lost", why));
		}
		this.#waiting.clear();
	}

	/** The peer list as it is now; a no-op while no endpoint is attached, which gets it with `link.hello`. */
	peers(peers: LinkPeer[]): void {
		const push: LinkPush = { push: "link.peers", peers };
		this.#socket?.send(JSON.stringify(push));
	}

	/** A response frame of the endpoint arrived. */
	answered(id: number, frame: { ok: boolean; result?: unknown; error?: unknown; code?: unknown }): void {
		const waiting = this.#waiting.get(id);
		if (!waiting) return;
		this.#waiting.delete(id);
		clearTimeout(waiting.timer);
		if (frame.ok) {
			waiting.resolve(frame.result as LinkSent);
			return;
		}
		const code = typeof frame.code === "string" ? (frame.code as LinkCode) : "internal";
		waiting.reject(new LinkFailure(code, typeof frame.error === "string" ? frame.error : "the link endpoint failed"));
	}

	/**
	 * Sends `req` to the instance `to` and returns what it answered. Throws {@link PeerRefusal}
	 * when it refused and {@link LinkFailure} when no answer was read. `budgetMs` is how long the
	 * endpoint may take in all, dialling included.
	 */
	async send(to: string, alpn: LinkAlpn, req: PeerRequest, where: Whereabouts, budgetMs = SEND_TIMEOUT_MS): Promise<unknown> {
		const socket = this.#socket;
		if (socket === null) {
			throw new LinkFailure("unreachable", "this instance's link endpoint (know-link) is not running or not attached to knowd");
		}
		const id = this.#next++;
		const command: LinkCommand = { op: "link.send", to, alpn, req, hints: where.hints, relays: where.relays, timeout_ms: budgetMs };
		const { promise, resolve, reject } = Promise.withResolvers<LinkSent>();
		const timer = setTimeout(() => {
			this.#waiting.delete(id);
			reject(new LinkFailure("timeout", "the link endpoint did not report back in time"));
		}, budgetMs + GRACE_MS);
		this.#waiting.set(id, { resolve, reject, timer });
		socket.send(JSON.stringify({ id, req: command }));
		const sent: Partial<LinkSent> | null = await promise;
		const response = sent?.response;
		if (typeof response !== "object" || response === null) {
			throw new LinkFailure("internal", "the link endpoint answered link.send without a response");
		}
		if (response.ok) return response.result;
		throw new PeerRefusal(response.code, response.error);
	}

	/** Tells the endpoint what to do on the local network. A no-op while none is attached: `link.hello` carries it then. */
	async discovery(what: LinkDiscovery): Promise<void> {
		const socket = this.#socket;
		if (socket === null) return;
		const id = this.#next++;
		const command: LinkCommand = { op: "link.discovery", ...what };
		const { promise, resolve, reject } = Promise.withResolvers<LinkSent>();
		const timer = setTimeout(() => {
			this.#waiting.delete(id);
			reject(new LinkFailure("timeout", "the link endpoint did not take the discovery setting in time"));
		}, SEND_TIMEOUT_MS);
		this.#waiting.set(id, { resolve, reject, timer });
		socket.send(JSON.stringify({ id, req: command }));
		await promise;
	}
}
