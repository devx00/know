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
// Also: `undeliverable` is shown to a person and not to an agent; and a request taken back (a
// removed message) while the pass is sending the one before it is not sent from the page the
// pass read, which is placed exactly by holding that one at bravo's gate.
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

// Fails when `peer.list` gives `undeliverable` to any caller (`forPerson` in toPeerInfo, from
// `caller.principal.kind === "user"` in main.ts): a raw error may name what an agent may not read.
const agent = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann" });
const seenByAgent = (await agent.req({ op: "peer.list" })).find(peer => peer.id === B.id);
check(
	"an agent's peer.list does not show it: no undeliverable, for the same stuck row the person sees",
	report !== undefined && seenByAgent !== undefined && !("undeliverable" in seenByAgent) && !("undeliverable_total" in seenByAgent),
	seenByAgent,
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

// ─────────────────────────────────────────────────────────────────────────────────────────────
section("a request taken back while the pass sends the one before it does not go");
// Both queued while bravo is away, so that one pass reads them in one page.
await setDown(B, true);
const going = await post(one, "sent while the next is taken back");
const takenBack = await post(one, "taken back before it goes");
const gate = B.link.hold(req => req.op === "peer.message" && req.message.id === going);
await setDown(B, false);
A.link.push({ push: "link.peer", peer: B.id, connected: true });
check("the first is held at bravo's gate, mid-pass", (await until(() => gate.req !== null, 5_000)) === true);
// What the person does meanwhile: the removal drops the queued delivery (channels.ts, `removeMessage`).
await ann.req({ op: "message.remove", id: takenBack });
gate.open();
check("the first arrives", (await until(() => has(going), 5_000)) === true, arrived);
// Fails when the pass sends what its page read rather than reading the row again just before
// it sends (`select req, attempts from peer_outbox where seq = … and refused_at is null` and the
// `if (!row)` skip in deliver): the removed message would follow from the page.
check("the one taken back never arrives", (await until(() => has(takenBack), 2_000)) === false, arrived);

await stopAll(list);
done();
