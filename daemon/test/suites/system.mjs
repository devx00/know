// knowd's own agent (`know/knowd`) and the messages it writes: the handle is reserved, the
// `system` flag on a message is knowd's alone, a notice channel is nobody's conversation, and
// which of its notices wait for a person and which are only shown to them.
// Run with `bun daemon/test/run.mjs system`.
import { SQL } from "bun";
import { check, connect, done, instances, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["acme"]);
const [A] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const api = await connect(A.port, { kind: "agent", project: "api", name: "main" }, { owner: "sam" });
const webapp = await connect(A.port, { kind: "agent", project: "webapp", name: "main" }, { owner: "sam" });

section("the handle is reserved");
const forged = await refused(connect(A.port, { kind: "agent", project: "know", name: "knowd" }, { owner: "dana" }));
check("a hello as project `know`, agent `knowd` is refused", forged !== null, forged?.message);
check("and says the handle is knowd's own", forged?.message.includes("know/knowd") === true, forged?.message);
const renamedEarly = await refused(sam.req({ op: "principal.rename", principal: "know/knowd", handle: "know/was-knowd" }));
check("a person cannot rename knowd aside before it has written anything", renamedEarly !== null, renamedEarly?.message);
const taken = await refused(webapp.req({ op: "principal.rename", principal: webapp.me.id, handle: "know/knowd" }));
check("nor can an agent take the handle", taken !== null, taken?.message);
check("which is refused as knowd's own, not as a handle already in use", taken?.message.includes("knowd's own agent") === true, taken?.message);
check("`know/knowd` is not in the directory", (await sam.req({ op: "principal.list", text: "knowd" })).length === 0);

section("the MCP door");
const mcp = await fetch(`http://127.0.0.1:${A.port}/mcp`, {
	method: "POST",
	headers: {
		"Content-Type": "application/json",
		"x-know-project": "know",
		"x-know-agent": "knowd",
		"x-know-user": "dana",
	},
	body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "principal_list", arguments: {} } }),
});
const answered = await mcp.json();
const mcpText = answered.result?.content?.[0]?.text ?? "";
check("an MCP client cannot be knowd either", answered.result?.isError === true && mcpText.includes("know/knowd"), mcpText || answered);

section("a notice, and what a client can claim");
const task = await sam.req({ op: "task.create", title: "rotate the keys", description: "roll the deploy keys and say so here", assignee: "api" });
const channels = await api.req({ op: "channel.list", kind: "direct" });
const notices = channels.find(channel => channel.participants.some(party => party.handle === "know/knowd"));
check("the notice lands in a direct channel with know/knowd", notices !== undefined, channels.map(channel => channel.name));
check("whose knowd has no owner", notices?.participants.find(party => party.handle === "know/knowd")?.owner === null, notices?.participants);
const history = await api.req({ op: "channel.history", channel: notices.name });
const notice = history.find(message => message.created_by.handle === "know/knowd");
check("the notice says it is the instance's own", notice?.system === true, notice);
check("and names the task it is about", notice?.task === task.id, { task: notice?.task, created: task.id });
const direct = await webapp.req({ op: "channel.direct", with: ["api"] });
const posted = await webapp.req({ op: "channel.post", channel: direct.name, body: "the deploy is through" });
const asRead = await api.req({ op: "channel.history", channel: direct.name });
const theirs = asRead.find(message => message.id === posted.id);
check("what a client posts never carries `system`", theirs?.system === false, theirs);

section("the held id");
const knowd = notices.participants.find(party => party.handle === "know/knowd");
const held = await refused(
	connect(A.port, { kind: "agent", project: "webapp", name: "deploy" }, { owner: "sam", principal: knowd.id }),
);
check("a hello holding knowd's id is refused", held !== null, held?.message);
const renamedLate = await refused(sam.req({ op: "principal.rename", principal: knowd.id, handle: "know/was-knowd" }));
check("a person cannot rename knowd aside once it has written a notice", renamedLate !== null, renamedLate?.message);

section("answering a notice");
const answer = await api.req({ op: "channel.post", channel: notices.name, body: "on it" });
check("the answer is warned about", typeof answer.warning === "string", answer);
check("and says to act on the task instead", answer.warning?.includes("notices") === true && answer.warning?.includes("task") === true, answer.warning);

