/**
 * The connection to knowd for as long as the TUI runs. Where a command connects once and fails,
 * this keeps trying: the state says whether it is connecting, live or offline and why, a request
 * made while there is no connection fails at once, and nothing here ever waits on the network
 * with the screen.
 */
import type { NoteStatus, Principal, RequestInput, Results, ServerPush } from "@know/protocol";
import { Client, type ConnectOptions } from "../client.ts";

export interface LinkState {
	status: "connecting" | "online" | "offline";
	/** Why the last attempt or connection ended; null when none has. */
	error: string | null;
}

export interface ConnectionHandlers {
	identify?(): Promise<{ user: string; claim: boolean }>;
	/** The state changed. With `fresh`, a connection was just made: whatever was pushed meanwhile was missed. */
	changed(fresh: boolean): void;
	push(push: ServerPush): void;
	/** The pending notes the person may read changed. */
	notes(status: NoteStatus): void;
}

const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 10_000;

export class Connection {
	state: LinkState = { status: "connecting", error: null };
	/** Who knowd says this is; null until the first connection. */
	me: Principal | null = null;
	readonly url: string;
	#user: string;
	readonly #cwd: string;
	readonly #handlers: ConnectionHandlers;
	#client: Client | null = null;
	#stopped = false;
	#retry: Timer | undefined;
	#delay = RETRY_MIN_MS;

	constructor(options: ConnectOptions, handlers: ConnectionHandlers) {
		this.url = options.url;
		this.#user = options.user;
		this.#cwd = options.cwd;
		this.#handlers = handlers;
	}

	/** The name the person connects under. */
	get user(): string {
		return this.#user;
	}

	/** After the person renamed themselves: what later connections declare, so that they stay the same principal. */
	renamed(principal: Principal): void {
		this.#user = principal.name;
		this.me = principal;
	}

	start(): void {
		void this.#connect();
	}

	stop(): void {
		this.#stopped = true;
		clearTimeout(this.#retry);
		this.#client?.close();
	}

	/** Tries again now instead of at the end of the wait. */
	retry(): void {
		if (this.#stopped || this.state.status !== "offline") return;
		clearTimeout(this.#retry);
		void this.#connect();
	}

	request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		if (this.#client === null || this.state.status !== "online") {
			return Promise.reject(new Error("Not connected to knowd: nothing was sent. It is tried again as soon as the connection is back."));
		}
		return this.#client.request(req);
	}

	async #connect(): Promise<void> {
		this.#set({ status: "connecting", error: this.state.error }, false);
		let reason: string;
		let made: Client | null = null;
		try {
			const identity = await this.#handlers.identify?.();
			if (this.#stopped) return;
			if (identity) this.#user = identity.user;
			const client = await Client.connect({ url: this.url, user: this.#user, cwd: this.#cwd });
			made = client;
			if (this.#stopped) {
				client.close();
				return;
			}
			if (identity?.claim) await client.request({ op: "owner.set", name: this.#user });
			client.onPush(push => this.#handlers.push(push));
			client.onNotes(status => this.#handlers.notes(status));
			// What a person's page asks for: everything committed and everyone who connects, as it happens.
			await client.request({ op: "watch" });
			const notes = await client.request({ op: "note.watch" });
			this.#client = client;
			this.me = client.hello.principal;
			this.#delay = RETRY_MIN_MS;
			this.#set({ status: "online", error: null }, true);
			this.#handlers.notes(notes);
			reason = await client.ended;
		} catch (err) {
			reason = err instanceof Error ? err.message : String(err);
		}
		made?.close();
		this.#client = null;
		if (this.#stopped) return;
		// The first line says what happened; the rest is advice for the command line.
		this.#set({ status: "offline", error: reason.split("\n")[0] ?? reason }, false);
		this.#retry = setTimeout(() => void this.#connect(), this.#delay);
		this.#delay = Math.min(this.#delay * 2, RETRY_MAX_MS);
	}

	#set(state: LinkState, fresh: boolean): void {
		this.state = state;
		this.#handlers.changed(fresh);
	}
}
