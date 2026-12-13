// knowd's own agent (`know/knowd`) and the messages it writes: the handle is reserved, the
// `system` flag on a message is knowd's alone, and a notice channel is nobody's conversation.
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
await api.req({ op: "task.complete", id: task.id, result: "both keys are rolled" });
const completed = await sam.push(p => p.push === "notify" && p.notification.kind === "message" && p.notification.body.includes("completed"));
check("and so is its completion", completed !== null, sam.pushes);
const inbox = await sam.req({ op: "inbox.list" });
const item = inbox.find(entry => entry.from?.handle === "know/knowd");
check("both wait in their inbox, as the one conversation", item?.state === "new" && item.messages === 2, inbox);
check("whose last message is the completion", item?.last?.body.includes("completed") === true, item?.last);
check("and is marked as the instance's own", item?.last?.system === true, item?.last);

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
await db.close();

await stopAll(list);
done();