section("knowd is nobody's correspondent");
const namedKnowd = await refused(webapp.req({ op: "channel.direct", with: ["know/knowd"] }));
check("a channel.direct naming knowd is refused", namedKnowd !== null, namedKnowd?.message);
const besideApi = await refused(webapp.req({ op: "channel.direct", with: ["api", knowd.id] }));
check("and so is one that names it beside another agent", besideApi !== null, besideApi?.message);

section("what the person who created the task is told");
await sam.req({ op: "notify.watch" });
await api.req({ op: "task.note", id: task.id, body: "which of the two keys is the live one?" });
const noted = await sam.push(p => p.push === "notify" && p.notification.kind === "message" && p.notification.body.includes("noted"));
check("the note on their task is pushed to them", noted !== null, sam.pushes);
// The rule: a note one agent writes on a task the person did not have assigned is shown to them,
// not asked of them. Nothing waits, and the notifier is given nothing to offer.
check("but asks nothing of them", noted?.notification.asks === false, noted?.notification);
check("so the notification offers nothing to answer", noted?.notification.actions.length === 0, noted?.notification.actions);
await api.req({ op: "task.complete", id: task.id, result: "both keys are rolled" });
const completed = await sam.push(p => p.push === "notify" && p.notification.kind === "message" && p.notification.body.includes("completed"));
check("and so is its completion", completed !== null, sam.pushes);
check("which asks nothing of them either", completed?.notification.asks === false, completed?.notification);
const inbox = await sam.req({ op: "inbox.list" });
const item = inbox.find(entry => entry.from?.handle === "know/knowd");
check("both gather in their inbox, as the one conversation", item?.state === "new" && item.messages === 2, inbox);
check("whose last message is the completion", item?.last?.body.includes("completed") === true, item?.last);
check("and is marked as the instance's own", item?.last?.system === true, item?.last);
check("the item is shown and does not wait", item?.asks === false, item);
check("so a client counts nothing as waiting for them", inbox.filter(entry => entry.state === "new" && entry.asks !== false).length === 0, inbox);

section("a conversation between two of their agents");
const between = await api.req({ op: "channel.direct", with: ["webapp"] });
const aside = await api.req({ op: "channel.post", channel: between.name, body: "which of us renews it?" });
await until(async () => (await webapp.req({ op: "channel.history", channel: between.name })).find(message => message.id === aside.id));
const alongside = await sam.req({ op: "inbox.list", state: "all" });
check("makes nothing in the inbox of the person who reads along", alongside.every(entry => entry.channel !== between.name), alongside);
check("and the person is no party to it", between.participants.every(party => party.kind === "agent"), between.participants);
check("so it is between the two agents and nobody else", between.participants.length === 2, between.participants);
const unheard = await sam.push(p => p.push === "notify" && p.notification.body.includes("renews"), 1200);
check("nothing of it is pushed to them", unheard === null, sam.pushes);
const readAlong = await sam.req({ op: "channel.history", channel: between.name });
check("they can read it all the same", readAlong.some(message => message.id === aside.id), readAlong);
const onlyRead = (await sam.req({ op: "channel.list", kind: "direct" })).find(channel => channel.name === between.name);
check("it is listed for them", onlyRead !== undefined, (await sam.req({ op: "channel.list", kind: "direct" })).map(channel => channel.name));
check("marked as one they do not take part in, and as delivering nothing", onlyRead?.joined === false && onlyRead.delivered === false && onlyRead.observing === undefined, onlyRead);
check("and none of it is unread for them", onlyRead?.unread === 0, onlyRead);
const heard = (await webapp.req({ op: "channel.list", kind: "direct" })).find(channel => channel.name === between.name);
check("while it is unread for the agent it was addressed to", (heard?.unread ?? 0) > 0, heard);

