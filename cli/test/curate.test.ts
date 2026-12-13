/**
 * A curation pass against a stand-in knowd, with no model involved: what it does when the
 * knowledge base has no entry type a note could be promoted to, how long `--watch` holds off
 * after a pass that got nowhere, the failing state the other commands read, and what every route
 * a curator records through does with the note it is curating.
 *
 *   bun test cli/test/curate.test.ts
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURATION_NOTES_ENV, isRecord, OLDER_KNOWD } from "@know/config";
import { type Note, Request, type TypeSummary } from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Client as ExtensionClient } from "../../extension/client.ts";
import { knowledgeToolset } from "../../extension/knowledge.ts";
import type { RegisterTool } from "../../extension/toolsets.ts";
import type { Client } from "../src/client.ts";
import { holdAfter, NO_TYPES, type PassResult, runPass } from "../src/commands/curate.ts";
import { afterPass, failingText, readFailing, writeFailing } from "../src/curate/pass.ts";
import { createContext } from "../src/context.ts";

const roots: string[] = [];
const home = process.env.KNOW_HOME;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (home === undefined) delete process.env.KNOW_HOME;
	else process.env.KNOW_HOME = home;
});

/** A global directory of its own; by default a curator that cannot start a harness, so no pass reaches a model. */
function sandbox(inference = "  provider: omp\n  command: know-no-such-harness\n"): { cwd: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "know-curate-"));
	roots.push(root);
	const global = join(root, "home");
	mkdirSync(global, { recursive: true });
	writeFileSync(join(global, "config.yaml"), `user:\n  name: tester\ninference:\n${inference}`);
	process.env.KNOW_HOME = global;
	const cwd = join(root, "work");
	mkdirSync(cwd, { recursive: true });
	return { cwd, home: global };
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
	// A harness that is not on this machine is a setting to fix, not a service that is away.
	expect(result.problem).toContain("know-no-such-harness");
	expect(result.down).toBe(false);
});

test("a pass that could not reach the service is waited out, not backed off from", () => {
	expect(holdAfter(1, true)).toBe(60_000);
	expect(holdAfter(2, true)).toBe(2 * holdAfter(1, true));
	// However long it goes on, an outage is retried within the half hour; a model that keeps
	// leaving the notes is left alone for hours, because nothing is waiting to come back.
	expect(holdAfter(20, true)).toBe(30 * 60_000);
	expect(holdAfter(1, false)).toBe(15 * 60_000);
	expect(holdAfter(20, false)).toBe(6 * 3_600_000);
	expect(holdAfter(3, true)).toBeLessThan(holdAfter(3, false));
});

test("the failing state is written down and read back, and a pass that works clears it", () => {
	const { home } = sandbox();
	const first = new Date("2026-12-09T10:00:00.000Z");
	const unreachable = { message: "the service at https://inference.example/v1 could not be reached", down: true };
	const one = afterPass(null, unreachable, 2, first);
	expect(writeFailing(home, one)).toBeNull();
	expect(readFailing(home)).toEqual(one);
	// The next failure keeps the time the run of failures started and counts up from the file.
	const two = afterPass(readFailing(home), unreachable, 3, new Date("2026-12-09T10:20:00.000Z"));
	expect(two?.since).toBe(first.toISOString());
	expect(two?.passes).toBe(2);
	expect(two?.down).toBe(true);
	expect(writeFailing(home, two)).toBeNull();
	const read = readFailing(home);
	if (read === null) throw new Error("the failing state was not read back");
	expect(failingText(read)).toContain("Curation is failing: the service at https://inference.example/v1 could not be reached");
	expect(failingText(read)).toContain("3 notes pending");
	// Once the people have been told, that is remembered, so they are not told again.
	expect(afterPass({ ...read, told: true }, unreachable, 3, new Date())?.told).toBe(true);
	// A pass that did not fail ends it: nothing is left for `know setup --check` to find.
	expect(writeFailing(home, afterPass(read, null, 3, new Date()))).toBeNull();
	expect(readFailing(home)).toBeNull();
});

