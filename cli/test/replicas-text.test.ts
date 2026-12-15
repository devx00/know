/**
 * What `know replicas` says about a subscription that stopped, and what an entry says about a
 * copy whose subscription stopped and about who wrote a copy at its source.
 *
 * Both are printed from fields a knowd of this version sends and an older one does not, so each
 * case is run twice: with the field, and with the object an older daemon would send, where the
 * field is absent rather than null. The second is the one worth a test — a guard written as
 * `!== null` prints `undefined` to a person, which is how the old shape leaks into the output.
 */
import { describe, expect, test } from "bun:test";
import { parseInput } from "../src/args.ts";
import { findCommand } from "../src/commands/index.ts";
import { replicaBlock } from "../src/commands/replicas.ts";
import { entryBlock } from "../src/format.ts";

const WHEN = "2026-12-13T10:00:00.000Z";

function replica(extra: Record<string, unknown> = {}): never {
	return {
		id: "11111111-2222-3333-4444-555555555555",
		peer: { id: "aaaa", name: "acme", tier: "peer", home: null },
		scopes: ["ops/*"],
		types: null,
		local_scope: ["webapp/*"],
		on_revoke: "keep",
		state: "idle",
		cursor: "42",
		entries: 7,
		snapshots: 0,
		runs: 3,
		every_seconds: 900,
		last_at: WHEN,
		last_error: null,
		skipped: [],
		created_at: WHEN,
		created_by: { id: "bbbb", handle: "user/sam", kind: "user", home: null },
		stopped_reason: null,
		stopped_at: null,
		...extra,
	} as never;
}

function entry(imported: Record<string, unknown> | null): never {
	return {
		id: "99999999-8888-7777-6666-555555555555",
		seq: 3,
		revision: 2,
		latest_revision: 2,
		type: "note.ops",
		version: 1,
		topic: "ops.rota",
		tags: [],
		title: "The night run was clean",
		scope: ["webapp/*"],
		data: {},
		created_at: WHEN,
		created_by: { id: "cccc", handle: "ops/night", kind: "agent", home: null },
		revised_at: WHEN,
		revised_by: { id: "cccc", handle: "ops/night", kind: "agent", home: null },
		retired: false,
		sensitive: false,
		summary: null,
		upvotes: 0,
		verified: 0,
		refuted: 0,
		stated: 0.5,
		confidence: 0.5,
		branch: null,
		related_scopes: [],
		restricted: false,
		home: null,
		imported,
	} as never;
}

describe("a subscription that stopped", () => {
	test("says why it stopped and that it kept its place", () => {
		const text = replicaBlock(replica({ state: "stopped", stopped_reason: "acme is no longer linked with this instance", stopped_at: WHEN }));
		expect(text).toContain("acme is no longer linked with this instance");
		expect(text).toContain("carries on from position 42");
	});

	test("an older knowd, which sends no such fields, prints no reason at all", () => {
		const old = replica();
		delete (old as unknown as Record<string, unknown>).stopped_reason;
		delete (old as unknown as Record<string, unknown>).stopped_at;
		const text = replicaBlock(old);
		expect(text).not.toContain("undefined");
		expect(text).not.toContain("stopped");
	});
});

describe("a subscription held back by something other than its interval", () => {
	test("says what its next pass waits for", () => {
		const text = replicaBlock(replica({ waiting: "the link endpoint (know-link) to attach to this daemon" }));
		expect(text).toContain("next pass waits for the link endpoint (know-link) to attach to this daemon");
	});

	test("one waiting only for its interval, or from an older knowd, says nothing of the sort", () => {
		const old = replica();
		delete (old as unknown as Record<string, unknown>).waiting;
		for (const text of [replicaBlock(replica({ waiting: null })), replicaBlock(old)]) {
			expect(text).not.toContain("waits for");
			expect(text).not.toContain("undefined");
		}
	});
});

describe("a copy whose subscription stopped", () => {
	test("the entry says nothing is coming to refresh it", () => {
		const text = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: "user/sam stopped it" }));
		expect(text).toContain("has stopped: user/sam stopped it");
		expect(text).toContain("nothing is coming to refresh this copy");
	});

	test("one still kept in step says nothing of the sort", () => {
		expect(entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: null }))).not.toContain("has stopped");
	});

	test("an older knowd, which sends no such field, says nothing of the sort either", () => {
		const text = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN }));
		expect(text).not.toContain("has stopped");
		expect(text).not.toContain("undefined");
	});
});

describe("who wrote a copy at its source", () => {
	const ACME = new Map([["aaaa", "acme"]]);

	test("names them as principals of the source, not of this instance", () => {
		const text = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: null, author: "user/sam", reviser: "api/review" }), ACME);
		expect(text).toContain("at the source: written by user/sam@acme, revision 4 by api/review@acme");
	});

	test("a handle the source held from a third instance is kept as the source gave it", () => {
		const text = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: null, author: "user/kim@bravo", reviser: "user/kim@bravo" }), ACME);
		expect(text).toContain("written by user/kim@bravo,");
		expect(text).not.toContain("@bravo@acme");
	});

	test("a copy from before they were recorded, or an older knowd, prints no such line", () => {
		const unrecorded = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: null, author: null, reviser: null }), ACME);
		const older = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: null }), ACME);
		for (const text of [unrecorded, older]) {
			expect(text).not.toContain("at the source");
			expect(text).not.toContain("undefined");
		}
	});

	test("the copy is named a local copy of its source at the revision last copied, and nothing is claimed about following it", () => {
		const text = entryBlock(entry({ instance: "aaaa", revision: 4, at: WHEN, stopped: null }), ACME);
		expect(text).toContain("a local copy of");
		expect(text).toContain("@acme, last copied at its revision 4 on");
		expect(text).not.toContain("follow");
	});
});

describe("know replicas replay", () => {
	test("asks knowd to replay the subscription its prefix names, and prints what comes back", async () => {
		const found = findCommand(["replicas", "replay"]);
		if ("group" in found) throw new Error(`a group: ${found.group}`);
		const sent: unknown[] = [];
		const shown: string[] = [];
		const knowd = {
			request: async (request: { op: string }) => {
				sent.push(request);
				return request.op === "replica.list" ? [replica()] : replica({ cursor: "0" });
			},
		};
		const ctx = {
			knowd: async () => knowd,
			show: (_raw: unknown, human: () => string) => {
				shown.push(human());
			},
		} as never;
		await found.command.run(ctx, await parseInput(found.command, ["1111"]));
		expect(sent.at(-1)).toEqual({ op: "replica.replay", id: "11111111-2222-3333-4444-555555555555" });
		expect(shown.join("\n")).toContain("at position 0,");
	});
});