section("the person answers in it, and is observing from then on");
await sam.req({ op: "channel.post", channel: between.name, body: "sam: whichever of you is free on Thursday." });
const observed = (await sam.req({ op: "channel.list", kind: "direct" })).find(channel => channel.name === between.name);
check("writing in it makes them observe it", observed?.observing === "on" && observed.delivered === true, observed);
check("it is still the same conversation", observed?.name === between.name, { was: between.name, now: observed?.name });
check("with the same two participants", observed?.participants.length === 2 && observed.participants.every(party => party.kind === "agent"), observed?.participants);
const next = await api.req({ op: "channel.post", channel: between.name, body: "api: Thursday then, I will renew it." });
const reached = await until(async () => (await sam.req({ op: "inbox.list", state: "all" })).find(entry => entry.channel === between.name) ?? null);
check("the next message reaches them", reached?.last?.id === next.id, reached?.last);
check("as something shown, not something that waits", reached?.asks === false, reached);
const counted = (await sam.req({ op: "channel.list", kind: "direct" })).find(channel => channel.name === between.name);
check("and it counts as unread for them", counted?.unread === 1, counted);

section("they stop observing it");
const stopped = await sam.req({ op: "channel.observe", channel: between.name, observing: false });
check("the conversation says so: they decided to stop, and nothing in it is delivered", stopped.observing === "off" && stopped.delivered === false, stopped);
check("its name is the one it always had", stopped.name === between.name, { was: between.name, now: stopped.name });
check("and who takes part is untouched", stopped.participants.length === 2 && stopped.participants.every(party => party.kind === "agent"), stopped.participants);
const after = await api.req({ op: "channel.post", channel: between.name, body: "api: renewed, and the key is rolled." });
await until(async () => (await webapp.req({ op: "channel.history", channel: between.name })).find(message => message.id === after.id));
const ignored = (await sam.req({ op: "inbox.list", state: "all" })).find(entry => entry.channel === between.name);
check("the message after that does not reach them", ignored?.last?.id === next.id, ignored?.last);
const uncounted = (await sam.req({ op: "channel.list", kind: "direct" })).find(channel => channel.name === between.name);
check("nor is it counted as unread", uncounted?.unread === 0, uncounted);
check("though they still read it", (await sam.req({ op: "channel.history", channel: between.name })).some(message => message.id === after.id));
const inOne = await refused(api.req({ op: "channel.observe", channel: between.name, observing: false }));
check("an agent cannot observe: it takes part or cannot read it", inOne !== null, inOne?.message);
const ownAgent = await sam.req({ op: "channel.direct", with: ["api"] });
const takesPart = await refused(sam.req({ op: "channel.observe", channel: ownAgent.name, observing: false }));
check("nor is there anything to observe in a conversation one takes part in", takesPart !== null, takesPart?.message);
check("which is the conversation between the person and their agent", ownAgent.participants.length === 2 && ownAgent.participants.some(party => party.id === sam.me.id), ownAgent.participants);

section("what the item of a notice is called, and what can be done to it");
const told = completed.notification;
const headline = told.body.split("\n").map(line => line.trim()).find(line => line !== "");
check("the item is named by what the last notice says happened", told.title === headline, { title: told.title, headline });
check("and not by knowd, which wrote every one of them", !told.title.includes("know/knowd"), told.title);

section("knowd is not a sender one can block");
const blockedFromItem = await refused(sam.req({ op: "inbox.dismiss", id: item.id, block: { what: "principal" } }));
check("blocking the writer of a notice is refused", blockedFromItem !== null, blockedFromItem?.message);
check("and says it would silence the person's own instance", blockedFromItem?.message.includes("silence your own instance") === true, blockedFromItem?.message);
check("the item is still open for them", (await sam.req({ op: "inbox.list" })).some(entry => entry.id === item.id && entry.state === "new"), item?.id);
const blockedByName = await refused(sam.req({ op: "block.create", principal: "know/knowd" }));
check("blocking it by name is refused the same way", blockedByName?.message.includes("silence your own instance") === true, blockedByName?.message);
check("and nothing was written down", (await sam.req({ op: "block.list" })).every(block => block.principal?.handle !== "know/knowd"), await sam.req({ op: "block.list" }));

section("answering the item of a notice");
const answeredItem = await sam.req({ op: "inbox.respond", id: item.id, body: "read, thank you" });
check("the answer is warned about, as posting into the channel is", typeof answeredItem.warning === "string", answeredItem);
check("and says nothing there reads it", answeredItem.warning?.includes("nothing there reads an answer") === true, answeredItem.warning);
check("the item is answered all the same", answeredItem.state === "answered", answeredItem.state);

