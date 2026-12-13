// What becomes of the conversations an older daemon left behind when its database is upgraded to
// this tree: the baseline of the compatibility window (`peer-protocol-1`) runs alpha, opens
// conversations through its public operations — one with a person named as a recipient, one where
// the daemon added the person as the owner of an agent, and one that reaches a linked instance —
// and alpha is then restarted from this working tree on the same database.
//
// Nothing of them is converted. The stored form of a membership says nothing about whether the
// person was named or added (`channel_participants` holds the channel and the principal and no
// more), so a conversion would have to guess, and guessing wrong drops a recipient, breaks the
// address the conversation is found by and splits its history. They keep their names, their
// participants and their delivery; what the upgrade adds is that the person can stop them.
// Run with `bun daemon/test/run.mjs upgrade`: it needs a working tree of the baseline, as
// `compat` does, and one of the last commit before migration 040 for the second old side below.
//
// Two old sides, two fixtures, and they are not the same question. The conversations above come
// from the baseline of the compatibility window (`peer-protocol-1`), which is what a linked
// instance may still be. What migration 041 finds in an inbox comes from the commit before the
// migrations of this branch (`KNOW_TEST_PRE040`), because a daemon that old is the only one that
// leaves an item waiting on a request that was answered — the baseline already closes it.
import { ROOT, baseline, check, connect, done, instances, linkBy, refused, restart, section, sleep, stopAll, until } from "../harness/lib.mjs";

const BASELINE = process.env.KNOW_TEST_BASELINE ?? "peer-protocol-1";
const PRE_040 = process.env.KNOW_TEST_PRE040 ?? "771305b";
const { list } = await instances(["alpha", "bravo", "charlie"], {
	sources: { alpha: baseline(BASELINE, process.env.KNOW_TEST_BASELINE_DIR), charlie: baseline(PRE_040, process.env.KNOW_TEST_PRE040_DIR) },
});
const [A, B, C] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "sam" });
const webapp = await connect(A.port, { kind: "agent", project: "webapp" }, { owner: "sam" });
const tidy = await connect(A.port, { kind: "agent", project: "tidy" }, { owner: "sam" });
const dana = await connect(B.port, { kind: "user", name: "dana" });
const work = await connect(B.port, { kind: "agent", project: "work" }, { owner: "dana" });

section("conversations opened on the daemon from before");
// The person is named here, as a recipient of the conversation and not as anybody's owner.
const addressed = await api.req({ op: "channel.direct", with: ["@sam", "webapp"] });
const first = await api.req({ op: "channel.post", channel: addressed.name, body: "sam, please decide; webapp is here for context." });
check("the person named is a party to it", addressed.participants.some(party => party.id === sam.me.id), addressed.participants.map(party => party.handle));
check(
	"naming them and naming only the agent give the one conversation, which is the whole of the trouble",
	(await api.req({ op: "channel.direct", with: ["webapp"] })).name === addressed.name,
	addressed.name,
);
// Only the agents are named here, and the old daemon put their owner in with them.
const alongside = await api.req({ op: "channel.direct", with: ["tidy"] });
const aside = await api.req({ op: "channel.post", channel: alongside.name, body: "which of us renews the certificate?" });
check("the owner was added to the one between the agents", alongside.participants.some(party => party.id === sam.me.id), alongside.participants.map(party => party.handle));
check("and it is a conversation of its own, under its own name", alongside.name !== addressed.name, { addressed: addressed.name, alongside: alongside.name });

await linkBy(sam, dana, { contact: true, agents: "all" });
await linkBy(dana, sam, { contact: true, agents: "all" });
await work.req({ op: "peer.directory", peer: "alpha" });
const across = await work.req({ op: "channel.direct", with: ["api@alpha"] });
await work.req({ op: "channel.post", channel: across.name, body: "what the linked instance said before the upgrade" });
const crossHere = await until(async () => (await sam.req({ op: "channel.list", kind: "direct" })).find(one => one.name === across.name) ?? null);
check("the conversation that reaches the linked instance holds both owners", crossHere.participants.filter(party => party.kind === "user").length === 2, crossHere.participants.map(party => party.handle));

