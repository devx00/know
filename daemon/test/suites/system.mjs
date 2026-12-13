// knowd's own agent (`know/knowd`) and the messages it writes: the handle is reserved, the
// `system` flag on a message is knowd's alone, and a notice channel is nobody's conversation.
// Run with `bun daemon/test/run.mjs system`.
import { check, connect, done, instances, refused, section, stopAll } from "../harness/lib.mjs";

const { list } = await instances(["acme"]);
const [A] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const api = await connect(A.port, { kind: "agent", project: "api", name: "main" }, { owner: "sam" });
const webapp = await connect(A.port, { kind: "agent", project: "webapp", name: "main" }, { owner: "sam" });

section("the handle is reserved");
const forged = await refused(connect(A.port, { kind: "agent", project: "know", name: "knowd" }, { owner: "dana" }));
check("a hello as project `know`, agent `knowd` is refused", forged !== null, forged?.message);
check("and says the handle is knowd's own", forged?.message.includes("know/knowd") === true, forged?.message);
const renamedEarly = await refused(webapp.req({ op: "principal.rename", principal: webapp.me.id, handle: "know/knowd" }));
check("a rename to it is refused before any notice exists", renamedEarly !== null, renamedEarly?.message);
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
const renamedLate = await refused(api.req({ op: "principal.rename", principal: api.me.id, handle: "know/knowd" }));
check("a rename to it is refused once the principal exists", renamedLate !== null, renamedLate?.message);

section("answering a notice");
const answer = await api.req({ op: "channel.post", channel: notices.name, body: "on it" });
check("the answer is warned about", typeof answer.warning === "string", answer);
check("and says to act on the task instead", answer.warning?.includes("notices") === true && answer.warning?.includes("task") === true, answer.warning);

section("a person's channels");
const mine = await sam.req({ op: "channel.list" });
check("the notice channel is not in a person's list", !mine.some(channel => channel.name === notices.name), mine.map(channel => channel.name));
check("so none of its messages are unread for them", mine.every(channel => channel.unread === 0 || channel.name !== notices.name), mine);
const inbox = await sam.req({ op: "inbox.list" });
check("and no inbox item comes from know/knowd", !inbox.some(item => item.from?.handle === "know/knowd"), inbox);

await stopAll(list);
done();
