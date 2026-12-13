// Two orderings in which a write decided before a round trip lands after something newer. Both
// were real: the second is the regression that the review of pull request #8 caught in its first
// head (an acceptance timed into this instance's own request left a peer linked with its digits
// still owed), and the first is a removed peer coming back when its identity answer arrived late.
//
//   bun daemon/test/run.mjs timing
//
// Two instances: alpha (its person: sam) and charlie (dana). It needs the stand-in endpoint
// (`harness/relay.mjs`): with `LINK=real` there is no answer to hold, and it says so and passes
// nothing.
//
// How the timing is forced. Nothing here sleeps. The stand-in endpoint hands a request to the
// other instance's knowd through `FakeLink.inbound` and gives the answer back to the sender; the
// two sections wrap that one method, take the real answer, do the competing thing to completion
// (each step awaited), and only then let the answer go back. The write under test is made by the
// request that waits for that answer (`peer.connect` both times, which awaits it), so when that
// request settles the write has happened and the checks read a settled state. A client's requests
// are answered one after another, so what is done while an answer is held goes over a second
// connection of the same person (`samToo`, `danaToo`).
//
// Section 1, "a peer removed while it answers who it is". alpha redeems an invite of charlie's;
// `peer.connect` then says who alpha's people are (`peer.identity`) and waits for charlie's
// answer. While that answer is held, sam removes charlie. The answer then carries what charlie
// calls itself, and the write that records it must leave a removed peer alone.
//   on master (f3022d5): the peer comes back `accepted`, in the endpoint's list, and answered:
//       FAIL the removed peer stays out of the list: {"status":"accepted","accepted_at":"…","wants_code":false}
//       FAIL and out of the endpoint's peer list
//       FAIL and alpha reaches nothing of charlie's
//   on d612d19: it comes back in `peer.list` as `pending`, as if it had asked:
//       FAIL the removed peer stays out of the list: {"status":"pending","accepted_at":null,"wants_code":false}
//   on 148dbcd: it stays removed; every check passes.
//
// Section 2, "the word of the other side, timed into this side's own request, with digits owed".
// charlie wants a code (`pairing.configure confirm`). alpha asks charlie, then charlie asks alpha:
// alpha takes that as a link, charlie does not, because the digits it asked of alpha are owed
// (charlie holds alpha as `requested`). charlie then asks once more, and while alpha's answer to
// that is held, a `peer.accepted` arrives at charlie from alpha. An unmodified alpha never sends
// that in this state; an instance that wants in without the digits can, and it is the one that
// answers the request, so the timing is its to choose. When the held answer lands, charlie's
// own rule has to stand: digits it asked for are owed until they are entered.
//   on master (f3022d5) and on 148dbcd: charlie holds alpha as `requested`, alpha's
//       `peer.directory` is refused; every check passes.
//   on d612d19: the older answer no longer undoes the acceptance, and neither does the rule:
//       FAIL charlie does not hold alpha linked: the digits are still owed: {"status":"accepted","accepted_at":"…","wants_code":false}
//       FAIL and alpha reaches nothing of charlie's
//   That `peer.accepted` is taken at all while digits are owed is the same on every head (the
//   `note:` line says what was seen); this section holds only that asking again takes it back.
//
// In all: d612d19 prints `11 passed, 3 failed`, 148dbcd `14 passed, 0 failed`, and master
// (f3022d5) `11 passed, 3 failed` with the three of section 1.
import { REAL, check, connect, done, instances, linkBy, refused, section, stopAll, until } from "../harness/lib.mjs";

if (REAL) {
	console.log("skipped: these orderings are forced at the stand-in endpoint, which LINK=real replaces");
	done();
}

const { list } = await instances(["alpha", "charlie"]);
const [A, C] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const samToo = await connect(A.port, { kind: "user", name: "sam" });
const dana = await connect(C.port, { kind: "user", name: "dana" });
const danaToo = await connect(C.port, { kind: "user", name: "dana" });
/** What alpha holds of charlie, and charlie of alpha; undefined when the peer is not listed. */
const charlieAtAlpha = async () => (await sam.req({ op: "peer.list" })).find(p => p.id === C.id);
const alphaAtCharlie = async () => (await dana.req({ op: "peer.list" })).find(p => p.id === A.id);
const brief = peer => (peer === undefined ? undefined : { status: peer.status, accepted_at: peer.accepted_at, wants_code: peer.wants_code });