section("the same database, under this tree");
A.source = ROOT;
await restart(A);
await A.link.attach();
const samNow = await connect(A.port, { kind: "user", name: "sam" });
const apiNow = await connect(A.port, { kind: "agent", project: "api" }, { owner: "sam" });
const tidyNow = await connect(A.port, { kind: "agent", project: "tidy" }, { owner: "sam" });
await samNow.req({ op: "watch" });
await samNow.req({ op: "notify.watch" });
const summary = async name => (await samNow.req({ op: "channel.list", kind: "direct" })).find(one => one.name === name);
const events = id => samNow.pushes.filter(push => (push.push === "activity" || push.push === "message") && push.message?.id === id);

const kept = await summary(addressed.name);
check("the conversation the person was named in keeps its name", kept !== undefined, (await samNow.req({ op: "channel.list", kind: "direct" })).map(one => one.name));
check("and keeps them as a party to it", kept?.participants.some(party => party.id === samNow.me.id), kept?.participants.map(party => party.handle));
const history = await refused(samNow.req({ op: "channel.history", channel: addressed.name }));
check("the address it was found by still answers", history === null, history?.message);
check("with what was said in it", (await samNow.req({ op: "channel.history", channel: addressed.name })).some(message => message.id === first.id));
const reopened = await apiNow.req({ op: "channel.direct", with: ["@sam", "webapp"] });
check("naming the same principals finds the same conversation", reopened.name === addressed.name, { was: addressed.name, now: reopened.name });
check("with its history, not an empty one of the same name", (await samNow.req({ op: "channel.history", channel: reopened.name })).some(message => message.id === first.id));

const asBefore = await summary(alongside.name);
check("the one the owner was added to is equally untouched", asBefore?.participants.some(party => party.id === samNow.me.id) === true && asBefore.name === alongside.name, asBefore?.participants.map(party => party.handle));
check("what was said in it before is still unread for them", (asBefore?.unread ?? 0) >= 1, asBefore?.unread);
check("and they are marked as observing it, which is what they can now stop", asBefore?.observing === "on" && asBefore.delivered === true, asBefore?.observing);
const reaching = await apiNow.req({ op: "channel.post", channel: alongside.name, body: "the certificate is renewed" });
await until(async () => (events(reaching.id).length > 0 ? true : null));
check("what is said in it goes on reaching them as it did", events(reaching.id).length === 1, events(reaching.id).length);

section("the person decides, since only they know what it was");
const stopped = await samNow.req({ op: "channel.observe", channel: alongside.name, observing: false });
check("stopping a conversation they are a party to is allowed", stopped.observing === "off" && stopped.delivered === false, stopped);
check("and takes nobody out of it, so the name stands", stopped.name === alongside.name && stopped.participants.some(party => party.id === samNow.me.id), stopped.participants.map(party => party.handle));
const unheard = await tidyNow.req({ op: "channel.post", channel: alongside.name, body: "and the keys are rolled" });
check("the agents go on being sent it", (await apiNow.push(push => push.push === "message" && push.message.id === unheard.id, 2000)) !== null);
await sleep(250);
check("the person is sent nothing of it", events(unheard.id).length === 0, events(unheard.id).map(push => push.push));
check("and nothing of it is unread for them", (await summary(alongside.name))?.unread === 0, await summary(alongside.name));
check("though they read every word of it", (await samNow.req({ op: "channel.history", channel: alongside.name })).some(message => message.id === unheard.id));
check("the conversation they were named in is untouched by that", (await summary(addressed.name))?.name === addressed.name);

