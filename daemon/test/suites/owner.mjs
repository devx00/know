// An instance belongs to one person: who may say `hello` here, over the WebSocket and over MCP,
// what a database from before the rule does, and that people of linked instances are untouched.
// Run with `bun daemon/test/run.mjs owner`.
import { SQL } from "bun";
import { check, connect, done, instances, linkBy, refused, restart, section, sleep, stopAll } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "sam" });
const dana = await connect(B.port, { kind: "user", name: "dana" });

section("the first session settles whose instance it is");
const settled = await sam.req({ op: "instance.get" });
check("the instance belongs to the person who connected", settled.owner?.handle === "user/sam", settled.owner);
check("and it has that one person", settled.people.length === 1 && settled.people[0].handle === "user/sam", settled.people);

section("a second person is refused");
const second = await refused(connect(A.port, { kind: "user", name: "dana" }));
check("a hello as another person is refused", second !== null, second);
check("and the refusal says whose instance it is", second?.message.includes("this instance is sam's") === true, second?.message);
check("and how to rename the person", second?.message.includes("know owner <name>") === true, second?.message);
const asOwner = await connect(A.port, { kind: "user", name: "sam" });
check("the owner's own second session is let in", asOwner.me.handle === "user/sam", asOwner.me);
asOwner.close();

section("an agent that says it works for somebody else is refused");
const strayAgent = await refused(connect(A.port, { kind: "agent", project: "webapp" }, { owner: "dana" }));
check("the agent's hello is refused", strayAgent !== null, strayAgent);
check("and the refusal names both the owner and what it said", strayAgent?.message.includes("works for sam, not for dana") === true, strayAgent?.message);
const named = await sam.req({ op: "principal.list", text: "dana" });
check("and no person of that name was made here", named.every(row => row.home !== null), named.map(row => row.handle));

section("the same door over MCP");
const answer = await fetch(`http://127.0.0.1:${A.port}/mcp`, {
	method: "POST",
	headers: { "Content-Type": "application/json", "x-know-project": "webapp", "x-know-agent": "main", "x-know-user": "dana" },
	body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "principal_list", arguments: {} } }),
});
const answered = await answer.json();
const text = answered.result?.content?.[0]?.text ?? "";
check("an MCP client that works for another person is refused too", answered.result?.isError === true && text.includes("this instance is sam's"), text || answered);

section("a person of a linked instance is listed and reachable");
await linkBy(sam, dana, { contact: true, agents: "all" });
await linkBy(dana, sam, { contact: true, agents: "all" });
await sam.req({ op: "peer.directory", peer: "bravo" });
await sleep(300);
const directory = await sam.req({ op: "principal.list", text: "dana" });
const theirs = directory.find(row => row.home === B.id && row.kind === "user");
check("dana of the linked instance is in the directory", theirs?.handle === "user/dana@bravo", directory.map(row => row.handle));
const conversation = await sam.req({ op: "channel.direct", with: ["@dana:bravo"] });
await sam.req({ op: "channel.post", channel: conversation.name, body: "one person per instance, still two people talking" });
let arrived = null;
for (let tries = 0; tries < 40 && arrived === null; tries++) {
	const items = await dana.req({ op: "inbox.list" });
	arrived = items.find(item => item.channel === conversation.name) ?? null;
	if (arrived === null) await sleep(100);
}
check("and what is written to them arrives there", arrived !== null, arrived);

section("a database from before the rule, with two people");
// What migration 038 finds on such a database: the people are there and the column it adds has
// nobody in it. The column and the migration's record are dropped so that knowd runs 038 again
// over the two people, which is the migration itself rather than a hand-made state.
const db = new SQL(A.database);
const before = await db`select count(*)::int as n from principals where home is null`;
await db`insert into principals (kind, project, name) values ('user', null, 'dana')`;
await db`insert into principals (kind, project, name, owner)
	values ('agent', 'infra', 'main', (select id from principals where handle = 'user/dana'))`;
await db`alter table instance drop column owner`;
await db`delete from schema_migrations where name = '038_instance_owner.sql'`;
sam.close();
api.close();
await restart(A);
await A.link.attach();
const applied = await db`select owner from instance`;
check("the migration leaves the owner unchosen rather than guessing", applied[0].owner === null, applied[0]);
const kept = await db`select count(*)::int as n from principals where home is null`;
check("and deletes nobody", kept[0].n === before[0].n + 2, { before: before[0].n, after: kept[0].n });

// Everything goes on working as it did: both people connect, as they could before the rule.
const samAgain = await connect(A.port, { kind: "user", name: "sam" });
const danaHere = await connect(A.port, { kind: "user", name: "dana" });
check("both people of such a database still connect", samAgain.me.handle === "user/sam" && danaHere.me.handle === "user/dana", [samAgain.me.handle, danaHere.me.handle]);
const unchosen = await samAgain.req({ op: "instance.get" });
check("the instance says nobody is chosen", unchosen.owner === null, unchosen.owner);
check("and lists the people to choose between", unchosen.people.map(person => person.handle).sort().join(",") === "user/dana,user/sam", unchosen.people);

section("choosing the owner");
const chosen = await samAgain.req({ op: "owner.set", name: "sam" });
check("the instance belongs to the person chosen", chosen.owner.handle === "user/sam", chosen.owner);
check("and the other person is listed with their agents", chosen.others.length === 1 && chosen.others[0].person.handle === "user/dana", chosen.others);
check("the agents that work for them are named", chosen.others[0].agents.map(agent => agent.handle).join(",") === "infra", chosen.others[0].agents);
const now = await samAgain.req({ op: "instance.get" });
check("instance.get says so too", now.owner?.handle === "user/sam", now.owner);
const after = await refused(connect(A.port, { kind: "user", name: "dana" }));
check("and the other person is refused from then on", after !== null && after.message.includes("this instance is sam's"), after?.message);
const stillThere = await samAgain.req({ op: "principal.list", text: "dana" });
check("while their principal and their agent are still here", stillThere.some(row => row.handle === "user/dana" && row.home === null), stillThere.map(row => row.handle));

section("renaming the owner");
const renamed = await samAgain.req({ op: "owner.set", name: "sammy" });
check("the owner keeps their id under the new name", renamed.renamed === true && renamed.owner.handle === "user/sammy" && renamed.owner.id === samAgain.me.id, renamed.owner);
const underOld = await refused(connect(A.port, { kind: "user", name: "sam" }));
check("the old name is refused", underOld !== null && underOld.message.includes("this instance is sammy's"), underOld?.message);
const underNew = await connect(A.port, { kind: "user", name: "sammy" });
check("and the new one is the same principal", underNew.me.id === samAgain.me.id, underNew.me);
underNew.close();

await db.close();
await stopAll(list);
done();
