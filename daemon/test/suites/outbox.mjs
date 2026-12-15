// What an instance owes a peer and how it gets there, end to end over two daemons (`peer_outbox`,
// `deliver` in daemon/src/crossing.ts). The classification: `internal` from the peer's knowd is
// the row's own failure and holds back only later requests of its own lane (a direct channel),
// never another lane's; any other refusal (`unsupported` here) is final and holds back nothing;
// everything else, every link failure included, backs off the whole peer. Checked: a request
// failing `internal` holds back its own lane only, and a new request of another lane goes out at
// once; a refusal for good holds back nothing; `peer.list` shows what did not get through
// (`undeliverable`). The backoff a peer or a row earns is kept in memory only (lost on restart,
// when every row is tried again at once) and forgotten when the peer's endpoint connects again,
// which is how these checks avoid waiting on production timers. Two instances: alpha (ann) sends,
// bravo (pat; agent pb) receives; bravo's stand-in endpoint is wrapped to fail on purpose for the
// requests a check names and to record the order of the rest. Needs the stand-in endpoint, so it
// checks nothing under LINK=real. Peer-wide failures (`unreachable`, `timeout`, `lost`), the
// backoff's timing, and a `pair` answer behind a `link` request are in outboxorder.mjs.
// Run with `bun daemon/test/run.mjs outbox`.
import { check, connect, done, instances, linkBy, REAL, section, setDown, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
if (REAL) {
	console.log("outbox: needs the stand-in endpoint to fail on purpose; nothing is checked under LINK=real");
	await stopAll(list);
	done();
}

const ann = await connect(A.port, { kind: "user", name: "ann" });
const pat = await connect(B.port, { kind: "user", name: "pat" });
await connect(B.port, { kind: "agent", project: "pb" }, { owner: "pat" });
const open = { contact: true, agents: "all" };
const linked = await linkBy(ann, pat, open);
check("alpha–bravo linked", linked.accepted === true, linked);
await ann.req({ op: "peer.grant", peer: "bravo", ...open });
await pat.req({ op: "peer.grant", peer: "alpha", ...open });
await ann.req({ op: "peer.directory", peer: "bravo" });
await pat.req({ op: "peer.directory", peer: "alpha" });

// Two lanes: two direct channels of alpha's with bravo.
const one = (await ann.req({ op: "channel.direct", with: ["@pat:bravo"] })).name;
const two = (await ann.req({ op: "channel.direct", with: ["pb@bravo"] })).name;

/** What bravo's knowd took, in the order it took it: message ids. */
const arrived = [];
/** Answers a request bravo is sent instead of its knowd, or null to let it through. */
let failing = () => null;
const MARK = "the stand-in fails on purpose";
const inbound = B.link.inbound.bind(B.link);
B.link.inbound = async (from, alpn, req) => {
	const instead = failing(req);
	if (instead !== null) return { ok: false, error: `${MARK} (${instead})`, code: instead };
	const answer = await inbound(from, alpn, req);
	if (answer.ok && req.op === "peer.message") arrived.push(req.message.id);
	return answer;
};
const failOn = (code, ...bodies) => {
	failing = req => (req.op === "peer.message" && bodies.some(body => req.message.body === body) ? code : null);
};
const post = async (channel, body) => (await ann.req({ op: "channel.post", channel, body })).id;
const has = (...ids) => ids.every(id => arrived.includes(id));
const before = (a, b) => arrived.indexOf(a) !== -1 && arrived.indexOf(a) < arrived.indexOf(b);
const failed = async () => (await ann.req({ op: "peer.list" })).find(peer => peer.id === B.id)?.undeliverable ?? [];
/** How a queued message whose last failure says `why` stands in `peer.list`, once it does. */
const listed = why => until(async () => (await failed()).find(item => item.op === "peer.message" && item.error?.includes(why) && item.attempts > 0), 5_000);

// ─────────────────────────────────────────────────────────────────────────────────────────────
section("one request that keeps failing holds back only its own lane");
// Queued while bravo is away, so that what bravo does with them later is the queue's doing.
await setDown(B, true);
const stuck = await post(one, "stuck");
const other = await post(two, "another channel, queued behind it");
failOn("internal", "stuck");
await setDown(B, false);
// Bravo back: its endpoint says so, and the queue is tried at once rather than on its 5s retry.
A.link.push({ push: "link.peer", peer: B.id, connected: true });
// Fails when a failure of one request ends the pass (`return` for a `row` failure in deliver).
check("a later request of another lane gets through while one before it keeps failing", (await until(() => has(other), 5_000)) === true, arrived);
check("the failing one has not", !has(stuck), arrived);
const sameLane = await post(one, "same channel, after the stuck one");
const fresh = await post(two, "another channel, sent while one is stuck");
// Fails when `tell`/`postMessage` key on the peer rather than the lane (`hasOwed(…, laneOf(…))`).
check("a new request of another lane goes out at once", (await until(() => has(fresh), 3_000)) === true, arrived);
const leaked = await until(() => has(sameLane), 2_000);
// Fails when a lane is not blocked behind a failed row (`blocked.add(lane)` for a `row` failure).
check("its lane is held: the later message of the same channel does not overtake it", leaked === false, arrived);

const report = await listed(MARK);
// Fails without `undeliverable` from `toPeerInfo` in daemon/src/peers.ts.
check(
	"peer.list shows the stuck request: its op, that it was tried, why, and that it is still tried",
	report?.op === "peer.message" && report.attempts > 0 && report.refused === false && report.error.includes("internal") && typeof report.queued_at === "string",
	report,
);

failing = () => null;
// What the endpoint says when the two come into touch again: what the peer is owed is tried at once
// rather than after the backoff the stuck message earned (`forgetWaits`).
A.link.push({ push: "link.peer", peer: B.id, connected: true });
check("once it is taken, both of its lane arrive", (await until(() => has(stuck, sameLane), 5_000)) === true, arrived);
check("in the order they were queued", before(stuck, sameLane), arrived);

// ─────────────────────────────────────────────────────────────────────────────────────────────
section("a refusal for good holds nothing back");
await setDown(B, true);
const refusedOne = await post(one, "refused for good");
const behind = await post(one, "behind the refused one");
failOn("unsupported", "refused for good");
await setDown(B, false);
// Bravo back: its endpoint says so, and the queue is tried at once rather than on its 5s retry.
A.link.push({ push: "link.peer", peer: B.id, connected: true });
// Fails when a final refusal blocks its lane or ends the pass (the `continue` after `!again`).
check("a later request of the same lane still goes", (await until(() => has(behind), 5_000)) === true, arrived);
check("the refused one is not delivered", !has(refusedOne), arrived);
const refusal = await until(async () => (await failed()).find(item => item.refused), 3_000);
check("peer.list shows the refusal, refused", refusal?.op === "peer.message" && refusal.refused === true && refusal.error.includes("unsupported"), refusal);
failing = () => null;

await stopAll(list);
done();
