// What an instance owes a peer and how it gets there (`peer_outbox`, `deliver` in
// daemon/src/crossing.ts): one request that keeps failing holds back only later requests of its
// own lane (a direct channel's), never another lane's; a failure of the peer as a whole reorders
// nothing; a refusal for good holds back nothing; and `peer.list` shows what did not get through.
// Two instances: alpha (ann) sends, bravo (pat; agent pb) receives, and bravo's stand-in endpoint
// is wrapped so that it fails on purpose for the requests a check names, and records in what order
// the others got through. Needs the stand-in endpoint, so it checks nothing under LINK=real.
// A `pair` answer not held behind a `link` request while the peer is not accepted is not checked:
// the harness has no way to hold a peer unaccepted with a link request queued for it.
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
const listed = (why, enough = item => item.attempts > 0) =>
	until(async () => (await failed()).find(item => item.op === "peer.message" && item.error?.includes(why) && enough(item)), 30_000);

// ─────────────────────────────────────────────────────────────────────────────────────────────
section("one request that keeps failing holds back only its own lane");
// Queued while bravo is away, so that what bravo does with them later is the queue's doing.
await setDown(B, true);
const stuck = await post(one, "stuck");
const other = await post(two, "another channel, queued behind it");
failOn("internal", "stuck");
await setDown(B, false);
// Fails when a failure of one request ends the pass (`return` for a `row` failure in deliver).
check("a later request of another lane gets through while one before it keeps failing", (await until(() => has(other), 30_000)) === true, arrived);
check("the failing one has not", !has(stuck), arrived);
const sameLane = await post(one, "same channel, after the stuck one");
const fresh = await post(two, "another channel, sent while one is stuck");
// Fails when `tell`/`postMessage` key on the peer rather than the lane (`hasOwed(…, laneOf(…))`).
check("a new request of another lane goes out at once", (await until(() => has(fresh), 10_000)) === true, arrived);
const leaked = await until(() => has(sameLane), 5_000);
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
// rather than after the backoff the stuck message earned (`forgetRowWaits`).
A.link.push({ push: "link.peer", peer: B.id, connected: true });
check("once it is taken, both of its lane arrive", (await until(() => has(stuck, sameLane), 10_000)) === true, arrived);
check("in the order they were queued", before(stuck, sameLane), arrived);

// ─────────────────────────────────────────────────────────────────────────────────────────────
section("a peer that cannot be reached at all reorders nothing");
await setDown(B, true);
const first = await post(two, "first, while away");
// Tried twice while away, so that its own backoff would put it after a request queued later.
await listed("no route", item => item.attempts >= 2);
const second = await post(one, "second, while away");
await setDown(B, false);
check("both arrive once it is back", (await until(() => has(first, second), 60_000)) === true, arrived);
// Fails when a failure of the link counts as the row's own (`failureOf` answering `row` for `unreachable`).
check("in the order they were queued, across lanes", before(first, second), arrived);

// ─────────────────────────────────────────────────────────────────────────────────────────────
section("a refusal for good holds nothing back");
await setDown(B, true);
const refusedOne = await post(one, "refused for good");
const behind = await post(one, "behind the refused one");
failOn("unsupported", "refused for good");
await setDown(B, false);
// Fails when a final refusal blocks its lane or ends the pass (the `continue` after `!again`).
check("a later request of the same lane still goes", (await until(() => has(behind), 30_000)) === true, arrived);
check("the refused one is not delivered", !has(refusedOne), arrived);
const refusal = await until(async () => (await failed()).find(item => item.refused), 10_000);
check("peer.list shows the refusal, refused", refusal?.op === "peer.message" && refusal.refused === true && refusal.error.includes("unsupported"), refusal);
failing = () => null;

await stopAll(list);
done();
