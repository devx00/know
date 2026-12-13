// knowd's own agent (`know/knowd`) and the messages it writes: the handle is reserved, the
// `system` flag on a message is knowd's alone, a notice channel is nobody's conversation, and
// which of its notices wait for a person and which are only shown to them.
// Run with `bun daemon/test/run.mjs system`.
import { SQL } from "bun";
import { check, connect, done, instances, refused, section, stopAll, until } from "../harness/lib.mjs";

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

await db.close();

await stopAll(list);
done();
