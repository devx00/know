/**
 * What `know replicas` says about a subscription that stopped, and what an entry says about a
 * copy whose subscription stopped.
 *
 * Both are printed from fields a knowd of this version sends and an older one does not, so each
 * case is run twice: with the field, and with the object an older daemon would send, where the
 * field is absent rather than null. The second is the one worth a test — a guard written as
 * `!== null` prints `undefined` to a person, which is how the old shape leaks into the output.
 */
import { describe, expect, test } from "bun:test";
import { entryBlock } from "../src/format.ts";
import { replicaBlock } from "../src/commands/replicas.ts";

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
