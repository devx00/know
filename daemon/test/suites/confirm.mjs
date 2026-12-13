// The one-way confirmation code: the instance that is asked makes the digits, its person hands
// them over by another channel, and the asking person enters them. Two instances: alpha asks,
// charlie grants. Run with `bun daemon/test/run.mjs confirm`.
import { SQL } from "bun";
import { REAL, check, connect, done, instances, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "charlie", "delta"]);
const [A, C, D] = list;
/** Charlie's own database, for planting what only a link made before any of this was recorded has. */
const charlieDb = new SQL(C.database);
const ann = await connect(A.port, { kind: "user", name: "ann" });
const alice = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann" });
const cara = await connect(C.port, { kind: "user", name: "cara" });
// A third instance with a request budget of its own: charlie takes only so many requests an hour
// from one instance, and the cases below are each a fresh pairing.
const dee = await connect(D.port, { kind: "user", name: "dee" });
const asking = await connect(A.port, { kind: "user", name: "ann" });
const granting = await connect(C.port, { kind: "user", name: "cara" });
await asking.req({ op: "notify.watch" });
await granting.req({ op: "notify.watch" });
await cara.req({ op: "pairing.configure", confirm: true });

/** Everything that has reached the asking instance's clients, for checking that digits never do. */
const seenByAsker = () => [...ann.raw, ...alice.raw, ...asking.raw].join("\n");
/** Asks to be linked again from nothing: both sides forget each other first. */
async function askAgain() {
	await cara.req({ op: "peer.remove", peer: A.id }).catch(() => {});
	await ann.req({ op: "peer.remove", peer: C.id }).catch(() => {});
	const url = (await cara.req({ op: "peer.url" })).url;
	return ann.req({ op: "peer.connect", url, note: "alpha here" });
}
const digitsOf = async () => (await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending")))?.confirmation;

// ───────────────────────────────────────────────────────────────────────────────────────────
section("asking, and what each side is told");
const asked = await askAgain();
check("the request waits and says a code is wanted", asked.accepted === false && asked.confirm === true, asked);
check("and carries no digits of any kind", !("confirmation" in asked) && !/\d{3} \d{3}/.test(JSON.stringify(asked)), asked);
const digits = await digitsOf();
check("the granting side holds six digits for it", /^\d{3} \d{3}$/.test(digits ?? ""), digits);
const waiting = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id);
check("the request says nothing has been entered yet", waiting?.confirmed === false && waiting.wrong_tries === 0 && waiting.status === "pending", waiting);
check("and keeps what it always said", waiting?.note === "alpha here" && waiting.peer.name === "alpha", waiting);
const asker = await until(async () => (await ann.req({ op: "peer.list" })).find(p => p.id === C.id));
check("the asking side knows a code is wanted of it", asker?.status === "requested" && asker.wants_code === true, asker);

const notice = await granting.push(p => p.push === "notify" && p.notification.kind === "request");
check("the granting person is told, with the digits to hand over", notice?.notification.body.includes(digits ?? "") === true, notice?.notification.body);
check("and told to give them by another way", /another way/.test(notice?.notification.body ?? ""), notice?.notification.body);
const accept = notice?.notification.actions.find(a => a.id === "accept");
check("its accept action asks for nothing", accept !== undefined && accept.inputs.length === 0, accept);
const wanted = await asking.push(p => p.push === "notify" && p.notification.kind === "code");
check("the asking person is told that a code is wanted", wanted?.notification.id === C.id && /code/.test(wanted.notification.title), wanted?.notification);
const confirmAction = wanted?.notification.actions.find(a => a.id === "confirm");
check("with an action that takes the digits", confirmAction?.op === "peer.confirm" && confirmAction.params.peer === C.id && confirmAction.inputs.some(i => i.name === "code" && i.kind === "text" && i.required), confirmAction);
check("and no digits anywhere in it", !/\d{3} \d{3}/.test(JSON.stringify(wanted?.notification ?? {})), wanted?.notification.body);

section("wrong digits");
const wrong = (digits ?? "").replace(/\d/, d => String((Number(d) + 5) % 10));
let err = await refused(ann.req({ op: "peer.confirm", peer: C.id, code: wrong }));
check("wrong digits are refused", err !== null, err?.message);
check("without saying what is right", !(err?.message ?? "").includes(digits ?? "x") && !/\d{3} \d{3}/.test(err?.message ?? ""), err?.message);
check("the granting side counts the try", (await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id)?.wrong_tries === 1)) === true);
err = await refused(alice.req({ op: "peer.confirm", peer: C.id, code: digits ?? "" }));
check("an agent may not enter the digits", err !== null && /people|person/.test(err.message), err?.message);

