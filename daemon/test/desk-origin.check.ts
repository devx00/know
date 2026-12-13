/**
 * Checks that the desk takes a report only when it arrived from the local network (docs/desk.md,
 * "Reach"): what the endpoint says of the connection the request came over decides it, not only
 * what the endpoint says of its own reach. One knowd on a scratch database is enough; this
 * attaches to its `/link` socket in place of `know-link`, so no endpoint has to run and a
 * connection of any kind can be described to knowd.
 *
 *   KNOWD=ws://127.0.0.1:7701/ws KNOW_LINK_SECRET=<what that knowd was started with> \
 *     DATABASE_URL=<that knowd's database> bun daemon/test/desk-origin.check.ts
 *
 * `DATABASE_URL` is optional: with it, what a refusal left in the peer log is checked as well.
 *
 * It changes the database it is given and expects nothing of its own there: never point it at an
 * instance in use. A `know-link` attached to the same knowd is replaced while this runs.
 */
import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import { Client } from "../../cli/src/client.ts";
import { DESK_ACK } from "../src/desk.ts";

const env = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set; see the head of this file`);
	return value;
};

const KNOWD = env("KNOWD");
const SECRET = env("KNOW_LINK_SECRET");
const LINK_URL = KNOWD.replace(/\/ws$/, "/link");
/** The daemon's database, to read what a refusal left behind; the checks that need it are skipped without it. */
const sql = process.env.DATABASE_URL === undefined || process.env.DATABASE_URL === "" ? null : new SQL(process.env.DATABASE_URL);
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

// ── What a reporter is answered, in the shape it travels in ────────────────────────────────
// The desk is open to anyone here, so these are about the answer itself: what a reporter learns
// of a report, which is a state and the one acknowledgement, and never a word anybody wrote.
const said = (answer: unknown): Record<string, unknown> => (typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {});
const filed = said(await endpoint.carry(idOf("f5"), report("a reporter reading the answer"), { direct: true, local: true }));
check("a report is acknowledged with the one fixed sentence and a state", filed.ack === DESK_ACK && filed.state === "received", filed);
check("and the answer names no agent and does not say whether the sender was admitted", filed.desk === undefined && filed.held === undefined, filed);
const asked = said(await endpoint.carry(idOf("f5"), { op: "desk.status", ticket: filed.ticket, token: idOf("9f") }, { direct: true, local: true }));
check("asking after it answers a state", asked.state === "received", asked);
check("with no note and no result in it: nothing written here travels back", Array.isArray(asked.notes) && asked.notes.length === 0 && asked.result === undefined, asked);
check("and a reporter older than the queue can still read the answer, in the words it knows", asked.status === "open", asked.status);
// Nothing has been drained, so the state is still `received`; after a drain it is `taken up`,
// which such a reporter reads as `claimed`.
await owner.request({ op: "desk.admit", instance: idOf("f5") });
await owner.request({ op: "desk.drain" });
const afterDrain = said(await endpoint.carry(idOf("f5"), { op: "desk.status", ticket: filed.ticket, token: idOf("9f") }, { direct: true, local: true }));
check("once it is drained the state says so, in both vocabularies", afterDrain.state === "taken up" && afterDrain.status === "claimed", afterDrain);
check("and still with nothing of what the agent may have written", Array.isArray(afterDrain.notes) && afterDrain.notes.length === 0 && afterDrain.result === undefined, afterDrain);

// A desk with no agent at all takes reports just the same: the queue is what a desk is.
await owner.request({ op: "desk.configure", agent: null });
const queueOnly = said(await endpoint.carry(idOf("a7"), report("a machine reporting to a queue"), { direct: true, local: true }));
check("a desk with no agent takes a report and acknowledges it", queueOnly.state === "received" && queueOnly.ack === DESK_ACK, queueOnly);
const nothingDrained = await owner.request({ op: "desk.drain" });
check("and a drain with no agent gives nobody anything", nothingDrained.drained === 0, nothingDrained);
await owner.request({ op: "desk.configure", agent: "helpdesk" });

// A desk that is off answers as it always did: it owes a stranger no other answer, and records
// nothing of having been asked. Reports are on record by now, so the "never took a report" early
// return is not what answers here.
await owner.request({ op: "desk.configure", on: false, beyond_local: false });
const logged = async (): Promise<number> => {
	if (sql === null) return 0;
	const rows = await sql`select count(*)::int as n from peer_log where op in ('desk.report', 'desk.follow', 'desk.status')`;
	return rows[0]?.n ?? 0;
};
const before = await logged();
const off = await refusal(
	"with the desk off, a non-local report is refused as having no desk, not for where it came from",
	() => endpoint.carry(idOf("c2"), report("a machine behind a relay"), { direct: false, local: false }),
	/has no desk/,
);
check("and nothing of the local network is said", !/local network/.test(off), off);
const afterReport = await logged();
if (sql === null) console.log("ski  the peer log of a refusal is only read with DATABASE_URL set");
else check("and no trace of having asked is written to the peer log", afterReport === before, { before, after: afterReport });
await refusal(
	"desk.status on an off desk is answered as before, by the report it names",
	() => endpoint.carry(idOf("c2"), { op: "desk.status", ticket: randomUUID(), token: idOf("9f") }, { direct: false, local: false }),
	/no report of your instance/,
);
endpoint.close();
if (sql !== null) await sql.end();
console.log(`\n${passed} passed, ${failed.length} failed${failed.length === 0 ? "" : `:\n  ${failed.join("\n  ")}`}`);
process.exit(failed.length === 0 ? 0 : 1);