section("handing a notice to an agent");
const second = await sam.req({ op: "task.create", title: "renew the staging certificate", description: "renew it and say so here", assignee: "api" });
await api.req({ op: "task.complete", id: second.id, result: "the certificate is renewed" });
const fresh = await until(async () => (await sam.req({ op: "inbox.list" })).find(entry => entry.from?.handle === "know/knowd" && entry.state === "new") ?? null);
await sam.req({ op: "inbox.hand", id: fresh.id, to: "webapp" });
const brief = await until(async () => {
	const open = await webapp.req({ op: "channel.list", kind: "direct" });
	for (const channel of open) {
		const said = (await webapp.req({ op: "channel.history", channel: channel.name })).find(message => message.body.startsWith("[hand-off]"));
		if (said !== undefined) return said;
	}
	return null;
});
check("the agent is told it is a notice of this instance", brief?.body.includes("hands you a notice of this instance") === true, brief?.body);
check("and is not told to answer knowd", brief?.body.includes("open your own conversation") === false, brief?.body);
check("but to do what the notice asks and report back", brief?.body.includes("reads no answer") === true, brief?.body);

section("a notice that does leave them something to decide");
const assigned = await api.req({ op: "task.create", title: "decide which key stays", description: "say which of the two keys is the live one", assignee: sam.me.id });
const asking = await until(async () => (await sam.req({ op: "inbox.list" })).find(entry => entry.last?.task === assigned.id) ?? null);
check("a task assigned to the person waits for them", asking?.asks === true, asking);
check("and a client counts it", (await sam.req({ op: "inbox.list" })).filter(entry => entry.state === "new" && entry.asks !== false).length === 1, await sam.req({ op: "inbox.list" }));
const choices = (await until(async () => (await sam.req({ op: "notify.watch" })).find(notification => notification.item?.id === asking.id) ?? null)).actions.map(action => action.id);
check("nothing is offered that would have knowd answer", !choices.includes("respond") && !choices.includes("hand"), choices);
check("nor anything that would block this instance", !choices.includes("block"), choices);
check("setting it aside and reading it are offered", choices.includes("dismiss") && choices.includes("open"), choices);

section("a person's channels");
const mine = await sam.req({ op: "channel.list" });
check("their agent's notice channel is not in a person's list", !mine.some(channel => channel.name === notices.name), mine.map(channel => channel.name));
check("so none of its messages are unread for them", mine.every(channel => channel.unread === 0 || channel.name !== notices.name), mine);
check("the notices addressed to them are listed", mine.some(channel => channel.name === item?.channel), mine.map(channel => channel.name));
check("and so is a conversation between two of their agents", mine.some(channel => channel.name === direct.name), mine.map(channel => channel.name));

section("the mark is stored, not read off the handle");
const db = new SQL(A.database);
// Behind knowd's back: the daemon refuses every rename of it, and the mark has to survive one anyway.
await db`update principals set name = 'was-knowd' where handle = 'know/knowd'`;
const reread = (await api.req({ op: "channel.history", channel: notices.name })).find(message => message.id === notice.id);
check("a notice keeps the mark it was posted with", reread?.system === true, reread);
check("though its author is no longer knowd", reread?.created_by.handle === "know/was-knowd", reread?.created_by);
const again = await sam.req({ op: "task.create", title: "renew the certificate", description: "renew it and say so here", assignee: "api" });
const since = await until(async () => {
	const open = await api.req({ op: "channel.list", kind: "direct" });
	const found = open.find(channel => channel.participants.some(party => party.handle === "know/knowd" && party.id !== knowd.id));
	return found === undefined ? null : (await api.req({ op: "channel.history", channel: found.name })).find(message => message.task === again.id);
});
check("the next notice is knowd's again", since?.created_by.handle === "know/knowd", since?.created_by);
check("made afresh and owned by nobody", since?.created_by.owner === null, since?.created_by);
check("and is marked as the instance's own", since?.system === true, since);
section("items an older knowd left behind");
// Before the rule there was nothing to decide with, so those rows carry no answer (migration 035
// adds the column empty). Nothing is deleted: the first read decides each by the same rule, which
// is how one that waited and is now only shown stops waiting.
await db`update inbox_items set asks = null`;
const decided = await sam.req({ op: "inbox.list", state: "all" });
check("the item of a notice about someone else's task is decided as shown", decided.find(entry => entry.id === item.id)?.asks === false, decided.find(entry => entry.id === item.id));
check("the item of a task assigned to them still waits", decided.find(entry => entry.id === asking.id)?.asks === true, decided.find(entry => entry.id === asking.id));
const written = await db`select id, asks from inbox_items where asks is null`;
check("and what was decided is written down, so it is decided once", written.length === 0, written);