/**
 * Holds the next answer `link` gets from its knowd to a request `op` of another instance: `then`
 * runs to its end after the answer was made and before the asking instance reads it. One shot.
 */
function holdAnswer(link, op, then) {
	const inbound = link.inbound.bind(link);
	const state = { held: false };
	link.inbound = async (from, alpn, req) => {
		const response = await inbound(from, alpn, req);
		if (req.op === op && !state.held) {
			state.held = true;
			link.inbound = inbound;
			await then(response);
		}
		return response;
	};
	return state;
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a peer removed while it answers who it is");
const identity = holdAnswer(C.link, "peer.identity", async () => {
	await samToo.req({ op: "peer.remove", peer: C.id });
});
// Not asserted: the request was overtaken by the removal, and what it then answers is not the point.
await refused(linkBy(dana, sam));
check("(setup) the removal happened while charlie's answer was held", identity.held === true);
const removed = await charlieAtAlpha();
check("the removed peer stays out of the list", removed === undefined, brief(removed));
check("and out of the endpoint's peer list", (await until(() => !A.link.gate.has(C.id), 4000, 50)) === true);
check("and alpha reaches nothing of charlie's", (await refused(sam.req({ op: "peer.directory", peer: C.id }))) !== null);

// Both forget each other, whatever the section left.
await dana.req({ op: "peer.remove", peer: A.id }).catch(() => {});
await sam.req({ op: "peer.remove", peer: C.id }).catch(() => {});

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the word of the other side, timed into this side's own request, with digits owed");
await dana.req({ op: "pairing.configure", confirm: true });
const asked = await sam.req({ op: "peer.connect", url: (await dana.req({ op: "peer.url" })).url });
check("(setup) charlie wants a code of alpha", asked.accepted === false && asked.confirm === true, asked);
const owed = async () => (await dana.req({ op: "contact.list", status: "all" })).find(r => r.peer.id === A.id && r.confirmation !== null && !r.confirmed);
const digits = (await until(owed))?.confirmation;
const alphaUrl = (await sam.req({ op: "peer.url" })).url;
const back = await refused(dana.req({ op: "peer.connect", url: alphaUrl }));
check("(setup) alpha takes charlie's own request", back === null, back?.message);
check("(setup) and charlie does not treat the mutual ask as a link", (await alphaAtCharlie())?.status === "requested", brief(await alphaAtCharlie()));
check("(setup) charlie's endpoint lets alpha in, as a real one would", (await until(() => C.link.gate.has(A.id), 4000, 50)) === true);

let word = null;
let midway;
const answer = holdAnswer(A.link, "peer.pair", async () => {
	word = await C.link.inbound(A.id, "link", { op: "peer.accepted", name: "alpha" });
	midway = await alphaAtCharlie();
});
const again = await refused(danaToo.req({ op: "peer.connect", url: alphaUrl }));
check("(setup) charlie asked once more and alpha's answer was held", again === null && answer.held === true, again?.message);
check(
	"while the answer was held, alpha's word left charlie holding it as requested",
	midway?.status === "requested",
	{ word: word?.ok === true ? "taken" : `refused (${word?.code})`, held: midway?.status },
);
const after = await alphaAtCharlie();
check("charlie does not hold alpha linked: the digits are still owed", after?.status !== "accepted", brief(after));
check("and alpha reaches nothing of charlie's", (await refused(sam.req({ op: "peer.directory", peer: C.id }))) !== null);
const still = await owed();
check("the request still waits for its digits", still !== undefined && still.confirmation === digits, still);
// The proper way through is unchanged: a person accepts, and the digits finish it.
if (still?.status === "pending") await dana.req({ op: "contact.resolve", id: still.id, accept: true });
const finished = await sam.req({ op: "peer.confirm", peer: C.id, code: digits ?? "" });
check("only the digits finish it", finished.linked === true, finished);
check("and then alpha is answered", (await refused(sam.req({ op: "peer.directory", peer: C.id }))) === null);

for (const client of [sam, samToo, dana, danaToo]) client.close();
await stopAll(list);
done();