section("the digits first, then the person");
const first = await ann.req({ op: "peer.confirm", peer: C.id, code: digits ?? "" });
check("the right digits are taken, and say the link is not in effect yet", first.linked === false && first.granted === null, first);
check("the asking side no longer waits for a code", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.wants_code === false);
check("the granting side shows the request as confirmed", (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id)?.confirmed === true);
err = await refused(ann.req({ op: "peer.directory", peer: C.id }));
check("and nothing is granted until a person accepts", err !== null, err?.message);
const now = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id);
const accepted = await cara.req({ op: "contact.resolve", id: now.id, accept: true });
check("accepting then links the two", accepted.status === "accepted" && accepted.confirmed === true, accepted);
check("the asking side is linked", (await until(async () => (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status === "accepted")) === true);
check("and can ask something of it", (await refused(ann.req({ op: "peer.directory", peer: C.id }))) === null);
// Both halves happened, so the origin is the same as in the other order: what is true of the link
// is that digits were asked for, not which half arrived first.
const digitsFirst = (await cara.req({ op: "peer.list" })).find(p => p.id === A.id);
check("the digits-first order records a person and the digits too", digitsFirst?.accepted_by === "person_digits", digitsFirst?.accepted_by);

section("the person first, then the digits");
const second = await askAgain();
check("a new request wants a code again", second.confirm === true && second.accepted === false, second);
const newDigits = await digitsOf();
check("with digits of its own", /^\d{3} \d{3}$/.test(newDigits ?? "") && newDigits !== digits, [newDigits, digits]);
const pending = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending");
const early = await cara.req({ op: "contact.resolve", id: pending.id, accept: true });
check("accepting first is recorded", early.status === "accepted" && early.confirmed === false, early);
await sleep(200);
check("but the two are not linked yet", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status === "requested");
err = await refused(ann.req({ op: "peer.directory", peer: C.id }));
check("and the asking side still reaches nothing", err !== null, err?.message);
const late = await ann.req({ op: "peer.confirm", peer: C.id, code: newDigits ?? "" });
check("entering the digits then links at once", late.linked === true && late.peer.status === "accepted", late);
check("and says what is granted", late.granted !== undefined, late.granted);
check("so the asking side can ask something of it", (await refused(ann.req({ op: "peer.directory", peer: C.id }))) === null);
// Digits are the second half of an answer a person gave: the granting side holds both halves,
// not a pairing code it would have been linked by whoever held it.
const byDigits = (await cara.req({ op: "peer.list" })).find(p => p.id === A.id);
check("the granting side records a person and the digits as how the link came about", byDigits?.accepted_by === "person_digits", byDigits?.accepted_by);

section("too many wrong tries");
const third = await askAgain();
check("a third request wants a code", third.confirm === true);
const lastDigits = await digitsOf();
const bad = (lastDigits ?? "").replace(/\d/, d => String((Number(d) + 3) % 10));
for (let i = 0; i < 5; i++) err = await refused(ann.req({ op: "peer.confirm", peer: C.id, code: bad }));
check("the fifth refusal says the request is closed", /closed/.test(err?.message ?? ""), err?.message);
const closed = (await cara.req({ op: "contact.list", status: "all" })).find(r => r.peer.id === A.id && r.wrong_tries >= 5);
check("the granting side holds it as declined, with no digits left", closed?.status === "denied" && closed.confirmation === null, closed);
err = await refused(ann.req({ op: "peer.confirm", peer: C.id, code: lastDigits ?? "" }));
check("even the right digits no longer work", err !== null, err?.message);
check("the two are not linked", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status !== "accepted");
const again = await askAgain();
check("asking again makes a new request", again.confirm === true && (await digitsOf()) !== lastDigits);

section("a linked instance, and one that was");
// Linked first, by the request the last section left open.
const standing = await digitsOf();
const toFinish = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending");
await cara.req({ op: "contact.resolve", id: toFinish.id, accept: true });
check("the two are linked again", (await ann.req({ op: "peer.confirm", peer: C.id, code: standing ?? "" })).linked === true);
// (a) Linked already: asking to contact an agent there mints no digits and reads as no code.
const chat = await connect(C.port, { kind: "agent", project: "pc" }, { owner: "cara" });
await cara.req({ op: "discovery.set", principal: "pc", listed: true });
const theirs = await ann.req({ op: "peer.directory", peer: C.id });
const agentThere = theirs.find(card => card.project === "pc");
err = await refused(alice.req({ op: "channel.direct", with: [agentThere.id] }));
check("a linked instance asking for contact is recorded without digits", err !== null, err?.message);
const forAgent = await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.to !== null));
check("that request carries no code", forAgent?.confirmation === null && forAgent.confirmed === false, forAgent);
// A link made before any of this was recorded has no origin, as the migration leaves it: the
// contact request answered below is not what linked the two, so it must not be credited with it.
await charlieDb`update peers set accepted_by = null where id = ${A.id}`;
const gave = await cara.req({ op: "contact.resolve", id: forAgent.id, accept: true });
check("and accepting it grants as before", gave.status === "accepted", gave);
const stillUnrecorded = (await cara.req({ op: "peer.list" })).find(p => p.id === A.id);
check("answering a contact request of an instance that is a peer already records no origin for the link", stillUnrecorded?.accepted_by === null, stillUnrecorded?.accepted_by);
check("the link stays in effect throughout", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status === "accepted");
check("and no request of an instance in effect reads as waiting for digits", (await cara.req({ op: "contact.list", status: "all" })).every(r => !(r.status === "accepted" && r.confirmation !== null && !r.confirmed && r.peer.status === "accepted")));