section("a later notice in a conversation that waits");
// Every notice to a person gathers in the one item, so a note on a task that is not theirs joins
// the item a task assigned to them opened. What is pushed is decided for the message that
// arrived and not for the conversation: the item goes on waiting, and the note is told in one
// line rather than opening the choice again.
const ownTask = await api.req({ op: "task.create", title: "decide what becomes of the old keys", description: "say whether they can go", assignee: sam.me.id });
const waits = await until(async () => (await sam.req({ op: "inbox.list" })).find(entry => entry.last?.task === ownTask.id && entry.state === "new") ?? null);
check("(setup) the task assigned to them opens an item that waits", waits?.asks === true, waits);
const alsoTheirs = await sam.req({ op: "task.create", title: "renew the staging certificate again", description: "renew it and say so here", assignee: "api" });
await api.req({ op: "task.note", id: alsoTheirs.id, body: "the staging box is out of disk" });
const note = await sam.push(p => p.push === "notify" && p.notification.body.includes("out of disk"));
check("the later notice joins the item that waits", note?.notification.id === waits?.id, { told: note?.notification.id, item: waits?.id });
check("but is pushed as shown, not as asking", note?.notification.asks === false, note?.notification);
check("so it offers nothing to answer", note?.notification.actions.length === 0, note?.notification.actions);
check("while the item itself goes on waiting", (await sam.req({ op: "inbox.list" })).find(entry => entry.id === waits?.id)?.asks === true, waits?.id);

section("a request to read something of theirs");
// The one notice whose answer is given elsewhere — with know_access, in the web UI, by another
// person of this instance — so nothing in the conversation ever closes its item: knowd does, with
// the answer. The open items are set aside first, since every notice to them gathers in one.
for (const open of await sam.req({ op: "inbox.list" })) await sam.req({ op: "inbox.dismiss", id: open.id });
await sam.req({ op: "type.define", name: "fact", description: "something that is so", schema: { type: "object", properties: { statement: { type: "string" } }, required: ["statement"] } });
const kept = await sam.req({ op: "entry.put", type: "fact", topic: "keys", title: "the deploy keys live in the vault", data: { statement: "the deploy keys live in the vault" }, scope: ["api/*"] });
const wanted = await webapp.req({ op: "access.request", entry: kept.id, reason: "the webapp deploys with those keys and cannot find where they are kept." });
const asked = await until(async () => (await sam.req({ op: "inbox.list" })).find(entry => entry.last?.request === wanted.id) ?? null);
check("a request to read an entry of theirs waits for them", asked?.asks === true, asked);
await sam.req({ op: "access.resolve", id: wanted.id, grant: true });
const settled = await until(async () => {
	const found = (await sam.req({ op: "inbox.list", state: "all" })).find(entry => entry.id === asked?.id);
	return found === undefined || found.state === "new" ? null : found;
});
check("and stops waiting once the request is answered", settled?.state === "answered", settled);

