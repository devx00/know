// What a conversation of a person's agents delivers to them, and what it does not: the activity
// a watching session is pushed without asking for it, unread, inbox items and notifications, as
// observing is taken up, stopped and taken up again. Locally and across linked instances, since
// a person observes the copy their own instance holds either way.
//
// The checks that matter here assert silence, which an empty result imitates for free: each one
// is paired with a positive measurement of the same push on the same connection — the message
// before it, the message after it, or the same message for a party to the conversation — so that
// a check that stopped running cannot pass.
// Run with `bun daemon/test/run.mjs observing`.
import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import { deliveryOf, delivers } from "../../../protocol/index.ts";
import { rekeyDirect } from "../../src/channels.ts";
import { check, connect, done, instances, linkBy, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "sam" });
const webapp = await connect(A.port, { kind: "agent", project: "webapp" }, { owner: "sam" });
const tidy = await connect(A.port, { kind: "agent", project: "tidy" }, { owner: "sam" });
const dana = await connect(B.port, { kind: "user", name: "dana" });
const work = await connect(B.port, { kind: "agent", project: "work" }, { owner: "dana" });
// A watching session is sent the activity of this instance, and one that asked for notifications
// is told what arrives for the person: the two unasked-for streams this is about.
for (const person of [sam, dana]) {
	await person.req({ op: "watch" });
	await person.req({ op: "notify.watch" });
}

const summary = async (person, channel) => (await person.req({ op: "channel.list", kind: "direct" })).find(one => one.name === channel);
const item = async (person, channel) => (await person.req({ op: "inbox.list", state: "all" })).find(one => one.channel === channel);
/** Every push that carried the message `id` to this session, whether as activity or as a message. */
const events = (person, id) => person.pushes.filter(push => (push.push === "activity" || push.push === "message") && push.message?.id === id);
const notices = (person, id) => person.pushes.filter(push => push.push === "notify" && push.notification.item?.last.id === id);

/**
 * One conversation between two agents, through the whole cycle, as seen by the person one of the
 * agents works for: before they observe it, while they do, after they stop, and when they take it
 * up again. `person` works for `agent`; `recipient` names the other agent, whose session is
 * `other`.
 */
