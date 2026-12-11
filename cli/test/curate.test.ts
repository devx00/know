/**
 * A curation pass against a stand-in knowd, with no model involved: what it does when the
 * knowledge base has no entry type a note could be promoted to.
 *
 *   bun test cli/test/curate.test.ts
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Note, Request, TypeSummary } from "@know/protocol";
import type { Client } from "../src/client.ts";
import { NO_TYPES, type PassResult, runPass } from "../src/commands/curate.ts";
import { createContext } from "../src/context.ts";

const roots: string[] = [];
const home = process.env.KNOW_HOME;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (home === undefined) delete process.env.KNOW_HOME;
	else process.env.KNOW_HOME = home;
});

/** A global directory of its own, with a curator that cannot start a harness: no pass reaches a model here. */
function sandbox(): { cwd: string } {
	const root = mkdtempSync(join(tmpdir(), "know-curate-"));
	roots.push(root);
	const global = join(root, "home");
	mkdirSync(global, { recursive: true });
	writeFileSync(join(global, "config.yaml"), "user:\n  name: tester\ninference:\n  provider: omp\n  command: know-no-such-harness\n");
	process.env.KNOW_HOME = global;
	const cwd = join(root, "work");
	mkdirSync(cwd, { recursive: true });
	return { cwd };
}

function note(id: string): Note {
	return {
		id,
		text: "knowd keeps its scratch database separate from the live one.",
		about: [],
		context: null,
		scope: ["*"],
		topic: "notes.know",
		created_by: { id: "11111111-1111-4111-8111-111111111111", kind: "agent", handle: "know/main", project: "know", name: "main", owner: null, home: null },
		created_at: "2026-12-09T10:00:00.000Z",
		status: "pending",
		resolution: null,
	};
}

/** A curator whose knowledge base holds `types` and one pending note; it records which ops the pass made. */
function curator(types: readonly string[]): { client: Client; ops: string[] } {
	const ops: string[] = [];
	const listed: TypeSummary[] = types.map(name => ({ name, version: 1, description: `the ${name} type` }));
	const client = {
		url: "ws://knowd.test/ws",
		hello: { principal: { id: "22222222-2222-4222-8222-222222222222", kind: "agent", handle: "know/curator", project: "know", name: "curator", owner: null } },
		request: async (req: Request): Promise<unknown> => {
			ops.push(req.op);
			if (req.op === "note.list") return req.status === "pending" ? [note("33333333-3333-4333-8333-333333333333")] : [];
			if (req.op === "type.list") return listed;
			if (req.op === "session.update") return null;
			throw new Error(`the pass made an unexpected request: ${req.op}`);
		},
	};
	return { client: client as unknown as Client, ops };
}

async function pass(types: readonly string[]): Promise<{ result: PassResult; ops: string[] }> {
	const { cwd } = sandbox();
	const { ctx, close } = createContext({ cwd, json: false, yes: true, help: () => "" });
	const { client, ops } = curator(types);
	try {
		const result = await runPass(ctx, client, { limit: 20, attempts: new Map(), signal: new AbortController().signal, log: () => {} });
		if (result === null) throw new Error("the pass found no pending note");
		return { result, ops };
	} finally {
		close();
	}
}

test("a pass over a knowledge base with no type but `note` leaves the note pending and says what to do", async () => {
	const { result, ops } = await pass(["note"]);
	expect(result.notes.map(n => n.outcome)).toEqual(["pending"]);
	expect(result.problem).toBe(NO_TYPES);
	expect(result.report).toContain("know types starter");
	// No model was asked: a pass that was never started cannot discard anything.
	expect(ops).not.toContain("session.update");
});

test("a pass with a type a note could be promoted to runs, whatever becomes of it", async () => {
	const { result, ops } = await pass(["note", "finding"]);
	expect(ops).toContain("session.update");
	expect(result.problem).not.toBe(NO_TYPES);
});
