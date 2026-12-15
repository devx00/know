// The order a peer's queue is delivered in, in this process: the real `owe`/`deliverOwed` of
// daemon/src/crossing.ts on a database of this run's, with a stand-in link that records every
// attempt and fails the ones a check names, and a backoff scaled down to milliseconds through
// `Peering.outbox` (production keeps 5s doubling to 5 minutes). The classification checked:
// `PeerRefusal` `internal` is the row's own failure, any other refusal is final, and everything
// else (every `LinkFailure`, `timeout` and `lost` included, and any other error) backs off the
// whole peer. Checked: a `pair` answer is not held behind a `link` request while the peer is not
// accepted, and the `link` request waits for acceptance; `timeout` and `lost` back off the whole
// peer, so nothing of it goes before its backoff runs out and then all goes in `seq` order;
// `internal` holds back only the row's own lane, in order, with attempts spaced by the backoff
// rather than spinning, while another lane goes on; a peer that cannot be reached at all
// (`unreachable`) reorders nothing across lanes, and gets nothing new before its backoff runs out
// (a new request, the re-run after a pending send, `tell`), while `forgetWaits` (its endpoint
// connecting again) and an attach let what it is owed go at once. The backoff a peer or a row
// earns is kept in memory only (lost on restart, when every row is tried again at once). The
// spacing and count checks compare wall-clock gaps against the scaled backoff with a 3 ms
// tolerance; what each section turns on is which requests were tried, how often, and in what order.
// Also: an opener (`peer.direct`, or a request with a `notice`) held for any reason holds every
// later channel request of its peer, and `tell` queues a channel request while one is owed;
// whether a request has to queue (`hasOwed`) is one query on the stored `lane`/`opens`
// (migration 050) that reads no payload, checked by counting the queries and reading their text;
// a row's wait goes once a complete pass no longer finds the row (`heldWaits`).
// Run with `bun daemon/test/run.mjs outboxorder`.
import { generateKeyPairSync } from "node:crypto";
import { deliverAllOwed, deliverOwed, forgetWaits, hasOwed, heldWaits, owe, tell } from "../../src/crossing.ts";
import { connect, migrate } from "../../src/db.ts";
import { Hub } from "../../src/hub.ts";
import { LinkFailure, PeerRefusal } from "../../src/link.ts";
import * as peers from "../../src/peers.ts";
import { check, done, dropMade, scratchDatabase, section, until } from "../harness/lib.mjs";

/** An instance id as an endpoint has one: an Ed25519 public key, in hex. */
const instanceId = () => generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

const MIN = 20;
const MAX = 160;
/** How long after its `n`-th failure (from 1) a row may be tried again. */
const gap = n => Math.min(MIN * 2 ** (n - 1), MAX);
/** Timers fire no earlier than asked; this allows for the clock's own granularity. */
const SLACK = 3;

/** Every attempt to send, in order: which request, over what, when, and whether it got through. */
const attempts = [];
/** What the stand-in does with a request, by peer: throw to fail it, return to deliver it. */
const behaviour = new Map();
const fake = {
	async send(peerId, alpn, req) {
		const key = req.op === "peer.message" ? req.message.id : req.op === "peer.direct" ? `peer.direct:${req.with[0]}` : `${req.op}:${req.to ?? req.subscription}`;
		const one = { peer: peerId, key, alpn, op: req.op, at: Date.now(), ok: false, failedAt: null };
		attempts.push(one);
		try {
			await (behaviour.get(peerId) ?? (() => {}))(key, req, alpn);
		} catch (err) {
			one.failedAt = Date.now();
			throw err;
		}
		one.ok = true;
		return {};
	},
};

const sql = connect(await scratchDatabase("outboxorder"));
await migrate(sql);
const ctx = { sql, link: fake, hub: new Hub(), outbox: { retryMinMs: MIN, retryMaxMs: MAX } };
await peers.reportInstance(sql, { id: instanceId(), name: "alpha" });

