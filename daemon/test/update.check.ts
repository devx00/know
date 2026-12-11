/**
 * What `entry.put` with `update: true` keeps and what it replaces, against one knowd on a scratch
 * database.
 *
 *   KNOWD=ws://127.0.0.1:7621/ws bun daemon/test/update.check.ts
 *
 * Environment: `KNOWD` (the WebSocket URL of the daemon), `KNOW_USER` (the person it acts as,
 * `check` by default). It defines a type of its own and records entries under it: run it against a
 * scratch instance, never one in use.
 */
import { Client } from "../../cli/src/client.ts";

const url = process.env.KNOWD;
if (url === undefined || url === "") throw new Error("KNOWD is not set; see the head of this file");
const user = process.env.KNOW_USER || "check";

let passed = 0;
const failed: string[] = [];

function check(what: string, ok: boolean, seen?: unknown): void {
	if (ok) passed++;
	else failed.push(`${what}${seen === undefined ? "" : `\n      saw: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`}`);
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
}

const client = await Client.connect({ url, user, cwd: process.cwd() });
// A type of its own, so that the check does not depend on which types the instance has.
const type = `check.update.${Date.now().toString(36)}`;
await client.request({
	op: "type.define",
	name: type,
	description: "An entry the update check records; it is of no use to anyone else.",
	schema: { type: "object", required: ["statement"], properties: { statement: { type: "string" } }, additionalProperties: false },
});

const content = { op: "entry.put", type, topic: "check.update", title: "What an update keeps" } as const;
const created = await client.request({
	...content,
	data: { statement: "recorded with a summary and two tags" },
	summary: "a line for readers outside the scope",
	tags: ["alpha", "beta"],
	scope: [`user/${user}`],
});
const read = async (): Promise<{ revision: number; summary: string | null; tags: string[] }> => {
	const entry = await client.request({ op: "entry.get", id: created.id });
	if (entry.restricted) throw new Error("the check cannot read the entry it recorded");
	return { revision: entry.revision, summary: entry.summary, tags: entry.tags };
};
check("the entry is recorded with its summary and tags", JSON.stringify(await read()) === JSON.stringify({ revision: 1, summary: "a line for readers outside the scope", tags: ["alpha", "beta"] }), await read());

// ── What an update does not mention, it does not change ──────────────────────────────────────
await client.request({ ...content, data: { statement: "revised without a word about the summary" }, id: created.id, update: true, change: "the statement, and nothing else" });
const kept = await read();
check("an update that gives no summary keeps the entry's", kept.summary === "a line for readers outside the scope", kept);
check("an update that gives no tags keeps the entry's", JSON.stringify(kept.tags) === JSON.stringify(["alpha", "beta"]), kept);
check("and it is a revision of its own", kept.revision === 2, kept);

const again = await client.request({ ...content, data: { statement: "revised without a word about the summary" }, id: created.id, update: true, change: "the same again" });
check("repeating it changes nothing: the kept fields do not make an identical revision", again.outcome === "unchanged" && (await read()).revision === 2, again);

// ── Clearing takes an explicit empty value ───────────────────────────────────────────────────
await client.request({ ...content, data: { statement: "cleared on purpose" }, id: created.id, update: true, change: "the summary and the tags are not wanted", summary: "", tags: [] });
const cleared = await read();
check("an explicit empty summary clears it", cleared.summary === null, cleared);
check("an explicit empty list clears the tags", cleared.tags.length === 0, cleared);

await client.request({ ...content, data: { statement: "given again" }, id: created.id, update: true, change: "both stated again", summary: "another line", tags: ["gamma"] });
const stated = await read();
check("an update that states them replaces them", stated.summary === "another line" && JSON.stringify(stated.tags) === JSON.stringify(["gamma"]), stated);

client.close();
console.log(`\n${passed} passed, ${failed.length} failed`);
for (const one of failed) console.log(`  FAIL ${one}`);
process.exit(failed.length === 0 ? 0 : 1);
