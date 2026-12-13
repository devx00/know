// An instance belongs to one person: who may say `hello` here, over the WebSocket and over MCP,
// what `GET /owner` tells a page that has to know whom to connect as before it can, what a
// database from before the rule does, and that people of linked instances are untouched.
// Run with `bun daemon/test/run.mjs owner`.
import { connect as tcp } from "node:net";
import { SQL } from "bun";
import { check, connect, done, instances, linkBy, refused, restart, section, sleep, stopAll } from "../harness/lib.mjs";

/**
 * One request over a socket of our own, which is the only way to send the `Host` a browser sends
 * after a name of its own was re-pointed at the loopback: fetch writes the one it dialled. The
 * headers given are all that is sent, so a request says exactly what such a page's does and no
 * more. Answers the status and everything that came back.
 */
function raw(port, method, path, headers, body = "") {
	return new Promise((resolve, reject) => {
		const socket = tcp(port, "127.0.0.1", () => {
			const sent = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
			if (body !== "") sent.push(`content-length: ${Buffer.byteLength(body)}`);
			if (!("connection" in headers)) sent.push("connection: close");
			socket.write([`${method} ${path} HTTP/1.1`, ...sent, "", body].join("\r\n"));
		});
		let text = "";
		socket.setTimeout(5000, () => {
			socket.destroy();
			reject(new Error(`knowd did not answer ${path} over a raw socket`));
		});
		socket.on("data", chunk => {
			text += chunk;
			// A request to upgrade is not closed by knowd, taken or refused: the head of its answer is
			// all there is to wait for.
			if ("connection" in headers && text.includes("\r\n\r\n")) socket.destroy();
		});
		socket.on("error", reject);
		socket.on("close", () => resolve({ status: Number(text.split(" ")[1] ?? 0), text }));
	});
}