/** The note's writer, whom a knowd that takes `from_note` attributes what is curated to. */
const WRITER = note("").created_by;
const NOTE_ID = "33333333-3333-4333-8333-333333333333";
const ENTRY_ID = "44444444-4444-4444-8444-444444444444";
/** Whoever recorded the entry before this pass: whose a revision stays when a put changes nothing. */
const OWNER = { id: "66666666-6666-4666-8666-666666666666", kind: "user", handle: "user/sam", project: null, name: "sam", owner: null, home: null };

/** One scripted answer of the stand-in chat-completions service: tool calls, or a line of text. */
type Reply = { calls: { name: string; args: Record<string, unknown> }[] } | { said: string };

/** A chat-completions service that answers with `replies` in order, keeping what it was sent. */
function service(replies: readonly Reply[]): { url: string; sent: unknown[]; close(): void } {
	const sent: unknown[] = [];
	let next = 0;
	const server = Bun.serve({
		port: 0,
		fetch: async request => {
			sent.push(await request.json());
			const reply = replies[next++] ?? { said: "nothing more to do" };
			const message =
				"said" in reply
					? { role: "assistant", content: reply.said }
					: {
							role: "assistant",
							content: null,
							tool_calls: reply.calls.map((call, i) => ({
								id: `call-${next}-${i}`,
								type: "function",
								function: { name: call.name, arguments: JSON.stringify(call.args) },
							})),
						};
			return Response.json({ choices: [{ message }] });
		},
	});
	return { url: `http://127.0.0.1:${server.port}/v1`, sent, close: () => void server.stop(true) };
}

/** What the stand-in knowd was asked to record, and what the model was told in return. */
interface Curated {
	result: PassResult;
	puts: Extract<Request, { op: "entry.put" }>[];
	/** The tool messages of the conversation, in order: what each call answered. */
	answers: string[];
}

/**
 * A pass with the `openai` provider against a stand-in service and a stand-in knowd. `attributes`
 * false is a knowd from before `from_note`, which drops the field and answers without `attributed_to`;
 * `answer` replaces what knowd says a put became, for the writes that record nothing.
 */
async function curatedPass(replies: readonly Reply[], attributes = true, answer?: Record<string, unknown>): Promise<Curated> {
	const svc = service(replies);
	const { cwd } = sandbox(`  provider: openai\n  url: ${svc.url}\n  model: a-model\n`);
	const { ctx, close } = createContext({ cwd, json: false, yes: true, help: () => "" });
	const puts: Extract<Request, { op: "entry.put" }>[] = [];
	const pending = note(NOTE_ID);
	let resolved = false;
	const client = {
		url: "ws://knowd.test/ws",
		hello: { principal: { id: "22222222-2222-4222-8222-222222222222", kind: "agent", handle: "know/curator", project: "know", name: "curator", owner: null } },
		request: async (req: Request): Promise<unknown> => {
			if (req.op === "note.list") return req.status === "pending" ? (resolved ? [] : [pending]) : resolved ? [{ ...pending, status: "resolved", resolution: { outcome: "promoted", entries: [ENTRY_ID], reason: "recorded as a finding", by: WRITER, at: "2026-12-09T11:00:00.000Z" } }] : [];
			if (req.op === "type.list") return [{ name: "finding", version: 1, description: "the finding type" }];
			if (req.op === "session.update") return null;
			if (req.op === "entry.put") {
				puts.push(req);
				return answer ?? { id: ENTRY_ID, seq: 7, revision: 1, outcome: "created", hints: [], ...(attributes ? { attributed_to: WRITER } : {}) };
			}
			if (req.op === "note.resolve") {
				resolved = true;
				return { ...pending, status: "resolved" };
			}
			throw new Error(`the pass made an unexpected request: ${req.op}`);
		},
	};
	try {
		const result = await runPass(ctx, client as unknown as Client, { limit: 20, attempts: new Map(), signal: new AbortController().signal, log: () => {} });
		if (result === null) throw new Error("the pass found no pending note");
		const answers = svc.sent.flatMap(body => {
			const messages = isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
			return messages.filter(isRecord).filter(message => message.role === "tool" && typeof message.content === "string").map(message => String(message.content));
		});
		return { result, puts, answers: [...new Set(answers)] };
	} finally {
		close();
		svc.close();
	}
}