async function cycle(label, agent, person, other, recipient) {
	section(label);
	const channel = await agent.req({ op: "channel.direct", with: [recipient] });
	const name = channel.name;
	check(`${label}: the conversation is between the two agents`, channel.participants.length === 2 && channel.participants.every(party => party.kind === "agent"), channel.participants.map(party => party.handle));

	const before = await agent.req({ op: "channel.post", channel: name, body: `${label}: before anyone observes` });
	check(`${label}: the agent it is addressed to is sent it`, (await other.push(push => push.push === "message" && push.message.id === before.id, 2000)) !== null, other.pushes.length);
	await sleep(250);
	check(`${label}: the person watching is sent nothing of it`, events(person, before.id).length === 0, events(person, before.id).map(push => push.push));
	check(`${label}: it opens no inbox item and tells them nothing`, (await item(person, name)) === undefined && notices(person, before.id).length === 0, await item(person, name));
	check(`${label}: and counts as nothing unread`, (await summary(person, name))?.unread === 0, await summary(person, name));
	const read = await person.req({ op: "channel.history", channel: name });
	check(`${label}: they read it whenever they ask`, read.some(message => message.id === before.id), read.length);
	const unobserved = await summary(person, name);
	check(`${label}: and reading it does not make them observe it`, unobserved?.delivered === false && unobserved.observing === undefined, unobserved);
	check(`${label}: which a client reads as a conversation they only read along in`, deliveryOf(unobserved) === "reading", deliveryOf(unobserved));

	await person.req({ op: "channel.post", channel: name, body: `${label}: the person answers` });
	const observed = await summary(person, name);
	check(`${label}: writing in it makes them observe it`, observed?.observing === "on" && observed.delivered === true, observed);
	check(`${label}: under the same name and the same two parties`, observed?.name === name && observed.participants.length === 2, { was: name, now: observed?.name });

	const next = await agent.req({ op: "channel.post", channel: name, body: `${label}: what the agent answers` });
	await until(async () => ((await item(person, name))?.last.id === next.id ? true : null));
	check(`${label}: what is said next is sent to them`, events(person, next.id).length === 1, events(person, next.id).length);
	await until(() => (notices(person, next.id).length > 0 ? true : null));
	check(`${label}: told in one line that asks nothing`, notices(person, next.id).length === 1 && notices(person, next.id)[0]?.notification.asks === false, notices(person, next.id)[0]?.notification.asks);
	check(`${label}: and counts as one unread`, (await summary(person, name))?.unread === 1, await summary(person, name));

	section(`${label}, stopped`);
	await person.req({ op: "channel.ack", channel: name, seq: next.seq });
	const stopped = await person.req({ op: "channel.observe", channel: name, observing: false });
	check(`${label}: stopping leaves the name and the parties as they were`, stopped.name === name && stopped.participants.length === 2, stopped.participants.map(party => party.handle));
	check(`${label}: and the wire says what is delivered, not only who takes part`, stopped.delivered === false && stopped.observing === "off", stopped);
	const ignored = await agent.req({ op: "channel.post", channel: name, body: `${label}: what is said after they stopped` });
	check(`${label}: the agent it is addressed to is still sent it`, (await other.push(push => push.push === "message" && push.message.id === ignored.id, 2000)) !== null, other.pushes.length);
	await sleep(250);
	check(`${label}: the person is sent nothing of it`, events(person, ignored.id).length === 0, events(person, ignored.id).map(push => push.push));
	check(`${label}: it is not gathered or told`, (await item(person, name))?.last.id === next.id && notices(person, ignored.id).length === 0, (await item(person, name))?.last.body);
	check(`${label}: and counts as nothing unread`, (await summary(person, name))?.unread === 0, await summary(person, name));
	check(`${label}: though they read it whenever they ask`, (await person.req({ op: "channel.history", channel: name })).some(message => message.id === ignored.id));

	section(`${label}, taken up again`);
	await person.req({ op: "channel.observe", channel: name, observing: true });
	check(`${label}: nothing they stepped away from is handed back`, (await summary(person, name))?.unread === 0, await summary(person, name));
	const after = await agent.req({ op: "channel.post", channel: name, body: `${label}: what is said once they are back` });
	await until(async () => ((await summary(person, name))?.unread === 1 ? true : null));
	check(`${label}: what is said from then on reaches them again`, events(person, after.id).length === 1, events(person, after.id).length);
	check(`${label}: and counts as one unread, not as all of it`, (await summary(person, name))?.unread === 1, await summary(person, name));
	return channel;
}

await cycle("local", api, sam, webapp, "webapp");

section("the same conversation across linked instances");
await linkBy(sam, dana, { contact: true, agents: "all" });
await linkBy(dana, sam, { contact: true, agents: "all" });
await api.req({ op: "peer.directory", peer: "bravo" });
await work.req({ op: "peer.directory", peer: "alpha" });
const linked = await cycle("linked", api, dana, work, "work@bravo");
check("an observer never becomes a party to it", (await summary(dana, linked.name))?.participants.length === 2, (await summary(dana, linked.name))?.participants.map(party => party.handle));

section("a topic channel is untouched by all of this");
await api.req({ op: "channel.create", name: "deploys", description: "what is being deployed" });
await api.req({ op: "channel.join", channel: "deploys" });
await webapp.req({ op: "channel.join", channel: "deploys" });
const posted = await api.req({ op: "channel.post", channel: "deploys", body: "the api is deployed" });
check("its members are sent it", (await webapp.push(push => push.push === "message" && push.message.id === posted.id, 2000)) !== null);
await until(async () => (events(sam, posted.id).length > 0 ? true : null));
check("and a watching person is sent it, as before", events(sam, posted.id).length === 1, events(sam, posted.id).length);
check("observing a topic channel is refused", (await refused(sam.req({ op: "channel.observe", channel: "deploys", observing: true }))) !== null);

section("a conversation of their own cannot be stopped");
const own = await sam.req({ op: "channel.direct", with: ["api"] });
const ownRefused = await refused(sam.req({ op: "channel.observe", channel: own.name, observing: false }));
check("their own agent writing to them is addressed to them", ownRefused !== null && ownRefused.message.includes("conversation of your own"), ownRefused?.message);
check("and they are still a party to it", (await summary(sam, own.name))?.joined === true, await summary(sam, own.name));
const byAgent = await refused(api.req({ op: "channel.observe", channel: linked.name, observing: false }));
check("an agent observes nothing at all", byAgent !== null, byAgent?.message);