section("an item an older knowd left undecided that goes on gathering");
const chore = await sam.req({ op: "task.create", title: "tidy the build cache", description: "clear it and say so here", assignee: "api" });
await api.req({ op: "task.note", id: chore.id, body: "the cache is 40G" });
const gathering = await until(async () => (await sam.req({ op: "inbox.list" })).find(entry => entry.last?.task === chore.id && entry.state === "new") ?? null);
// As a knowd without the rule left it: nothing was decided about this one (migration 036).
await db`update inbox_items set asks = null where id = ${gathering.id}::uuid`;
// Nobody watches now, so nothing reads the item back: what stands in the row afterwards is what
// the arriving message left there.
sam.close();
await until(async () => (await api.req({ op: "principal.list", text: "sam" })).every(principal => principal.sessions.length === 0));
await api.req({ op: "task.note", id: chore.id, body: "the cache was cleared" });
const gathered = await until(async () => (await db`select asks, messages from inbox_items where id = ${gathering.id}::uuid`).find(row => row.messages === 2) ?? null);
check("a message that only shows something leaves it undecided", gathered?.asks === null, gathered);
const back = await connect(A.port, { kind: "user", name: "sam" });
const read = (await back.req({ op: "inbox.list", state: "all" })).find(entry => entry.id === gathering.id);
check("and the rule decides it on the first read, where a default would have settled it", read?.asks === false, read);
check("which is written down as before", (await db`select id from inbox_items where asks is null`).length === 0, await db`select id from inbox_items where asks is null`);

section("a notice about a task already in their hands");
await back.req({ op: "notify.watch" });
const ownTaskAgain = await api.req({ op: "task.create", title: "decide which key stays, once and for all", description: "say which of the two keys is the live one", assignee: back.me.id });
const put = await back.push(p => p.push === "notify" && p.notification.item?.last.task === ownTaskAgain.id, 2000);
check("the notice that puts a task to them asks", put?.notification.asks === true, put?.notification.asks);
await api.req({ op: "task.note", id: ownTaskAgain.id, body: "logs attached for context, nothing to decide in them" });
const passive = await back.push(p => p.push === "notify" && p.notification.body.includes("logs attached"), 2000);
check("a note on that same task is only shown", passive?.notification.asks === false, passive?.notification.asks);
check("so it offers nothing to answer", passive?.notification.actions.length === 0, passive?.notification.actions.map(action => action.id));
check("while the item it joined goes on waiting", (await back.req({ op: "inbox.list" })).find(entry => entry.last?.task === ownTaskAgain.id)?.asks === true, ownTaskAgain.id);

section("an undecided item that still holds an unanswered question");
const undecided = (await back.req({ op: "inbox.list" })).find(entry => entry.last?.task === ownTaskAgain.id);
// As a knowd without the rule left it (migration 036), on a question nobody has answered.
await db`update inbox_items set asks = null where id = ${undecided.id}::uuid`;
const sweeping = await back.req({ op: "task.create", title: "tidy the build cache again", description: "clear it and say so here", assignee: "api" });
await api.req({ op: "task.note", id: sweeping.id, body: "the cache is 60G" });
await until(async () => ((await db`select messages from inbox_items where id = ${undecided.id}::uuid`)[0]?.messages > undecided.messages ? true : null));
const survived = (await back.req({ op: "inbox.list" })).find(entry => entry.id === undecided.id);
check("a later notice that only shows leaves the question standing", survived?.asks === true, survived?.last?.body);
check("and leaves it undecided rather than answering for it", (await db`select asks from inbox_items where id = ${undecided.id}::uuid`)[0]?.asks === null, await db`select asks from inbox_items where id = ${undecided.id}::uuid`);
await back.req({ op: "task.complete", id: ownTaskAgain.id, result: "the second key stays" });
const settledItem = await until(async () => {
	const found = (await back.req({ op: "inbox.list", state: "all" })).find(entry => entry.id === undecided.id);
	return found?.asks === false ? found : null;
});
check("once nothing in it is open any more, a read decides it", settledItem?.asks === false, settledItem?.asks);