const RECORD = {
	name: "know_put",
	args: { type: "finding", topic: "know.testing", title: "knowd keeps its scratch database apart", data: { statement: "a check never runs against the live one" } },
};
const RESOLVE = { name: "know_note_resolve", args: { id: NOTE_ID, outcome: "promoted", entries: ["44444444-4444-4444-8444-444444444444"], reason: "recorded as a finding" } };

test("a pass records what it curates in the name of the note's writer", async () => {
	const { result, puts, answers } = await curatedPass([
		{ calls: [{ ...RECORD, args: { ...RECORD.args, from_note: NOTE_ID } }] },
		{ calls: [RESOLVE] },
	]);
	expect(puts).toHaveLength(1);
	expect(puts[0]?.from_note).toBe(NOTE_ID);
	expect(result.notes.map(one => one.outcome)).toEqual(["promoted"]);
	// A knowd that took the field says nothing about attribution: it worked.
	expect(result.notices).toEqual([]);
	expect(answers.join("\n")).not.toContain("older");
});

const OTHER_NOTE = "55555555-5555-4555-8555-555555555555";

/** What one route recorded, in the order it was asked to: the `from_note` of each put that reached knowd, and what the tool answered each time. */
interface Recorded {
	sent: (string | undefined)[];
	answers: string;
}

/** One tool call of a curating pass: the entry, with the note it claims to come from. */
function putArgs(from: string | undefined): Record<string, unknown> {
	return { ...RECORD.args, ...(from === undefined ? {} : { from_note: from }) };
}

/** A put the stand-in knowd took, as it answers it. */
const WRITTEN = { id: ENTRY_ID, seq: 7, revision: 1, outcome: "created", hints: [], attributed_to: WRITER };

/** What knowd answers a put that says exactly what the entry says already: no revision, and whoever held the one that is there. */
const UNCHANGED = { id: ENTRY_ID, seq: 7, revision: 2, outcome: "unchanged", hints: [], attributed_to: OWNER };