/** Waits until `count` requests of knowd stand at a lock in the database `tx` is in: each has then read what it will act on. */
async function standing(tx, count) {
	for (let tries = 0; tries < 100; tries++) {
		const rows = await tx`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
		if (rows[0].n >= count) return;
		await sleep(50);
	}
	throw new Error(`${count} requests never came to wait for the instance row`);
}

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const sam = await connect(A.port, { kind: "user", name: "sam" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "sam" });
const dana = await connect(B.port, { kind: "user", name: "dana" });

section("the first session settles whose instance it is");
const settled = await sam.req({ op: "instance.get" });
check("the instance belongs to the person who connected", settled.owner?.handle === "user/sam", settled.owner);
check("and it has that one person", settled.people.length === 1 && settled.people[0].handle === "user/sam", settled.people);

section("`GET /owner`, which is how a page learns whom to connect as");
const card = await (await fetch(`http://127.0.0.1:${A.port}/owner`)).json();
check("names the owner to whoever asks under one of this instance's names", card.owner === "sam" && card.people.join(",") === "sam", card);
// What a browser sends with a page's own `GET` under a plain-http name that is not the loopback's:
// no `Origin`, because the request is same-origin, and no `Sec-Fetch-Site`, which goes to https and
// to the loopback's names only. `http://know` is such a name, and so is one that was re-pointed at
// 127.0.0.1: the name in `Host` is all that tells the two apart.
const fromKnow = await raw(A.port, "GET", "/owner", { host: "know" });
check("and to a page of `http://know`, which is where Know is opened", fromKnow.status === 200 && fromKnow.text.includes('"owner":"sam"'), fromKnow.status);
// Without this, any page on the web reads the owner's name off the loopback: a fetch from another
// origin carries the origin, and one whose own name was re-pointed at 127.0.0.1 carries nothing
// but that name.
const fromPage = await fetch(`http://127.0.0.1:${A.port}/owner`, { headers: { origin: "http://pages.example" } });
check("a page of another site is refused", fromPage.status === 403, fromPage.status);
const rebound = await raw(A.port, "GET", "/owner", { host: `pages.example:${A.port}` });
check("and so is one that re-pointed its own name at the loopback", rebound.status === 403, rebound.status);
check("neither is told who the owner is", !(await fromPage.text()).includes("sam") && !rebound.text.includes("sam"), rebound.text.split("\r\n\r\n")[1]);
// `/ws` and `/mcp` are what a client that is not a page uses, under whatever name it was pointed
// at: a CLI configured for another machine sends that machine's name in `Host` and no `Origin`.
// A rebound page cannot pass for one there, because its WebSocket and its `POST` carry its origin.
const mcp = { "content-type": "application/json", "x-know-project": "api", "x-know-user": "sam" };
const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
const byName = [await raw(A.port, "POST", "/mcp", { host: "someone.example", ...mcp }, ping), await raw(A.port, "GET", "/ws", { host: "someone.example", ...upgrade })];
check("a client that is not a page still reaches `/mcp` and `/ws` under any name", byName[0].status === 200 && byName[1].status === 101, byName.map(answer => answer.status));
const page = { host: `pages.example:${A.port}`, origin: `http://pages.example:${A.port}` };
const pageToo = [await raw(A.port, "POST", "/mcp", { ...page, ...mcp }, ping), await raw(A.port, "GET", "/ws", { ...page, ...upgrade })];
check("which a rebound page cannot use, since it says where it came from there", pageToo.every(answer => answer.status === 403), pageToo.map(answer => answer.status));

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
// With a name the owner opens Know under, as `KNOW_HOSTS` takes them.
await restart(A, { KNOW_HOSTS: "wiki.example" });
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
const toChoose = await (await fetch(`http://127.0.0.1:${A.port}/owner`)).json();
check("`/owner` names them too, which is all the page has to choose between", toChoose.owner === null && toChoose.people.sort().join(",") === "dana,sam", toChoose);
const approved = await raw(A.port, "GET", "/owner", { host: "wiki.example:8080" });
check("and answers a page under a name in `KNOW_HOSTS` as it does its own", approved.status === 200 && approved.text.includes('"people":["dana","sam"]'), approved.status);
// The web UI used to send whatever name was typed into its welcome page: knowd made a person of
// it, the owner stayed unchosen because there were now three, and the page asked again. Each turn
// of that circle left another person behind.
const newcomer = await refused(connect(A.port, { kind: "user", name: "mia" }));
check("a hello under a name that is none of theirs is refused", newcomer !== null, newcomer);
check("and says which people are to be chosen between", newcomer?.message.includes("its database holds dana, sam") === true, newcomer?.message);
check("and how to choose", newcomer?.message.includes("know owner <name>") === true, newcomer?.message);
const afterTry = await samAgain.req({ op: "principal.list", text: "mia" });
check("and nobody was added by the attempt", afterTry.length === 0, afterTry.map(row => row.handle));
const strayToo = await refused(connect(A.port, { kind: "agent", project: "webapp" }, { owner: "mia" }));
check("an agent that says it works for somebody new is refused the same way", strayToo?.message.includes("has still to be chosen") === true, strayToo?.message);

section("choosing the owner");
// Two of them choosing at once. A lock on the instance row holds both requests where each has read
// that nobody is chosen and neither has written; letting go lets one write. The other changed
// nothing, and used to be answered as if it had chosen.
let both = [];
await db.begin(async tx => {
	await tx`select owner from instance for update`;
	const first = samAgain.req({ op: "owner.set", name: "sam" });
	await standing(tx, 1);
	const second = refused(danaHere.req({ op: "owner.set", name: "dana" }));
	await standing(tx, 2);
	both = [first, second];
});
const [chosen, lost] = await Promise.all(both);
check("of two people choosing at once, the one who came second is told whose it became", lost !== null && lost.message.includes("this instance is sam's"), lost?.message ?? "the second choice was answered as if it had been made");
check("the instance belongs to the person chosen", chosen.owner.handle === "user/sam", chosen.owner);
check("and the other person is listed with their agents", chosen.others.length === 1 && chosen.others[0].person.handle === "user/dana", chosen.others);
check("the agents that work for them are named", chosen.others[0].agents.map(agent => agent.handle).join(",") === "infra", chosen.others[0].agents);
const now = await samAgain.req({ op: "instance.get" });
check("instance.get says so too", now.owner?.handle === "user/sam", now.owner);
const after = await refused(connect(A.port, { kind: "user", name: "dana" }));
check("and the other person is refused from then on", after !== null && after.message.includes("this instance is sam's"), after?.message);
const stillThere = await samAgain.req({ op: "principal.list", text: "dana" });
check("while their principal and their agent are still here", stillThere.some(row => row.handle === "user/dana" && row.home === null), stillThere.map(row => row.handle));
const nowCard = await (await fetch(`http://127.0.0.1:${A.port}/owner`)).json();
check("`/owner` names the owner alone from then on", nowCard.owner === "sam" && nowCard.people.join(",") === "sam", nowCard);
check("and so does instance.get: the people of this instance are the owner", now.people.length === 1 && now.people[0].handle === "user/sam", now.people);

section("an instance is not handed from one person to another");
const handover = await refused(samAgain.req({ op: "owner.set", name: "dana" }));
check("naming another person this database holds is refused", handover !== null, handover);
check("and says what renaming the owner onto them would do", handover?.message.includes("would make everything sam recorded and wrote read as theirs") === true, handover?.message);
check("and what to do instead", handover?.message.includes("set one up for them") === true, handover?.message);
const untouched = await samAgain.req({ op: "instance.get" });
check("and the owner is unchanged", untouched.owner?.handle === "user/sam", untouched.owner);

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