section("a conversation they were made a party to before the rule");
// What migration 040 leaves behind, made here as it would be found there: the person takes part
// in a conversation of their agents, and an observer row says so without changing who is in it.
const db = new SQL(A.database);
const legacy = await webapp.req({ op: "channel.direct", with: ["tidy"] });
const legacyName = legacy.name;
await db`insert into channel_participants (channel, principal_id) values (${legacyName}, ${sam.me.id}::uuid) on conflict do nothing`;
await db`
	insert into channel_observers (channel, principal_id, observing, since)
	select ${legacyName}, ${sam.me.id}::uuid, true, c.created_at from channels c where c.name = ${legacyName}
	on conflict (channel, principal_id) do update set observing = true, since = excluded.since`;
const old = await webapp.req({ op: "channel.post", channel: legacyName, body: "what the agents say in an old conversation" });
await until(async () => ((await summary(sam, legacyName))?.unread === 1 ? true : null));
check("a party to it is sent what is said there as they were", events(sam, old.id).length === 1, events(sam, old.id).length);
check("and it counts as unread for them", (await summary(sam, legacyName))?.unread === 1, await summary(sam, legacyName));
const left = await sam.req({ op: "channel.observe", channel: legacyName, observing: false });
check("stopping one of those is allowed", left.observing === "off" && left.delivered === false, left);
check("and takes nobody out of it: the name and the parties are as they were", left.name === legacyName && left.participants.some(party => party.id === sam.me.id), left.participants.map(party => party.handle));
const afterLeaving = await webapp.req({ op: "channel.post", channel: legacyName, body: "what they said after it was stopped" });
await sleep(250);
check("what is said then reaches them no longer", events(sam, afterLeaving.id).length === 0, events(sam, afterLeaving.id).map(push => push.push));
check("and counts as nothing unread", (await summary(sam, legacyName))?.unread === 0, await summary(sam, legacyName));
check("though they still read every word of it", (await sam.req({ op: "channel.history", channel: legacyName })).some(message => message.id === afterLeaving.id));
// What every client is given to render: the conversation is theirs — they take part in it — and
// nothing in it is delivered to them. `observing || joined` could say only the first, which left
// the badge calling it delivered and the control offering Stop to somebody who had stopped.
const reloaded = await summary(sam, legacyName);
check("asked again, the wire says they take part and that nothing is delivered", reloaded?.joined === true && reloaded.delivered === false && reloaded.observing === "off", reloaded);
check("which a client reads as stopped, and so offers Observe", deliveryOf(reloaded) === "stopped" && delivers(reloaded) === false, deliveryOf(reloaded));
check("with nothing unread until they take it up again", reloaded?.unread === 0, reloaded);
const backOn = await sam.req({ op: "channel.observe", channel: legacyName, observing: true });
check("a party to it may take it up again, which is what that Observe does", backOn.delivered === true && backOn.observing === "on", backOn);
check("without making them any more a party to it than they were", backOn.joined === true && backOn.name === legacyName, backOn.participants.map(party => party.handle));
check("and hands them nothing of what they stepped away from", backOn.unread === 0, backOn);
const stoppedAgain = await sam.req({ op: "channel.observe", channel: legacyName, observing: false });
check("and it can be stopped again", stoppedAgain.delivered === false && stoppedAgain.observing === "off", stoppedAgain);
await sam.req({ op: "channel.post", channel: legacyName, body: "sam: and now I am reading again" });
const writtenIn = await summary(sam, legacyName);
check("writing in it takes it up again", writtenIn?.observing === "on" && writtenIn.delivered === true, writtenIn);
check("still without changing who takes part", writtenIn?.participants.some(party => party.id === sam.me.id) === true, writtenIn?.participants.map(party => party.handle));