/** The text of a tool result of the Know extension. */
function answerOf(result: unknown): string {
	if (!isRecord(result) || !Array.isArray(result.content)) return "";
	return result.content.map(part => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
}

/** A tool as the extension registers it, as far as a test calls it. */
interface Registered {
	name: string;
	execute(id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: ExtensionContext): Promise<unknown>;
}

/**
 * Every route a curator records through, each driven as the provider that uses it drives it: the
 * `openai` provider's own put tool, and the Know extension's `know_put` as the session an `omp`
 * pass starts calls it, bound to the pass's notes through the environment. A rule that holds in
 * one of them is that provider's and not the feature's, so both answer the same cases.
 */
const ROUTES: { provider: string; puts(froms: readonly (string | undefined)[]): Promise<Recorded>; unchanged(): Promise<string> }[] = [
	{
		provider: "openai",
		async puts(froms) {
			const { puts, answers } = await curatedPass([...froms.map(from => ({ calls: [{ ...RECORD, args: putArgs(from) }] })), { calls: [RESOLVE] }]);
			return { sent: puts.map(put => put.from_note), answers: answers.join("\n") };
		},
		async unchanged() {
			const { answers } = await curatedPass([{ calls: [{ ...RECORD, args: putArgs(NOTE_ID) }] }, { calls: [RESOLVE] }], true, UNCHANGED);
			return answers.join("\n");
		},
	},
	{
		provider: "omp",
		async puts(froms) {
			const sent: (string | undefined)[] = [];
			const request = async (req: Request): Promise<unknown> => {
				if (req.op !== "entry.put") throw new Error(`the session made an unexpected request: ${req.op}`);
				sent.push(req.from_note);
				return WRITTEN;
			};
			// What `runOmp` puts in the environment of the session it starts, which is the only way
			// the pass can reach writes made by the extension inside the harness.
			process.env[CURATION_NOTES_ENV] = NOTE_ID;
			const answers: string[] = [];
			try {
				const put = await extensionPut(request);
				for (const from of froms) {
					try {
						answers.push(answerOf(await put.execute("call", putArgs(from), undefined, undefined, {} as ExtensionContext)));
					} catch (err) {
						answers.push(err instanceof Error ? err.message : String(err));
					}
				}
			} finally {
				delete process.env[CURATION_NOTES_ENV];
			}
			return { sent, answers: answers.join("\n") };
		},
		async unchanged() {
			process.env[CURATION_NOTES_ENV] = NOTE_ID;
			try {
				const put = await extensionPut(async () => UNCHANGED);
				return answerOf(await put.execute("call", putArgs(NOTE_ID), undefined, undefined, {} as ExtensionContext));
			} finally {
				delete process.env[CURATION_NOTES_ENV];
			}
		},
	},
];

/** The extension's `know_put`, registered as the harness of a pass registers it, against a stand-in knowd. */
async function extensionPut(request: (req: Request) => Promise<unknown>): Promise<Registered> {
	// zod is the protocol package's dependency, and the extension builds its schemas with the one
	// its host hands it; resolved from there, this test uses that same instance wherever it lies.
	const { z } = (await import(Bun.resolveSync("zod", join(import.meta.dir, "../../protocol")))) as { z: ExtensionAPI["zod"] };
	const client = {
		bind: () => {},
		request,
		homes: { instanceFor: () => undefined, nameOf: () => "", held: () => {} },
		scopeFor: () => null,
		project: { recording: () => null },
	};
	const tools = new Map<string, Registered>();
	const register = (tool: Registered): void => void tools.set(tool.name, tool);
	knowledgeToolset({ zod: z } as unknown as ExtensionAPI, client as unknown as ExtensionClient).tools(register as unknown as RegisterTool);
	const put = tools.get("know_put");
	if (put === undefined) throw new Error("the knowledge toolset registered no know_put");
	return put;
}

for (const route of ROUTES) {
	test(`${route.provider}: a put that names no note of the pass records nothing`, async () => {
		const { sent, answers } = await route.puts([undefined, OTHER_NOTE, NOTE_ID]);
		// The first two calls recorded nothing; the third, naming the note the pass is on, did.
		expect(sent).toEqual([NOTE_ID]);
		expect(answers).toContain("`from_note` is required while curating");
		expect(answers).toContain(`note ${OTHER_NOTE} is not what you are curating here`);
	});

	test(`${route.provider}: a put that changes nothing is not answered as an attribution`, async () => {
		const answer = await route.unchanged();
		// Nothing was recorded, so nothing was attributed: the answer says what is there, and the
		// curator is not left to read its own write back out of a label it never earned.
		expect(answer).toContain("Nothing was recorded and nothing was attributed");
		expect(answer).toContain(OWNER.handle);
		expect(answer).not.toContain(`${WRITER.handle}'s knowledge`);
	});
}

/** What an older knowd answers: it drops `from_note` and says nothing about who holds the revision. */
const UNCHANGED_OLD = { id: ENTRY_ID, seq: 7, revision: 2, outcome: "unchanged", hints: [] };
const WRITTEN_OLD = { id: ENTRY_ID, seq: 7, revision: 1, outcome: "created", hints: [] };

/** Drives the extension's `know_put` as a pass's session does, against a knowd that answers `answer`. */
async function ompPuts(answer: unknown, times = 1, pass: string | undefined = NOTE_ID): Promise<string[]> {
	// Each case binds a pass of its own: the once-per-pass record is the session's, so two cases
	// sharing a pass id would have the first spend what the second is measuring.
	if (pass === undefined) delete process.env[CURATION_NOTES_ENV];
	else process.env[CURATION_NOTES_ENV] = pass;
	try {
		const put = await extensionPut(async () => answer);
		const said: string[] = [];
		for (let i = 0; i < times; i++) said.push(answerOf(await put.execute("call", putArgs(pass ?? NOTE_ID), undefined, undefined, {} as ExtensionContext)));
		return said;
	} finally {
		delete process.env[CURATION_NOTES_ENV];
	}
}

/** The legacy capability explanation itself — what the contract is about, not the marker added beside it. */
const LEGACY = "does not support `from_note`";

/** How many of these answers carry the legacy explanation. */
function explained(said: readonly string[]): number {
	return said.filter(one => one.includes(LEGACY) || one.includes("Upgrade knowd for attribution")).length;
}

test("the older-knowd notice says only what the instance can do", () => {
	// It is said once for a whole pass, so it may land on one whose writes were all no-ops: a
	// sentence in that position may not claim anything was recorded or whose it is.
	expect(OLDER_KNOWD).toContain("does not support `from_note`");
	expect(OLDER_KNOWD).not.toContain("what was recorded");
	expect(OLDER_KNOWD).not.toMatch(/\bwas attributed\b|\bwas recorded\b/);
});

test("omp: an older knowd that changed nothing is not answered as an owner", async () => {
	// The two cases met: no revision was made, and the server said nothing about whose the one
	// there is. An answer that reads the missing field first said "no new revision" and then "it is
	// recorded as yours" — an owner invented from a field nobody sent.
	const [said] = await ompPuts(UNCHANGED_OLD, 1, "11111111-1111-4111-8111-111111111aaa");
	expect(said).toContain("Nothing was recorded and nothing was attributed");
	expect(said).not.toContain("recorded as yours");
	expect(said).toContain("whose it is was not said");
});

test("omp: a knowd that changed nothing and does say whose it is, says so", async () => {
	const [said] = await ompPuts(UNCHANGED);
	expect(said).toContain(`stays ${OWNER.handle}'s`);
	expect(said).not.toContain("recorded as yours");
});

test("omp: the legacy explanation is said once in a pass, whatever each write did", async () => {
	// Counted on the explanation itself, not on the marker beside it: a test that counts what was
	// added rather than what the contract is about passes while the contract is unmet.
	const inPass = await ompPuts(WRITTEN_OLD, 3, "11111111-1111-4111-8111-111111111bbb");
	expect(explained(inPass)).toBe(1);
	// Each answer still says what that write did: that is news every time.
	expect(inPass.filter(said => said.includes("It is recorded as yours"))).toHaveLength(3);
});

test("omp: the first old no-op carries the explanation, and the writes after it do not", async () => {
	// Mixed order, because the no-op branch had an explanation of its own: old no-op, then writes.
	process.env[CURATION_NOTES_ENV] = "11111111-1111-4111-8111-111111111ccc";
	try {
		const MIXED = "11111111-1111-4111-8111-111111111ccc";
		const first = answerOf(await (await extensionPut(async () => UNCHANGED_OLD)).execute("call", putArgs(MIXED), undefined, undefined, {} as ExtensionContext));
		const put = await extensionPut(async () => WRITTEN_OLD);
		const after = [
			answerOf(await put.execute("call", putArgs(MIXED), undefined, undefined, {} as ExtensionContext)),
			answerOf(await put.execute("call", putArgs(MIXED), undefined, undefined, {} as ExtensionContext)),
		];
		expect(explained([first])).toBe(1);
		expect(explained(after)).toBe(0);
		// And each of them still says what it did.
		expect(after.every(said => said.includes("It is recorded as yours"))).toBe(true);
	} finally {
		delete process.env[CURATION_NOTES_ENV];
	}
});

test("outside a pass, the explanation is said every time", async () => {
	// Really outside one: the environment is cleared and no pass id is bound, which the earlier
	// version of this case did not manage — it passed `undefined` and still ran inside the pass.
	delete process.env[CURATION_NOTES_ENV];
	const put = await extensionPut(async () => WRITTEN_OLD);
	const said = [
		answerOf(await put.execute("call", putArgs(NOTE_ID), undefined, undefined, {} as ExtensionContext)),
		answerOf(await put.execute("call", putArgs(NOTE_ID), undefined, undefined, {} as ExtensionContext)),
	];
	expect(explained(said)).toBe(2);
});

test("openai: a knowd that does not take the field is said once, and the pass goes on", async () => {
	const { result, puts } = await curatedPass(
		[
			{ calls: [{ ...RECORD, args: { ...RECORD.args, from_note: NOTE_ID } }] },
			{ calls: [{ ...RECORD, args: { ...RECORD.args, title: "a second entry from the same note", from_note: NOTE_ID } }] },
			{ calls: [RESOLVE] },
		],
		false,
	);
	expect(puts).toHaveLength(2);
	expect(result.problem).toBeNull();
	expect(result.notices).toEqual([OLDER_KNOWD]);
	// Said once however many entries the pass records, and in what the person is sent.
	expect(result.report.split(OLDER_KNOWD)).toHaveLength(2);
});

/**
 * A stand-in for the omp harness: it speaks the RPC protocol on its standard streams, writes down
 * the pass's binding as it was given it, reports `events` as the session's own, and settles. What
 * the real harness would do between them — a model, and writes made by the Know extension over its
 * own connection to knowd — is what the pass cannot see, which is the point of both checks here.
 */
function standInHarness(events: readonly Record<string, unknown>[]): { command: string; bound: string } {
	const dir = mkdtempSync(join(tmpdir(), "know-harness-"));
	roots.push(dir);
	const bound = join(dir, "bound");
	const command = join(dir, "harness.sh");
	const say = (event: Record<string, unknown>): string => `printf '%s\\n' ${JSON.stringify(JSON.stringify(event))}`;
	writeFileSync(
		command,
		[
			"#!/bin/sh",
			say({ type: "ready" }),
			"read -r prompt",
			`printf '%s' "$${CURATION_NOTES_ENV}" > ${bound}`,
			...events.map(say),
			say({ type: "session_settled" }),
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { command, bound };
}

/** What the session's `know_put` answered, as the harness reports a tool result: `attributed_to` is absent from an older knowd. */
function putResult(attributed: boolean): Record<string, unknown> {
	return {
		type: "tool_execution_end",
		toolCallId: "call",
		toolName: "know_put",
		result: { content: [], details: { id: "44444444-4444-4444-8444-444444444444", revision: 1, outcome: "created", hints: [], ...(attributed ? { attributed_to: WRITER } : {}) } },
	};
}

test("omp: the pass binds its notes to the session, and an older knowd is said once for the pass", async () => {
	const { command, bound } = standInHarness([putResult(false), putResult(false), putResult(false)]);
	const { cwd } = sandbox(`  provider: omp\n  command: ${command}\n`);
	const { ctx, close } = createContext({ cwd, json: false, yes: true, help: () => "" });
	const { client } = curator(["finding"]);
	try {
		const result = await runPass(ctx, client, { limit: 20, attempts: new Map(), signal: new AbortController().signal, log: () => {} });
		if (result === null) throw new Error("the pass found no pending note");
		// The session may record under the notes of this pass and no others.
		expect(readFileSync(bound, "utf8")).toBe(NOTE_ID);
		// Three writes, one notice, and it reaches the person through the report.
		expect(result.notices).toEqual([OLDER_KNOWD]);
		expect(result.report.split(OLDER_KNOWD)).toHaveLength(2);
	} finally {
		close();
	}
});

test("omp: a knowd that takes the field says nothing about an older one", async () => {
	const { command } = standInHarness([putResult(true)]);
	const { cwd } = sandbox(`  provider: omp\n  command: ${command}\n`);
	const { ctx, close } = createContext({ cwd, json: false, yes: true, help: () => "" });
	const { client } = curator(["finding"]);
	try {
		const result = await runPass(ctx, client, { limit: 20, attempts: new Map(), signal: new AbortController().signal, log: () => {} });
		expect(result?.notices).toEqual([]);
	} finally {
		close();
	}
});

test("an op schema that does not know `from_note` drops it instead of refusing the request", () => {
	// What an older knowd does with the field: its `entry.put` is this schema without `from_note`,
	// and zod strips what an object schema does not declare rather than failing to parse.
	const put = Request.parse({
		op: "entry.put",
		type: "finding",
		topic: "know.testing",
		title: "a finding an older knowd records",
		data: { statement: "it keeps working" },
		from_note: NOTE_ID,
		curated_by: "know/curator",
	});
	expect(put.op).toBe("entry.put");
	expect("curated_by" in put).toBe(false);
	expect(Request.parse({ op: "note.status", from_note: NOTE_ID })).toEqual({ op: "note.status" });
});
