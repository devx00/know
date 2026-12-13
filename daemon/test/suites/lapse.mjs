// A subscription that keeps the source's scopes is right only while the source is one of its
// owner's own instances. This is the way that ends with nobody on the subscribing instance doing
// anything that takes more than one instance to show: a revocation it hears of from another of the
// person's instances. Three instances, all pat's: alpha holds the key, and each of the others is
// certified by it. The other way, a certificate running out, is `expiry.mjs`: it takes no other
// instance, and is driven there at a time past the expiry rather than waited for.
// Run with `bun daemon/test/run.mjs lapse`.
import { check, connect, done, instances, linkBy, section, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie"]);
const [A, B, C] = list;
const patA = await connect(A.port, { kind: "user", name: "pat" });
const patB = await connect(B.port, { kind: "user", name: "pat" });
const patC = await connect(C.port, { kind: "user", name: "pat" });
const cara = await connect(C.port, { kind: "agent", project: "pc" }, { owner: "pat" });
const open = { contact: true, agents: "all" };
await linkBy(patB, patA, open);
await patA.req({ op: "peer.grant", peer: "bravo", ...open });
await linkBy(patC, patA, open);
await patA.req({ op: "peer.grant", peer: "charlie", ...open });
await linkBy(patB, patC, open);
await patC.req({ op: "peer.grant", peer: "bravo", ...open });

/** Adopts on `who` the certificate alpha has just offered it. */
async function adoptOffer(who) {
	await until(async () => {
		const status = await who.req({ op: "person.status" });
		return status.offers.length === 1 ? status : null;
	}, 20000);
	return who.req({ op: "person.adopt" });
}
/** The peer `name` as `who` lists it, once it is of `tier`. */
const peerAs = (who, name, tier) =>
	until(async () => {
		const peer = (await who.req({ op: "peer.list" })).find(one => one.name === name);
		return peer?.tier === tier ? peer : null;
	}, 20000);
/** The subscription `id` of `who`, once it has stopped. */
const stopped = (who, id, ms) =>
	until(async () => {
		const one = (await who.req({ op: "replica.list" })).find(row => row.id === id);
		return one?.state === "stopped" ? one : null;
	}, ms);
/** A type of `writer`'s, one entry of it, and `reader`'s subscription of `source` that has copied it. */
async function copiedOn(writer, reader, source, type, on_revoke) {
	await writer.req({ op: "type.define", name: type, description: `what ${type} covers`, schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
	const entry = await writer.req({ op: "entry.put", type, topic: type.replace(".", "-"), title: `Copied as ${type}`, scope: ["*"], data: { text: "Copied while it was pat's." } });
	const subscription = await reader.req({ op: "replica.create", peer: source.id, types: [type], every_seconds: 86400, on_revoke });
	const copy = await until(async () => {
		const got = await reader.req({ op: "entry.get", id: entry.id }).catch(() => null);
		return got !== null && got.restricted !== true ? got : null;
	}, 30000);
	return { entry, subscription, copy };
}

await patA.req({ op: "person.create" });
await patA.req({ op: "person.certify", instance: "bravo" });
await patA.req({ op: "person.certify", instance: "charlie" });
await adoptOffer(patB);
await adoptOffer(patC);
check("bravo sees charlie as one of pat's own", (await peerAs(patB, "charlie", "mine"))?.proven === true);
check("alpha sees bravo as one of pat's own", (await peerAs(patA, "bravo", "mine"))?.proven === true);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a revocation heard from another of the person's instances");
// Alpha revokes charlie. Bravo did not revoke anything: it hears of it from alpha, and that is the
// whole of what tells it that its subscription to charlie may no longer ask for everything.
const heard = await copiedOn(cara, patB, C, "note.heard", "hide");
check("bravo's copy of charlie's entry arrives", heard.copy !== null);
await patA.req({ op: "person.revoke", instance: "charlie" });
check("bravo hears of it, and charlie is no longer pat's there", (await peerAs(patB, "charlie", "peer")) !== null);
const stoppedByGossip = await stopped(patB, heard.subscription.id, 20000);
check("and bravo's subscription to charlie stops", stoppedByGossip !== null, (await patB.req({ op: "replica.list" })).find(row => row.id === heard.subscription.id)?.state);
check("saying why", /no longer one of your own instances/.test(stoppedByGossip?.stopped_reason ?? ""), stoppedByGossip?.stopped_reason);
const hiddenByGossip = await until(async () => {
	const got = await patB.req({ op: "entry.get", id: heard.entry.id }).catch(() => null);
	return got?.retired === true && JSON.stringify(got.scope) === JSON.stringify([patB.me.handle]) ? got : null;
}, 20000);
check("and its `hide` is carried out", hiddenByGossip !== null);

for (const client of [patA, patB, patC, cara]) client.close();
await stopAll(list);
done();