const crossNow = await summary(across.name);
check("the conversation across instances keeps its name and its parties", crossNow?.name === across.name && crossNow.participants.length === crossHere.participants.length, crossNow?.participants.map(party => party.handle));
const stoppedAcross = await samNow.req({ op: "channel.observe", channel: across.name, observing: false });
check("and stopping it is no longer refused", stoppedAcross.observing === "off" && stoppedAcross.delivered === false, stoppedAcross);
check("while both instances go on addressing it by the same name", stoppedAcross.name === across.name && stoppedAcross.participants.some(party => party.id === samNow.me.id), stoppedAcross.participants.map(party => party.handle));
const stillCrossing = await work.req({ op: "channel.post", channel: across.name, body: "what the linked instance said after the upgrade" });
const arrived = await until(async () => (await apiNow.req({ op: "channel.history", channel: across.name })).find(message => message.body.includes("after the upgrade")) ?? null);
check("and what the linked instance posts still arrives here", arrived !== null, stillCrossing.id);
await sleep(250);
check("without reaching the person who stopped it", events(arrived.id).length === 0, events(arrived.id).map(push => push.push));

section("an inbox the migrations find, from the commit before them");
// The one thing migration 041 must not do: close an item because its latest message announced a
// request that was answered, while an earlier message in the same item announced one nobody has
// answered. knowd applies that guard in code (`OPEN_WORK`); the migration has to apply it too,
// and a row it closes in error is the hardest kind to find afterwards, because nobody re-reads
// an item that already says `answered`.
const robin = await connect(C.port, { kind: "user", name: "robin" });
const ops = await connect(C.port, { kind: "agent", project: "ops" }, { owner: "robin" });
const secrets = [];
// The daemon of that day seeds no types: the entries the requests are about need one.
await robin.req({
	op: "type.define",
	name: "fact",
	description: "something that is so",
	schema: { type: "object", properties: { statement: { type: "string" } }, required: ["statement"] },
});
for (const title of ["the first deploy key", "the second deploy key"]) {
	secrets.push(await robin.req({ op: "entry.put", type: "fact", topic: "keys", title, data: { statement: title }, scope: ["user/*"] }));
}
const earlier = await ops.req({ op: "access.request", entry: secrets[0].id, reason: "the deploy cannot find where the first key is kept." });
const later = await ops.req({ op: "access.request", entry: secrets[1].id, reason: "nor where the second one is kept." });
const gathered = await until(async () => (await robin.req({ op: "inbox.list" })).find(one => one.last?.request === later.id) ?? null);
check("both requests gather in the one item, which waits", gathered?.messages === 2 && gathered.state === "new", { messages: gathered?.messages, state: gathered?.state });
await robin.req({ op: "access.resolve", id: later.id, grant: true });
await sleep(300);
const beforeUpgrade = (await robin.req({ op: "inbox.list", state: "all" })).find(one => one.id === gathered.id);
check("the older knowd answers the latest request and leaves the item waiting", beforeUpgrade?.state === "new", beforeUpgrade?.state);

C.source = ROOT;
await restart(C);
await C.link.attach();
const robinNow = await connect(C.port, { kind: "user", name: "robin" });
const migrated = (await robinNow.req({ op: "inbox.list", state: "all" })).find(one => one.id === gathered.id);
check("the migration leaves it waiting, because the earlier request is unanswered", migrated?.state === "new", { state: migrated?.state, asks: migrated?.asks });
check("and it goes on asking", migrated?.asks === true, migrated?.asks);
const pending = await robinNow.req({ op: "access.list", state: "pending" });
check("the earlier request is still there to answer", pending.some(one => one.id === earlier.id), pending.map(one => one.id));
await robinNow.req({ op: "access.resolve", id: earlier.id, grant: false });
const settled = await until(async () => {
	const found = (await robinNow.req({ op: "inbox.list", state: "all" })).find(one => one.id === gathered.id);
	return found === undefined || found.state === "new" ? null : found;
});
check("and answering it settles the item, as it should have waited to do", settled?.state === "answered", settled?.state);

await stopAll(list);
done();