section("two conversations merged into one keep what was decided about them");
// Narrow, against the real function and the real database: what `rekeyDirect` writes when the
// conversation it re-keys already has a copy under the new name and the two rows disagree. A
// merge may only reduce what reaches a person — an explicit stop survives it in every direction,
// and Observe is theirs to press again — because nothing can undo a delivery nobody asked for.
/**
 * Two conversations that become one: an agent of each pair is a principal of the same person, so
 * both come to be addressed by the name their parties make. `source` is what the conversation
 * that gives way says about sam, `target` what the one that survives says, null for no row at
 * all. Returns what the merged row says, or null when there is none.
 */
async function merged(label, source, target) {
	const personId = randomUUID();
	await db`insert into persons (id, key, name) values (${personId}::uuid, ${`key-${personId}`}, ${`merge-${label}`})`;
	const one = await connect(A.port, { kind: "agent", project: `merge-${label}-one` }, { owner: "sam" });
	const two = await connect(A.port, { kind: "agent", project: `merge-${label}-two` }, { owner: "sam" });
	const kept = await api.req({ op: "channel.direct", with: [one.me.handle] });
	const going = await api.req({ op: "channel.direct", with: [two.me.handle] });
	const [session] = await db`select id from sessions where principal_id = ${api.me.id}::uuid limit 1`;
	const [first] = await db`
		insert into messages (channel, body, created_by, session_id)
		values (${kept.name}, 'kept conversation', ${api.me.id}::uuid, ${session.id}) returning seq`;
	const [second] = await db`
		insert into messages (channel, body, created_by, session_id)
		values (${going.name}, 'earlier source message', ${api.me.id}::uuid, ${session.id}) returning seq`;
	const [third] = await db`
		insert into messages (channel, body, created_by, session_id)
		values (${going.name}, 'later source message', ${api.me.id}::uuid, ${session.id}) returning seq`;
	const [keptItem] = await db`
		insert into inbox_items (principal_id, channel, from_principal, first_seq, last_seq, messages, asks)
		values (${sam.me.id}::uuid, ${kept.name}, ${api.me.id}::uuid, ${first.seq}, ${first.seq}, 1, false) returning id`;
	await db`
		insert into inbox_items (principal_id, channel, from_principal, first_seq, last_seq, messages, asks)
		values (${sam.me.id}::uuid, ${going.name}, ${api.me.id}::uuid, ${second.seq}, ${third.seq}, 2, false)`;
	await db`update principals set person = ${personId}::uuid where id = any(array[${one.me.id}::uuid, ${two.me.id}::uuid])`;
	// The name both pairs come to be addressed by, read before the first of them is re-keyed to it.
	const [renamed] = await db`select know_direct_name(know_parties(array(
		select cp.principal_id from channel_participants cp where cp.channel = ${kept.name}))) as name`;
	await rekeyDirect(db, [one.me.id]);
	if (target !== null) {
		await db`insert into channel_observers (channel, principal_id, observing) values (${renamed.name}, ${sam.me.id}::uuid, ${target})`;
	}
	await db`insert into channel_observers (channel, principal_id, observing) values (${going.name}, ${sam.me.id}::uuid, ${source})`;
	await db.begin(tx => rekeyDirect(tx, [two.me.id]));
	const combined = (await sam.req({ op: "inbox.list", state: "all" })).find(one => one.id === keptItem.id);
	check(`${label}: the surviving inbox item counts both conversations`, combined?.messages === 3 && combined.last.seq === Number(third.seq), combined);
	check(`${label}: merging shown items invents no ask or unread`, combined?.asks === false && (await summary(sam, renamed.name))?.unread === 0, combined?.asks);
	await db.begin(tx => rekeyDirect(tx, [one.me.id, two.me.id]));
	const retried = (await sam.req({ op: "inbox.list", state: "all" })).find(one => one.id === keptItem.id);
	check(`${label}: repeating the rekey does not count the source twice`, retried?.messages === 3 && retried.state === "new", retried);
	const rows = await db`select observing from channel_observers where channel = ${renamed.name} and principal_id = ${sam.me.id}::uuid`;
	return rows[0]?.observing ?? null;
}
check("a stop carried into a conversation that had no row stays a stop", (await merged("a", false, null)) === false);
check("a stop meeting one that is observed stays a stop", (await merged("b", false, true)) === false);
check("one that is observed meeting a stop is stopped too", (await merged("c", true, false)) === false);
check("and two that deliver go on delivering", (await merged("d", true, null)) === true);

await db.close();
await stopAll(list);
done();