let named = 0;
async function peer(status) {
	const id = instanceId();
	named += 1;
	await sql`insert into peers (id, name, given_name, status, tier, accepted_at)
		values (${id}, ${`bravo${named}`}, 'Bravo', ${status}, 'peer', case when ${status} = 'accepted' then now() end)`;
	return id;
}
const message = (channel, body) => ({
	op: "peer.message",
	channel,
	message: { id: crypto.randomUUID(), body, created_by: crypto.randomUUID(), created_at: new Date().toISOString() },
	as: crypto.randomUUID(),
	principals: [],
});
const tries = (peerId, key) => attempts.filter(one => one.peer === peerId && one.key === key);
const sent = (peerId, key) => tries(peerId, key).some(one => one.ok);
/** Where `key`'s delivery stands among a peer's deliveries; -1 when it was not delivered. */
const deliveredAt = (peerId, key) => attempts.filter(one => one.peer === peerId && one.ok).findIndex(one => one.key === key);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a pair answer is not held behind a link request while the peer is not accepted");
{
	const p = await peer("requested");
	const asked = message("direct:pair-check", "said before it was accepted");
	const answer = { op: "peer.answered", to: crypto.randomUUID(), about: null, accepted: false, as: crypto.randomUUID(), principals: [] };
	await owe(ctx, p, asked, "link");
	await owe(ctx, p, answer, "pair");
	const answerKey = `peer.answered:${answer.to}`;
	// Fails on d2093be, where a link row while not accepted ended the pass (`return`).
	check("the pair answer queued behind it is sent", (await until(() => sent(p, answerKey), 2_000, 5)) === true, attempts);
	// Fails without the gate in deliver (`next.alpn === "link" && peer.status !== "accepted"`).
	check("the link request is not even tried while the peer is not accepted", tries(p, asked.message.id).length === 0, attempts);
	await sql`update peers set status = 'accepted', accepted_at = now() where id = ${p}`;
	deliverOwed(ctx, p);
	check("once accepted, the link request is sent", (await until(() => sent(p, asked.message.id), 2_000, 5)) === true, attempts);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
for (const code of ["timeout", "lost"]) {
	section(`\`${code}\` backs off the whole peer`);
	// A backoff long enough that an attempt which jumped it stands out from one that waited.
	const paced = { ...ctx, outbox: { retryMinMs: 200, retryMaxMs: 200 } };
	const p = await peer("accepted");
	const x = message("direct:one", `x, which the peer does not answer once (${code})`);
	const y = message("direct:one", "y, after x in the same channel");
	const z = message("direct:two", "z, in another channel");
	// x's one failing send waits until all three are queued, so that they are all in the pass it fails in.
	let release = () => {};
	const gate = new Promise(resolve => (release = resolve));
	let failed = false;
	behaviour.set(p, async key => {
		if (key !== x.message.id || failed) return;
		failed = true;
		await gate;
		throw new LinkFailure(code, `no response was read (${code}, on purpose)`);
	});
	await owe(paced, p, x, "link");
	await until(() => tries(p, x.message.id).length > 0, 2_000, 5);
	await owe(paced, p, y, "link");
	await owe(paced, p, z, "link");
	release();
	await until(() => tries(p, x.message.id).some(one => one.failedAt !== null), 2_000, 5);
	const notBefore = tries(p, x.message.id)[0].failedAt + 200;
	check(`all three arrive once the backoff runs out (${code})`, (await until(() => [x, y, z].every(m => sent(p, m.message.id)), 2_000, 5)) === true, attempts);
	const after = attempts.filter(one => one.peer === p).slice(1);
	// Fails when `failureOf` answers `row` for it (the final `return "peer"`): z would be tried in the
	// same pass, at once; and without the backoff check in deliverOwed, the re-run the two owes asked
	// for would try again at once.
	check(`nothing of the peer is tried before its backoff runs out (${code})`, after.length > 0 && after.every(one => one.at >= notBefore - SLACK), { notBefore, after });
	check(
		`then in the order they were queued: x, y, z (${code})`,
		deliveredAt(p, x.message.id) === 0 && deliveredAt(p, y.message.id) === 1 && deliveredAt(p, z.message.id) === 2,
		attempts.filter(one => one.peer === p),
	);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("`internal` holds back only its own lane, at the backoff");
{
	const p = await peer("accepted");
	const x = message("direct:one", "x, which the peer's knowd keeps failing on");
	const y = message("direct:one", "y, after x in the same channel");
	const z = message("direct:two", "z, in another channel");
	let failX = true;
	behaviour.set(p, key => {
		if (key === x.message.id && failX) throw new PeerRefusal("internal", "the knowd failed (on purpose)");
	});
	await owe(ctx, p, x, "link");
	await owe(ctx, p, y, "link");
	await owe(ctx, p, z, "link");
	const reached = await until(() => tries(p, x.message.id).length >= 4, 3_000, 5);
	const seen = tries(p, x.message.id);
	check("x is tried again", reached === true, seen.length);
	// Fails when `failureOf` answers `peer` for `internal` (`err.code === "internal" ? "row"`): the pass ends at x.
	check("another lane is delivered meanwhile", sent(p, z.message.id), attempts);
	// Fails without `blocked.add(lane)` after a row failure.
	check("the same lane is not: y waits behind x", tries(p, y.message.id).length === 0, attempts);
	// Fails without the row's own wait (`waits.set(next.seq, at)`, or the `due > Date.now()` skip):
	// every pass, including the ones owe started, would try x again at once.
	const spacing = seen.slice(1).map((one, i) => ({ n: i + 1, waited: one.at - seen[i].at, least: gap(i + 1) }));
	check("x's attempts are spaced by the backoff", spacing.every(s => s.waited >= s.least - SLACK), spacing);
	const window = seen.at(-1).at - seen[0].at;
	let most = 1;
	for (let spent = gap(1); spent <= window + SLACK * most; spent += gap(most + 1)) most += 1;
	check(`and no more of them than the backoff allows in ${Math.round(window)}ms`, seen.length <= most, { tried: seen.length, most });
	failX = false;
	check("once x gets through, y follows", (await until(() => sent(p, y.message.id), 2_000, 5)) === true, attempts);
	check("x before y", deliveredAt(p, x.message.id) !== -1 && deliveredAt(p, x.message.id) < deliveredAt(p, y.message.id), attempts.filter(one => one.peer === p));
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a peer that cannot be reached at all reorders nothing");
{
	const p = await peer("accepted");
	let away = true;
	behaviour.set(p, () => {
		if (away) throw new LinkFailure("unreachable", "no route to the instance (on purpose)");
	});
	const first = message("direct:a", "first, while away");
	const second = message("direct:b", "second, while away");
	await owe(ctx, p, first, "link");
	check("first is tried at least twice while away", (await until(() => tries(p, first.message.id).length >= 2, 2_000, 5)) === true, attempts);
	const before = tries(p, first.message.id).length;
	await owe(ctx, p, second, "link");
	// The pass owe started: as a peer failure it tries first again and stops; were it the row's own,
	// first would wait out its longer backoff and second be tried instead.
	await until(() => tries(p, first.message.id).length > before || tries(p, second.message.id).length > 0, 1_000, 5);
	away = false;
	check("both arrive once it is back", (await until(() => sent(p, first.message.id) && sent(p, second.message.id), 2_000, 5)) === true, attempts);
	// Fails when `failureOf` answers `row` for `unreachable`: first's own wait (two failures, 40ms)
	// would outlast second's (one failure, 20ms), and second would go first.
	check("in the order they were queued, across lanes", deliveredAt(p, first.message.id) < deliveredAt(p, second.message.id), attempts.filter(one => one.peer === p));
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("nothing new to a peer bypasses its backoff");
// A longer backoff here, so that an attempt that jumped it stands out from one that waited.
const slow = { ...ctx, outbox: { retryMinMs: 400, retryMaxMs: 400 } };
/** A peer whose first attempt failed `unreachable` once `release` is called; the attempt and when its backoff runs out. */
async function away(lane, { pending = false } = {}) {
	const p = await peer("accepted");
	let down = true;
	let release = () => {};
	const gate = pending ? new Promise(resolve => (release = resolve)) : Promise.resolve();
	behaviour.set(p, async () => {
		if (!down) return;
		await gate;
		throw new LinkFailure("unreachable", "no route to the instance (on purpose)");
	});
	const row = message(lane, "the one that finds it away");
	await owe(slow, p, row, "link");
	return {
		p,
		row,
		release,
		back: () => {
			down = false;
		},
		/** The failure, once there is one, and the earliest the peer may be tried again after it. */
		failed: async () => {
			await until(() => tries(p, row.message.id).some(one => one.failedAt !== null), 2_000, 5);
			const failure = tries(p, row.message.id).find(one => one.failedAt !== null);
			return failure === undefined ? null : failure.failedAt + 400;
		},
	};
}
const since = (p, at) => attempts.filter(one => one.peer === p && one.at >= at);

{
	// (i) A new request of another lane, queued while the peer is in its backoff.
	const one = await away("direct:i-a");
	const notBefore = await one.failed();
	check("(i) the first attempt failed", notBefore !== null, attempts);
	const from = Date.now();
	await owe(slow, one.p, message("direct:i-b", "queued while it is away"), "link");
	await until(() => since(one.p, from).length > 0, 2_000, 5);
	const early = since(one.p, from).filter(a => a.at < notBefore - SLACK);
	// Fails without the backoff check in deliverOwed (`if (wait !== undefined && wait > Date.now())`):
	// owe's pass would try at once.
	check("(i) nothing is tried before the peer's backoff runs out", since(one.p, from).length > 0 && early.length === 0, { notBefore, tried: since(one.p, from) });
	one.back();
}

{
	// (ii) The same with a send pending when the new request comes: the pass that the request asks
	// for runs after the failure, which is when the backoff is set.
	const one = await away("direct:ii-a", { pending: true });
	await until(() => tries(one.p, one.row.message.id).length > 0, 2_000, 5);
	await owe(slow, one.p, message("direct:ii-b", "queued while a send is pending"), "link");
	one.release();
	const notBefore = await one.failed();
	await until(() => attempts.filter(a => a.peer === one.p).length > 1, 2_000, 5);
	const later = attempts.filter(a => a.peer === one.p).slice(1);
	// Fails without the same check: the re-run in deliverOwed's `finally` starts a pass at once.
	check("(ii) the re-run after a pending send waits out the backoff too", later.length > 0 && later.every(a => a.at >= notBefore - SLACK), { notBefore, later });
	one.back();
}

{
	// (iii) What would be sent at once is queued while the peer is in its backoff.
	const one = await away("direct:iii-a");
	const notBefore = await one.failed();
	const told = message("direct:iii-b", "told while it is away");
	const row = await peers.peerById(sql, one.p);
	await tell(slow, row, told);
	const at = Date.now();
	// Fails without `inBackoff(peer.id) ||` in tell: it would send it directly.
	check("(iii) tell sends nothing while the peer is in its backoff", at < notBefore && tries(one.p, told.message.id).length === 0, { at, notBefore, tries: tries(one.p, told.message.id) });
	const queued = await sql`select 1 from peer_outbox where peer = ${one.p} and req->'message'->>'id' = ${told.message.id}`;
	check("(iii) and queues it instead", queued.length === 1, queued.length);
	one.back();
}

{
	// (iv) The endpoint connecting again forgets the backoff, and what is owed goes at once.
	const one = await away("direct:iv-a");
	const notBefore = await one.failed();
	one.back();
	forgetWaits(one.p);
	deliverOwed(slow, one.p);
	await until(() => sent(one.p, one.row.message.id), 2_000, 5);
	const got = tries(one.p, one.row.message.id).find(a => a.ok);
	// Fails without `peerNotBefore.delete(peer)` in forgetWaits: the pass would wait for the timer.
	check("(iv) after forgetWaits it is delivered at once, before the backoff would have run out", got !== undefined && got.at < notBefore - SLACK, { notBefore, got });
}

{
	// (iv) The same for this instance's own endpoint attaching anew: `deliverAllOwed` forgets every
	// peer's backoff before it delivers, since an endpoint that was itself away made them all look away.
	const one = await away("direct:iv-b");
	const notBefore = await one.failed();
	one.back();
	await deliverAllOwed(slow);
	await until(() => sent(one.p, one.row.message.id), 2_000, 5);
	const got = tries(one.p, one.row.message.id).find(a => a.ok);
	// Fails without `forgetWaits(row.peer)` in deliverAllOwed: the pass would wait for the timer.
	check("(iv) after an attach (deliverAllOwed) it is delivered at once, before the backoff would have run out", got !== undefined && got.at < notBefore - SLACK, { notBefore, got });
}


// ───────────────────────────────────────────────────────────────────────────────────────────
section("a held opener holds the channel requests after it");
{
	const p = await peer("accepted");
	const opener = { op: "peer.direct", between: [crypto.randomUUID()], with: [crypto.randomUUID()], as: crypto.randomUUID(), principals: [] };
	const openerKey = `peer.direct:${opener.with[0]}`;
	const said = message("direct:opened-by-it", "said in the channel the opener makes there");
	let failOpener = true;
	behaviour.set(p, key => {
		if (key === openerKey && failOpener) throw new PeerRefusal("internal", "the knowd failed on the opener (on purpose)");
	});
	await owe(ctx, p, opener, "link");
	await owe(ctx, p, said, "link");
	check("the opener is tried again", (await until(() => tries(p, openerKey).length >= 3, 2_000, 5)) === true, tries(p, openerKey).length);
	// Fails without the barrier in deliver (`if (openerHeld && next.lane.startsWith("channel:"))`):
	// the message has a lane of its own and would go in the first pass, before its channel exists there.
	check("the message behind it is not tried while it is held", tries(p, said.message.id).length === 0, attempts.filter(one => one.peer === p));
	const told = message("direct:another", "told while an opener is owed");
	await tell(ctx, await peers.peerById(sql, p), told);
	// Fails without the opener clause in hasOwed (`or exists (… and opens and refused_at is null)`):
	// tell would send it directly.
	check("tell queues a channel request while an opener is owed", tries(p, told.message.id).length === 0, attempts.filter(one => one.peer === p));
	failOpener = false;
	check("once the opener goes, both follow", (await until(() => sent(p, said.message.id) && sent(p, told.message.id), 2_000, 5)) === true, attempts);
	check(
		"the opener first",
		deliveredAt(p, openerKey) === 0 && deliveredAt(p, said.message.id) > 0 && deliveredAt(p, told.message.id) > 0,
		attempts.filter(one => one.peer === p),
	);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("whether a request has to queue is one query on the stored lane");
{
	const p = await peer("accepted");
	const asked = [];
	const counting = (strings, ...values) => {
		asked.push(strings.join("$"));
		return sql(strings, ...values);
	};
	const owed = await hasOwed(counting, p, "channel:nowhere");
	// Fails on the paging form, which read `req` for every row and asked once per page.
	check("one query", asked.length === 1, asked);
	check("on `lane` and `opens`, never the payload", asked.length === 1 && /\blane\b/.test(asked[0]) && /\bopens\b/.test(asked[0]) && !/\breq\b/.test(asked[0]), asked);
	check("and nothing is owed", owed === false);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a row's wait does not outlive the row");
{
	const p = await peer("accepted");
	const subscription = crypto.randomUUID();
	behaviour.set(p, key => {
		if (key === `peer.nudge:${subscription}`) throw new PeerRefusal("internal", "the knowd failed on the nudge (on purpose)");
	});
	await owe(ctx, p, { op: "peer.nudge", subscription, after: 1, as: crypto.randomUUID(), principals: [] }, "link");
	check("its failure leaves one wait", (await until(() => heldWaits(p) === 1, 2_000, 5)) === true, heldWaits(p));
	// As a newer nudge for the same subscription does (nudging.ts).
	await sql`delete from peer_outbox where peer = ${p} and req->>'op' = 'peer.nudge' and req->>'subscription' = ${subscription}`;
	deliverOwed(ctx, p);
	// Fails without the pruning at the end of a complete pass (`if (!seen.has(seq)) waits.delete(seq)`).
	check("the next complete pass drops it", (await until(() => heldWaits(p) === 0, 2_000, 5)) === true, heldWaits(p));
}

// Everything delivered, so that no retry timer is left to run against a closed database.
await until(async () => (await sql`select count(*)::int as n from peer_outbox where refused_at is null`)[0].n === 0, 3_000, 20);
await sql.close();
await dropMade();
done();