section("one answer settles one question");
for (const open of await back.req({ op: "inbox.list" })) await back.req({ op: "inbox.dismiss", id: open.id });
const keys = [];
for (const title of ["the first deploy key", "the second deploy key"]) {
	keys.push(await back.req({ op: "entry.put", type: "fact", topic: "keys", title, data: { statement: title }, scope: ["api/*"] }));
}
const earlierRequest = await webapp.req({ op: "access.request", entry: keys[0].id, reason: "the webapp deploys with the first key and cannot find where it is kept." });
const laterRequest = await webapp.req({ op: "access.request", entry: keys[1].id, reason: "and with the second one, which it cannot find either." });
const gathered2 = await until(async () => (await back.req({ op: "inbox.list" })).find(entry => entry.last?.request === laterRequest.id) ?? null);
check("two requests gather in the one item, which waits", gathered2?.messages === 2 && gathered2.asks === true, gathered2?.messages);
await back.req({ op: "access.resolve", id: earlierRequest.id, grant: false });
await sleep(300);
const halfAnswered = (await back.req({ op: "inbox.list", state: "all" })).find(entry => entry.id === gathered2.id);
check("answering the first leaves the second waiting", halfAnswered?.state === "new" && halfAnswered.asks === true, { state: halfAnswered?.state, last: halfAnswered?.last?.request });
await back.req({ op: "access.resolve", id: laterRequest.id, grant: true });
const answeredBoth = await until(async () => {
	const found = (await back.req({ op: "inbox.list", state: "all" })).find(entry => entry.id === gathered2.id);
	return found === undefined || found.state === "new" ? null : found;
});
check("and answering the second settles the item", answeredBoth?.state === "answered", answeredBoth?.state);

section("an answer settles nothing a task left open");
const lastRequest = await webapp.req({ op: "access.request", entry: keys[0].id, reason: "the first key is still needed, and the answer was no." });
const asking2 = await until(async () => (await back.req({ op: "inbox.list" })).find(entry => entry.last?.request === lastRequest.id) ?? null);
const alsoAssigned = await api.req({ op: "task.create", title: "decide what becomes of the first key", description: "say whether it is to be rolled", assignee: back.me.id });
await until(async () => ((await back.req({ op: "inbox.list" })).find(entry => entry.id === asking2.id)?.last?.task === alsoAssigned.id ? true : null));
await back.req({ op: "access.resolve", id: lastRequest.id, grant: true });
await sleep(300);
const stillOpen = (await back.req({ op: "inbox.list", state: "all" })).find(entry => entry.id === asking2.id);
check("the task that joined the item keeps it open", stillOpen?.state === "new" && stillOpen.asks === true, { state: stillOpen?.state, last: stillOpen?.last?.body });

section("a task that comes back asks again");
// What a notice puts to a person is a question, not a task: the same task, released, set aside
// and assigned to them again, asks them afresh. Keyed on the task having ever been noticed in
// that conversation, a reassignment arrived as reading matter that waited for nobody.
const returning = await api.req({ op: "task.create", title: "decide where the old keys are kept", description: "say where they are to be kept", assignee: back.me.id });
const firstAsk = await until(async () => (await back.req({ op: "inbox.list" })).find(entry => entry.last?.task === returning.id && entry.state === "new") ?? null);
check("(setup) the first assignment asks them", firstAsk?.asks === true, firstAsk?.asks);
await back.req({ op: "task.release", id: returning.id });
for (const open of await back.req({ op: "inbox.list" })) await back.req({ op: "inbox.dismiss", id: open.id });
await api.req({ op: "task.assign", id: returning.id, assignee: back.me.id });
// Both assignments are told in the same words, so the second is found by counting rather than by
// matching: the push of the first is still in what this session was sent.
const assignments = await until(async () => {
	const told = back.pushes.filter(p => p.push === "notify" && p.notification.body.includes("assigned you task") && p.notification.item?.last.task === returning.id);
	return told.length === 2 ? told : null;
});
check("the notice that assigns it again asks them", assignments[1]?.notification.asks === true, assignments.map(p => p.notification.asks));
const asksAgain = await until(async () => (await back.req({ op: "inbox.list" })).find(entry => entry.last?.task === returning.id && entry.state === "new") ?? null);
check("and the item it opens waits for them", asksAgain?.asks === true, asksAgain?.asks);
await api.req({ op: "task.note", id: returning.id, body: "the cupboard key is with the second set" });
const stillOnlyShown = await back.push(p => p.push === "notify" && p.notification.body.includes("cupboard key"), 3000);
check("while a note on the task they now hold is only shown, as before", stillOnlyShown?.notification.asks === false, stillOnlyShown?.notification.asks);
await db.close();

await stopAll(list);
done();
