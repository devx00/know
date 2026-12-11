/**
 * Checks that the desk takes a report only when it arrived from the local network (docs/desk.md,
 * "Reach"): what the endpoint says of the connection the request came over decides it, not only
 * what the endpoint says of its own reach. One knowd on a scratch database is enough; this
 * attaches to its `/link` socket in place of `know-link`, so no endpoint has to run and a
 * connection of any kind can be described to knowd.
 *
 *   KNOWD=ws://127.0.0.1:7701/ws KNOW_LINK_SECRET=<what that knowd was started with> \
 *     bun daemon/test/desk-origin.check.ts
 *
 * It changes the database it is given and expects nothing of its own there: never point it at an
 * instance in use. A `know-link` attached to the same knowd is replaced while this runs.
 */
import { randomUUID } from "node:crypto";
import { Client } from "../../cli/src/client.ts";

const env = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set; see the head of this file`);
	return value;
};

const KNOWD = env("KNOWD");
const SECRET = env("KNOW_LINK_SECRET");
const LINK_URL = KNOWD.replace(/\/ws$/, "/link");
/** An instance id is 64 hex characters. Nothing here verifies a key, so any 64 will do. */
const idOf = (seed: string): string => seed.repeat(64).slice(0, 64);

let passed = 0;
const failed: string[] = [];
function check(what: string, ok: boolean, seen?: unknown): void {
	if (ok) passed++;
	else failed.push(`${what}${seen === undefined ? "" : `\n      saw: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`}`);
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
}

/** The message a request is refused with; fails the check when it is not refused. */
async function refusal(what: string, run: () => Promise<unknown>, expect: RegExp): Promise<string> {
	try {
		const result = await run();
		check(what, false, result);
		return "";
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		check(what, expect.test(message), message);
		return message;
	}
}

interface LinkFrame {
	id?: number;
	ok?: boolean;
	result?: unknown;
	error?: string;
}

interface Pending {
	resolve(value: unknown): void;
	reject(err: Error): void;
}

/** A stand-in for `know-link`: attached to knowd, it hands it requests as another instance's. */
class Endpoint {
	#ws: WebSocket;
	#next = 1;
	#pending = new Map<number, Pending>();

	private constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.onmessage = event => {
			const frame: LinkFrame = JSON.parse(String(event.data));
			// Pushes (`link.peers`) carry no id; nothing here waits on one.
			if (frame.id === undefined) return;
			const pending = this.#pending.get(frame.id);
			if (pending === undefined) return;
			this.#pending.delete(frame.id);
			if (frame.ok === true) pending.resolve(frame.result);
			else pending.reject(new Error(frame.error ?? "refused"));
		};
	}

	static async attach(): Promise<Endpoint> {
		const ws = new WebSocket(LINK_URL);
		const open = Promise.withResolvers<void>();
		ws.onopen = () => open.resolve();
		ws.onerror = () => open.reject(new Error(`cannot reach ${LINK_URL}`));
		await open.promise;
		const endpoint = new Endpoint(ws);
		await endpoint.request({
			op: "link.hello",
			secret: SECRET,
			version: 1,
			instance: { id: idOf("a1b2c3d4"), name: "origin-check" },
			hints: ["127.0.0.1:47600"],
			relays: [],
		});
		return endpoint;
	}

	request(req: Record<string, unknown>): Promise<unknown> {
		const id = this.#next++;
		const answer = Promise.withResolvers<unknown>();
		this.#pending.set(id, answer);
		setTimeout(() => {
			if (this.#pending.delete(id)) answer.reject(new Error(`knowd did not answer ${String(req.op)}`));
		}, 20_000);
		this.#ws.send(JSON.stringify({ id, req }));
		return answer.promise;
	}

	/** One request of instance `from`, over a connection the endpoint describes as `origin`. */
	carry(from: string, req: Record<string, unknown>, origin: { direct: boolean; local: boolean } | undefined): Promise<unknown> {
		return this.request({ op: "link.request", from, alpn: "pair", req, ...(origin === undefined ? {} : { origin }) });
	}

	close(): void {
		this.#ws.close();
	}
}

const report = (name: string): Record<string, unknown> => ({
	op: "desk.report",
	ticket: randomUUID(),
	token: idOf("9f"),
	kind: "issue",
	subject: `from ${name}`,
	body: `A report filed by the origin check as ${name}.`,
	name,
	filed_as: null,
	certificate: null,
});

/** The ticket of a report that was taken; null when the answer is not one. */
function ticketOf(answer: unknown): string | null {
	if (typeof answer !== "object" || answer === null || !("ticket" in answer)) return null;
	return typeof answer.ticket === "string" ? answer.ticket : null;
}

const cwd = process.cwd();
const owner = await Client.connect({ url: KNOWD, user: "olive", cwd });
await Client.connect({ url: KNOWD, user: "olive", cwd, agent: { project: "helpdesk", title: "desk origin check" } });
const endpoint = await Endpoint.attach();

// The desk is on, with an agent, open to anyone: where a report came from is then all that is left to decide it.
await owner.request({ op: "desk.configure", on: true, agent: "helpdesk", kinds: ["issue", "help"], beyond_local: false });
const settings = await owner.request({ op: "desk.settings" });
check("the desk is on and takes reports from the local network only", settings.on && !settings.beyond_local, {
	on: settings.on,
	beyond_local: settings.beyond_local,
});

const taken = await endpoint.carry(idOf("b1"), report("a machine on the network"), { direct: true, local: true });
check("a report over a direct connection from a local address is taken", ticketOf(taken) !== null, taken);

const relayed = await refusal(
	"one that came through a relay is refused",
	() => endpoint.carry(idOf("c2"), report("a machine behind a relay"), { direct: false, local: false }),
	/local network only/,
);
check("and the refusal says it was the relay", /through a relay/.test(relayed), relayed);

const far = await refusal(
	"a direct connection from an address that is not local is refused",
	() => endpoint.carry(idOf("d3"), report("a machine on the internet"), { direct: true, local: false }),
	/local network only/,
);
check("and the refusal says it was the address", /not on a network this machine is on/.test(far), far);

const silent = await refusal(
	"an endpoint that says nothing of the connection is not taken as local",
	() => endpoint.carry(idOf("e4"), report("an older endpoint"), undefined),
	/local network only/,
);
check("and the refusal says the endpoint does not report it", /does not report where a request came from/.test(silent), silent);

await refusal(
	"desk.status is refused the same way",
	() => endpoint.carry(idOf("c2"), { op: "desk.status", ticket: randomUUID(), token: idOf("9f") }, { direct: false, local: false }),
	/local network only/,
);

await owner.request({ op: "desk.configure", beyond_local: true });
const beyond = await endpoint.carry(idOf("c2"), report("a machine behind a relay"), { direct: false, local: false });
check("with beyond_local set, a relayed report is taken", ticketOf(beyond) !== null, beyond);
const unknown = await endpoint.carry(idOf("e4"), report("an older endpoint"), undefined);
check("and so is one whose connection the endpoint does not describe", ticketOf(unknown) !== null, unknown);

endpoint.close();
console.log(`\n${passed} passed, ${failed.length} failed${failed.length === 0 ? "" : `:\n  ${failed.join("\n  ")}`}`);
process.exit(failed.length === 0 ? 0 : 1);