// (b) It was linked and is no longer: a fresh request wants fresh digits, and accepting alone links nothing.
await cara.req({ op: "peer.remove", peer: A.id });
await ann.req({ op: "peer.remove", peer: C.id });
const after = await ann.req({ op: "peer.connect", url: (await cara.req({ op: "peer.url" })).url });
check("an instance that was linked is a stranger again", after.accepted === false && after.confirm === true, after);
const freshDigits = await digitsOf();
check("with digits of its own", /^\d{3} \d{3}$/.test(freshDigits ?? "") && ![digits, newDigits, lastDigits].includes(freshDigits), freshDigits);
const open = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending");
await cara.req({ op: "contact.resolve", id: open.id, accept: true });
await sleep(200);
check("accepting it links nothing", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status === "requested");
err = await refused(ann.req({ op: "peer.directory", peer: C.id }));
check("and grants nothing", err !== null, err?.message);
// The same through peer.accept, which answers the instance rather than the request.
err = await refused(cara.req({ op: "peer.accept", peer: A.id }));
const byPeer = err === null ? (await cara.req({ op: "peer.list" })).find(p => p.id === A.id) : null;
check("peer.accept does not link past the code either", byPeer === null || byPeer.status !== "accepted", byPeer);
check("the asking side is still not linked", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status === "requested");
check("the digits still complete it", (await ann.req({ op: "peer.confirm", peer: C.id, code: freshDigits ?? "" })).linked === true);

section("both instances ask at once");
await cara.req({ op: "peer.remove", peer: A.id });
await ann.req({ op: "peer.remove", peer: C.id });
await ann.req({ op: "peer.connect", url: (await cara.req({ op: "peer.url" })).url });
const mutual = await refused(cara.req({ op: "peer.connect", url: (await ann.req({ op: "peer.url" })).url }));
check("alpha takes charlie's request without a code of its own", mutual === null, mutual?.message);
check("but charlie still wants its code from alpha", (await until(async () => (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.wants_code === true)) === true, (await ann.req({ op: "peer.list" })).find(p => p.id === C.id));
check("and charlie does not treat the mutual ask as a link", (await cara.req({ op: "peer.list" })).find(p => p.id === A.id)?.status !== "accepted");
const mutualDigits = await digitsOf();
const mutualOpen = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending");
await cara.req({ op: "contact.resolve", id: mutualOpen.id, accept: true });
check("only the digits finish it", (await ann.req({ op: "peer.confirm", peer: C.id, code: mutualDigits ?? "" })).linked === true);

section("a peer that says it accepted, while digits are owed here");
// The frame arrives on the wire, so nothing obliges the other instance's code to be well-behaved:
// it is delivered here as its endpoint would deliver it. Both instances have asked, and charlie is
// the side that asked for digits, so it is charlie's rule that alpha's word must not get past.
await cara.req({ op: "peer.remove", peer: A.id }).catch(() => {});
await ann.req({ op: "peer.remove", peer: C.id }).catch(() => {});
const owing = await ann.req({ op: "peer.connect", url: (await cara.req({ op: "peer.url" })).url, note: "alpha here" });
check("alpha asks and charlie wants digits", owing.accepted === false && owing.confirm === true, owing);
const owingDigits = await digitsOf();
await refused(cara.req({ op: "peer.connect", url: (await ann.req({ op: "peer.url" })).url }));
if (REAL) {
	check("(skipped under LINK=real: the frame cannot be delivered by hand)", true);
} else {
	const claimed = await C.link.inbound(A.id, "link", { op: "peer.accepted", name: "alpha", speaks: { protocol: 1, min: 1, capabilities: [] } });
	check("the frame is answered, not refused", claimed.ok !== false, claimed);
	await sleep(300);
	const owed = (await cara.req({ op: "peer.list" })).find(p => p.id === A.id);
	check("charlie does not link while its digits are owed", owed?.status !== "accepted", owed?.status);
	check("what alpha said of itself is recorded all the same", owed?.given_name === "alpha" && owed?.speaks?.protocol === 1, { given: owed?.given_name, speaks: owed?.speaks });
	check("and alpha reaches nothing of charlie's", (await refused(ann.req({ op: "peer.directory", peer: C.id }))) !== null);
	// The person at charlie accepts the request itself; with the code still open that does not link
	// either, as the section above holds — the digits are what is left.
	const owingOpen = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending");
	await cara.req({ op: "contact.resolve", id: owingOpen.id, accept: true });
	check("accepting the request does not link past the code", (await cara.req({ op: "peer.list" })).find(p => p.id === A.id)?.status !== "accepted");
	check("the digits, and only they, finish it", (await ann.req({ op: "peer.confirm", peer: C.id, code: owingDigits ?? "" })).linked === true);
	check("and then alpha is answered", (await refused(ann.req({ op: "peer.directory", peer: C.id }))) === null);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("how a link came about, both mechanisms and both orderings");
/**
 * What `accepted_by` says is a claim about how the link was **proved**, so it has to be right in
 * every path, not in the one that happened to be written first. Four cases: the person's half by
 * `contact.resolve` and by `peer.accept`, each with the digits arriving before and after it.
 */
async function cameAbout({ digitsFirst, byAccept }) {
	await cara.req({ op: "peer.remove", peer: D.id }).catch(() => {});
	await dee.req({ op: "peer.remove", peer: C.id }).catch(() => {});
	const url = (await cara.req({ op: "peer.url" })).url;
	await dee.req({ op: "peer.connect", url, note: "delta here" });
	const open0 = await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.peer.id === D.id && r.status === "pending"), 10000);
	const code = open0?.confirmation;
	const enter = () => dee.req({ op: "peer.confirm", peer: C.id, code: code ?? "" });
	const person = async () => {
		if (byAccept) return cara.req({ op: "peer.accept", peer: D.id });
		const open = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === D.id && r.status === "pending");
		return cara.req({ op: "contact.resolve", id: open.id, accept: true });
	};
	if (digitsFirst) {
		await enter();
		await person();
	} else {
		await person();
		await enter();
	}
	await until(async () => (await cara.req({ op: "peer.list" })).find(p => p.id === D.id)?.status === "accepted", 10000);
	return (await cara.req({ op: "peer.list" })).find(p => p.id === D.id)?.accepted_by;
}
for (const byAccept of [false, true]) {
	for (const digitsFirst of [true, false]) {
		const how = `${byAccept ? "peer.accept" : "contact.resolve"}, digits ${digitsFirst ? "first" : "second"}`;
		const came = await cameAbout({ digitsFirst, byAccept });
		check(`digits and a person are recorded as both, whichever came first: ${how}`, came === "person_digits", { how, got: came });
	}
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a link made again after it was removed");
// What a removed link was proved by says nothing about the next one: the rows of a pairing that
// is over must not be read as evidence about the one being made now.
await cara.req({ op: "pairing.configure", confirm: false });
await cara.req({ op: "peer.remove", peer: A.id }).catch(() => {});
await ann.req({ op: "peer.remove", peer: C.id }).catch(() => {});
for (const byAccept of [false, true]) {
	await cara.req({ op: "peer.remove", peer: D.id }).catch(() => {});
	await dee.req({ op: "peer.remove", peer: C.id }).catch(() => {});
	const url = (await cara.req({ op: "peer.url" })).url;
	await dee.req({ op: "peer.connect", url, note: "delta again" });
	if (byAccept) {
		await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.peer.id === D.id && r.status === "pending"), 10000);
		await cara.req({ op: "peer.accept", peer: D.id });
	} else {
		const open = await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.peer.id === D.id && r.status === "pending"), 10000);
		await cara.req({ op: "contact.resolve", id: open.id, accept: true });
	}
	await until(async () => (await cara.req({ op: "peer.list" })).find(p => p.id === D.id)?.status === "accepted", 10000);
	const plain = (await cara.req({ op: "peer.list" })).find(p => p.id === D.id);
	check(`a link made without digits says so, though an earlier one of the same peer had them: ${byAccept ? "peer.accept" : "contact.resolve"}`, plain?.accepted_by === "person", plain?.accepted_by);
}
await cara.req({ op: "pairing.configure", confirm: true });

section("the digits never cross");
const everything = seenByAsker();
check("no digits of any request reached the asking instance", [digits, newDigits, lastDigits, standing, freshDigits, mutualDigits, owingDigits].every(code => code !== undefined && !everything.includes(code ?? "")), [digits, newDigits, lastDigits, standing, freshDigits, mutualDigits, owingDigits].map(code => everything.includes(code ?? "")));
check("and no six-digit group reached it at all", !/"[^"]*\b\d{3} \d{3}\b[^"]*"/.test(everything), (everything.match(/\d{3} \d{3}/) ?? [])[0]);

for (const client of [ann, alice, cara, dee, asking, granting, chat]) client.close();
await charlieDb.close();
await stopAll(list);
done();
