/**
 * Curation: turning pending notes into knowledge. `know curate` runs one pass; `know curate --watch`
 * stays up and starts a pass whenever enough notes are pending or the oldest has waited long enough.
 *
 * A pass is an agent's work: a model reads the notes, searches, records and resolves. Which model
 * is `inference.provider`. Whatever it is, the pass acts as the curator, an agent principal of its
 * own (`curation.agent`) that works for the person in `user.name`.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, ConfigError, curationInstructions, DEFAULT_CURATION, durationMs, loadConfig, requireUser } from "@know/config";
import { NOTE_TYPE, type Note, type NoteStatus } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import { Client, Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { runOmp } from "../curate/omp.ts";
import { openaiReachable, runOpenai } from "../curate/openai.ts";
import { afterPass, type Failing, FAILURES_TOLD, failingText, type Pass, type Problem, type Provider, pause, readFailing, stopped, took, writeFailing } from "../curate/pass.ts";
import { count, when } from "../format.ts";

/** The most notes one pass takes, oldest first: a pass has to end, and the next one takes the rest. */
const PASS_MAX = 20;
/** The most `note.list` returns. */
const LIST_MAX = 200;
/** How long `--watch` waits before it tries knowd again: doubling from the first to the second. */
const RECONNECT_MS = [2_000, 60_000] as const;
/** How long `--watch` holds off after a pass that resolved nothing: doubling from the first to the second while that goes on. */
const NO_PROGRESS_MS = [15 * 60_000, 6 * 3_600_000] as const;
/**
 * How long `--watch` holds off after a pass that could not reach the inference service: doubling
 * from the first to the second. An outage is waited out, not backed off from, so this stays far
 * shorter than the no-progress hold; a service that answers again is picked up sooner still, by
 * the probe below.
 */
const SERVICE_DOWN_MS = [60_000, 30 * 60_000] as const;
/** How often `--watch` asks whether an unreachable service answers again while it holds off. */
const PROBE_EVERY_MS = 30_000;
/** How often `--watch` looks at the configuration again while nothing happens, so that a change applies without a restart. */
const RECHECK_MS = 60_000;
const REPORT_MAX = 6000;
/** Why a pass did not run: the knowledge base has no type a note could be promoted to. */
export const NO_TYPES =
	"the knowledge base has no entry type a note could be promoted to, and a note is never discarded for want of one. Define the starter types with `know types starter` (or your own with `know types define`), then curate again; until then the notes stay pending";

const PROVIDERS: Record<Config["inference"]["provider"], Provider> = { omp: runOmp, openai: runOpenai };
/**
 * How to ask a provider's service whether it can be reached at all, for the providers that have
 * something cheap to ask. `omp` has none: its harness is on this machine and a harness that will
 * not start is a setting to fix, not an outage to wait out.
 */
const PROBES: Partial<Record<Config["inference"]["provider"], (inference: Config["inference"]) => Promise<boolean>>> = { openai: openaiReachable };

/**
 * How long `--watch` holds off after a pass that did not get anywhere, given how many such passes
 * came in a row. `down`: the inference service could not be reached, which is waited out in
 * minutes, not backed off from in hours — nothing on this machine has to change for it to work.
 */
export function holdAfter(passes: number, down: boolean): number {
	const [first, cap] = down ? SERVICE_DOWN_MS : NO_PROGRESS_MS;
	return Math.min(cap, first * 2 ** Math.max(0, passes - 1));
}

type Outcome = "promoted" | "merged" | "discarded" | "pending";

/** What one pass did, as `--json` prints it. */
export interface PassResult {
	started: string;
	took_ms: number;
	provider: string;
	/** Every note the pass was given, oldest first, with what became of it. */
	notes: { id: string; outcome: Outcome; entries: string[]; reason: string | null }[];
	/** Why the pass stopped before it was done; null when it ran to its end. */
	problem: string | null;
	/** Whether that was the inference service being unreachable, which `--watch` waits out. */
	down: boolean;
	/** What the pass had to say besides the outcomes, each line once; see `Pass.notices`. */
	notices: string[];
	/** What the person was told. */
	report: string;
}

function tally(result: PassResult, outcome: Outcome): PassResult["notes"] {
	return result.notes.filter(note => note.outcome === outcome);
}

function reportText(result: PassResult): string {
	const over = `${count(result.notes.length, "note")} in ${took(result.took_ms)} with ${result.provider}`;
	const pending = tally(result, "pending");
	if (pending.length === result.notes.length) {
		const why = result.problem === null ? "the model left every one of them pending" : `it stopped early: ${result.problem}`;
		return [`A curation pass over ${over} resolved nothing: ${why}. The notes stay pending.`, ...result.notices].join("\n").slice(0, REPORT_MAX);
	}
	const done = (["promoted", "merged", "discarded"] as const).map(outcome => `${tally(result, outcome).length} ${outcome}`).join(", ");
	const lines = [`Curated ${over}: ${done}.`];
	const promoted = tally(result, "promoted").flatMap(note => note.entries);
	const merged = tally(result, "merged").flatMap(note => note.entries);
	if (promoted.length > 0) lines.push(`Promoted to: ${[...new Set(promoted)].join(", ")}`);
	if (merged.length > 0) lines.push(`Merged into: ${[...new Set(merged)].join(", ")}`);
	if (pending.length > 0) lines.push(`Left pending: ${pending.length}${result.problem === null ? " (the model did not resolve them)" : ""}.`);
	if (result.problem !== null) lines.push(`The pass stopped early: ${result.problem}.`);
	lines.push("`know notes --resolved` shows each note with what became of it and why.");
	lines.push(...result.notices);
	return lines.join("\n").slice(0, REPORT_MAX);
}

function curatorAgent(config: Config): { project: string; name: string | undefined } {
	// Checked against the key table when it was read: `<project>` or `<project>/<name>`.
	const [project = "", name] = config.curation.agent.split("/");
	return { project, name };
}

/** Connects as the curator; `principal` is the id an earlier connection of this run was given. */
function connectCurator(ctx: Context, principal?: string): Promise<Client> {
	return Client.connect({
		url: ctx.config.daemon.url,
		user: requireUser(ctx.loaded),
		cwd: ctx.cwd,
		agent: { ...curatorAgent(ctx.config), title: "Curating notes", principal },
		// Nothing here reads a direct message: the directory and a sender are told so.
		service: { does: "runs curation passes", reads: false, instead: "`know curate` runs a pass now; `know notes` shows what waits" },
	});
}

/**
 * Makes sure the curator may read and resolve every note, whatever its scope: only a person can
 * say so, and this command is run by one. Says so when it had to.
 */
async function ensureCurator(ctx: Context, curator: Client, log: (line: string) => void): Promise<void> {
	const me = curator.hello.principal;
	const person = await Client.connect({ url: ctx.config.daemon.url, user: requireUser(ctx.loaded), cwd: ctx.cwd });
	try {
		const listed = await person.request({ op: "principal.list", text: me.handle });
		if (listed.some(principal => principal.id === me.id && principal.curator)) return;
		await person.request({ op: "note.curator", principal: me.id, curator: true });
		log(
			`Made ${me.handle} a curator: it now reads and resolves every note, whatever its scope. Entries it reads by scope like any agent: \`know scopes grant <selector> ${me.handle}\` lets it search a restricted scope for what is already recorded. \`know agents\` shows who is a curator.`,
		);
	} finally {
		person.close();
	}
}

/**
 * One pass at a time on this machine, whoever starts it: two passes over the same notes would
 * record them twice. Returns how to give the turn back, or the process that has it.
 */
function takeTurn(home: string): (() => void) | number {
	const path = join(home, "curate.lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			// A machine that only ever curates, such as a container, has no `~/.know` until now.
			mkdirSync(home, { recursive: true });
			writeFileSync(path, String(process.pid), { flag: "wx" });
			return () => rmSync(path, { force: true });
		} catch (err) {
			if (!(err instanceof Error) || !("code" in err) || err.code !== "EEXIST") {
				throw new ConfigError(`Cannot write ${path}: ${err instanceof Error ? err.message : String(err)}. Check that ${home} exists and is writable.`);
			}
		}
		let holder = Number.NaN;
		try {
			holder = Number(readFileSync(path, "utf8").trim());
			// Signal 0 only asks whether the process is there.
			if (Number.isInteger(holder) && holder > 0) process.kill(holder, 0);
			else holder = Number.NaN;
		} catch {
			holder = Number.NaN;
		}
		if (!Number.isNaN(holder)) return holder;
		// Left behind by a process that is gone.
		rmSync(path, { force: true });
	}
	throw new ConfigError(`Cannot take ${path}: it keeps reappearing. Remove it if no \`know curate\` is running.`);
}

export interface PassOptions {
	/** The most notes to take. */
	limit: number;
	/** Notes earlier passes of this run left pending, by id: taken last, so that they do not hold up the others. */
	attempts: Map<string, number>;
	signal: AbortSignal;
	log(line: string): void;
}

/** Runs one pass as `curator`. Null when no note is pending. */
export async function runPass(ctx: Context, curator: Client, options: PassOptions): Promise<PassResult | null> {
	const { attempts, log } = options;
	// Read anew for each pass: what `--watch` was started with may have changed since.
	const { config, paths } = loadConfig({ cwd: ctx.cwd });
	const pending = await curator.request({ op: "note.list", status: "pending", limit: LIST_MAX });
	const notes: Note[] = pending
		.reverse()
		.sort((a, b) => (attempts.get(a.id) ?? 0) - (attempts.get(b.id) ?? 0))
		.slice(0, options.limit);
	if (notes.length === 0) return null;
	const instructions = curationInstructions(paths);
	const provider = config.inference.provider;
	const started = Date.now();
	// A note is never discarded for want of a type, so a pass that has none to promote to is not run
	// at all: a model given no choice discards good notes, and a resolution cannot be taken back.
	const types = (await curator.request({ op: "type.list" })).filter(type => type.name !== NOTE_TYPE);
	if (types.length === 0) {
		const result: PassResult = {
			started: new Date(started).toISOString(),
			took_ms: 0,
			provider,
			notes: notes.map(note => ({ id: note.id, outcome: "pending" as const, entries: [], reason: null })),
			problem: NO_TYPES,
			down: false,
			notices: [],
			report: "",
		};
		result.report = reportText(result);
		return result;
	}
	log(
		`Pass over ${count(notes.length, "note")}${pending.length > notes.length ? ` of ${pending.length} pending` : ""} with ${provider}, as ${curator.hello.principal.handle}${instructions.path === null ? "" : `, by the instructions in ${instructions.path}`}.`,
	);
	await curator.request({ op: "session.update", state: { status: "working", detail: `curating ${count(notes.length, "note")}` } });
	const pass: Pass = {
		curator,
		user: requireUser(ctx.loaded),
		inference: config.inference,
		home: paths.home,
		notes,
		instructions: instructions.text,
		signal: options.signal,
		notices: [],
		log,
	};
	const problem = await PROVIDERS[provider](pass).catch((err: unknown) => {
		// A lost connection is the caller's to deal with; anything else ends this pass and no more.
		if (err instanceof Unreachable) throw err;
		return stopped(err instanceof Error ? err.message : String(err));
	});
	const resolved = new Map((await curator.request({ op: "note.list", status: "resolved", limit: LIST_MAX })).map(note => [note.id, note.resolution]));
	const result: PassResult = {
		started: new Date(started).toISOString(),
		took_ms: Date.now() - started,
		provider,
		notes: notes.map(note => {
			const resolution = resolved.get(note.id) ?? null;
			return resolution === null
				? { id: note.id, outcome: "pending", entries: [], reason: null }
				: { id: note.id, outcome: resolution.outcome, entries: resolution.entries, reason: resolution.reason };
		}),
		problem: problem === null ? null : problem.message,
		down: problem !== null && problem.down,
		notices: pass.notices,
		report: "",
	};
	result.report = reportText(result);
	for (const note of result.notes) {
		if (note.outcome === "pending") attempts.set(note.id, (attempts.get(note.id) ?? 0) + 1);
		else attempts.delete(note.id);
	}
	await curator.request({ op: "session.update", state: { status: "idle" } });
	return result;
}

/** Tells the people of the instance something: a direct message from the curator, which also puts it on record in the activity. */
async function report(curator: Client, body: string, log: (line: string) => void): Promise<void> {
	const owner = curator.hello.principal.owner;
	if (owner === null) return;
	try {
		const channel = await curator.request({ op: "channel.direct", with: [owner] });
		await curator.request({ op: "channel.post", channel: channel.name, body });
	} catch (err) {
		if (err instanceof Unreachable) throw err;
		log(`The report could not be posted: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function resultText(result: PassResult): string {
	const lines = result.notes.map(note => {
		const what = note.outcome === "pending" ? "left pending" : `${note.outcome}${note.entries.length > 0 ? ` ${note.outcome === "merged" ? "into" : "to"} ${note.entries.join(", ")}` : ""}`;
		return `  ${note.id}  ${what}${note.reason === null ? "" : `\n      ${note.reason.replace(/\s+/g, " ")}`}`;
	});
	return [result.report, ...lines].join("\n");
}

/** What the people of the instance are told once curation has failed often enough that it is not going to right itself unnoticed. */
function failingReport(failing: Failing): string {
	const keeps = failing.down
		? "The curator keeps trying and starts a pass as soon as the service answers again."
		: "The curator keeps trying, but a pass that fails this way is unlikely to come right by itself.";
	return `${failingText(failing)}\nThe notes stay pending until it works again. ${keeps} \`know setup --check\` says the same, and \`know curate\` runs a pass here and shows what goes wrong.`;
}

/** Whether a pass is due, and when to look again if nothing changes before. */
function due(status: NoteStatus, curation: Config["curation"], notBefore: number, now: number): { now: boolean; next: number } {
	const next = now + RECHECK_MS;
	if (!curation.enabled || status.pending === 0) return { now: false, next };
	const maxWait = durationMs(curation.max_wait) ?? durationMs(DEFAULT_CURATION.max_wait) ?? 0;
	const oldEnough = status.oldest === null ? Number.POSITIVE_INFINITY : Date.parse(status.oldest) + maxWait;
	const at = Math.max(notBefore, status.pending >= curation.min_notes ? now : oldEnough);
	return at <= now ? { now: true, next } : { now: false, next: Math.min(next, at) };
}

/** What `--watch` carries from one connection to knowd to the next. */
interface Watch {
	/** The curator's id, once knowd gave it: a reconnect stays that principal. */
	principal: string | undefined;
	attempts: Map<string, number>;
	/** No pass starts before this: after one that resolved nothing, and while another process has the turn. */
	notBefore: number;
	/** Passes in a row that resolved nothing with nothing wrong: the model simply left the notes. */
	idle: number;
	/** The problem of the last pass that was reported, so that the same failure is not reported every time. */
	reported: string | null;
	/** That curation is failing, as the state file in `~/.know` has it; null while it works. */
	failing: Failing | null;
}

/** Follows the pending notes over one connection and runs the passes that fall due. Returns when the connection ends or `stopping` aborts. */
async function follow(ctx: Context, curator: Client, watch: Watch, stopping: AbortSignal, log: (line: string) => void): Promise<void> {
	let changed = Promise.withResolvers<"notes">();
	let status = await curator.request({ op: "note.watch" });
	curator.onNotes(next => {
		status = next;
		changed.resolve("notes");
	});
	// A pass must not go on writing to a connection that is gone.
	const lost = new AbortController();
	const ended = curator.ended.then(() => {
		lost.abort();
		return "ended" as const;
	});
	log(`Following the pending notes: ${status.pending} now${status.oldest === null ? "" : `, the oldest since ${when(status.oldest)}`}.`);
	while (!stopping.aborted && !lost.signal.aborted) {
		// Before the state is read: a change that arrives from here on wakes the wait below.
		changed = Promise.withResolvers<"notes">();
		const { config } = loadConfig({ cwd: ctx.cwd });
		const { curation } = config;
		// Nothing pending is nothing failing: notes resolved by hand end the failure as surely as
		// a pass that got through, and what the state file says is read by other commands.
		if (status.pending === 0 && watch.failing !== null) {
			watch.failing = null;
			const unwritten = writeFailing(ctx.loaded.paths.home, null);
			if (unwritten !== null) log(unwritten);
			log("No note is pending any more; curation is no longer reported as failing.");
		}
		const decision = due(status, curation, watch.notBefore, Date.now());
		if (!decision.now) {
			// While a pass is held off because the service could not be reached, ask whether it
			// answers again: an outage that ends should not cost the rest of the hold.
			const probe = watch.failing?.down === true && status.pending > 0 && watch.notBefore > Date.now() ? PROBES[config.inference.provider] : undefined;
			const until = probe === undefined ? decision.next : Math.min(decision.next, Date.now() + PROBE_EVERY_MS);
			const tick = new AbortController();
			const woke = await Promise.race([
				changed.promise,
				ended,
				pause(Math.max(0, until - Date.now()), AbortSignal.any([stopping, tick.signal])).then(
					() => "timer" as const,
					() => "stop" as const,
				),
			]);
			tick.abort();
			if (woke === "ended") return;
			if (woke === "timer" && probe !== undefined && (await probe(config.inference))) {
				log("The inference service answers again; a pass starts now.");
				watch.notBefore = 0;
			}
			continue;
		}
		const release = takeTurn(ctx.loaded.paths.home);
		if (typeof release === "number") {
			log(`Another curation pass is running here (process ${release}); looking again in a minute.`);
			watch.notBefore = Date.now() + RECHECK_MS;
			continue;
		}
		let result: PassResult | null;
		try {
			result = await runPass(ctx, curator, { limit: PASS_MAX, attempts: watch.attempts, signal: AbortSignal.any([stopping, lost.signal]), log });
		} finally {
			release();
		}
		if (stopping.aborted) return;
		if (result === null) {
			status = await curator.request({ op: "note.status" });
			continue;
		}
		const resolved = result.notes.filter(note => note.outcome !== "pending").length;
		log(result.report.replace(/\n/g, "\n  "));
		if (ctx.json) ctx.print(JSON.stringify(result));
		// What went wrong when nothing was resolved: said once, not after every pass it happens in.
		const problem = resolved > 0 ? null : (result.problem ?? "left pending");
		if (problem === null || problem !== watch.reported) await report(curator, result.report, log);
		watch.reported = problem;
		status = await curator.request({ op: "note.status" });
		// A pass that stopped with a problem and resolved nothing failed; one whose model simply
		// left the notes did not. That is the difference between waiting and backing off.
		const failed = resolved === 0 && result.problem !== null ? ({ message: result.problem, down: result.down } satisfies Problem) : null;
		const before = watch.failing;
		const failing = afterPass(before, failed, status.pending, new Date());
		// Told once, on the third failure in a row; the state file carries that over a restart.
		const tell = failing !== null && failing.passes >= FAILURES_TOLD && !failing.told ? failing : null;
		if (tell !== null) tell.told = true;
		watch.failing = failing;
		const unwritten = writeFailing(ctx.loaded.paths.home, failing);
		if (unwritten !== null) log(unwritten);
		if (tell !== null) {
			await report(curator, failingReport(tell), log);
		} else if (failing === null && before !== null) {
			log(`Curation works again, after ${count(before.passes, "failed pass", "failed passes")}.`);
			if (before.told) {
				await report(curator, `Curation works again: a pass got through, after ${count(before.passes, "failed pass", "failed passes")} since ${when(before.since)}. ${count(status.pending, "note")} pending.`, log);
			}
		}
		if (failing !== null && failing.down) {
			// Not a lack of progress: nothing on this machine is to be backed off from, the
			// service is away, so the hold stays short and the probe above cuts it short.
			watch.idle = 0;
			const hold = holdAfter(failing.passes, true);
			watch.notBefore = Date.now() + hold;
			log(`The inference service could not be reached; the next pass starts in ${took(hold)}, or as soon as it answers again.`);
		} else {
			watch.idle = resolved > 0 ? 0 : watch.idle + 1;
			if (watch.idle > 0) {
				const hold = holdAfter(watch.idle, false);
				watch.notBefore = Date.now() + hold;
				log(`Nothing was resolved; the next pass starts no sooner than in ${took(hold)}.`);
			}
		}
	}
}

async function watchNotes(ctx: Context): Promise<void> {
	const log = (line: string): void => {
		const at = new Date();
		const two = (n: number): string => String(n).padStart(2, "0");
		const stamped = `${when(at.toISOString())}:${two(at.getSeconds())} ${line}`;
		// With --json the passes are the output, one object per line; what is said about them goes beside it.
		if (ctx.json) ctx.note(stamped);
		else ctx.print(stamped);
	};
	const stopping = new AbortController();
	process.once("SIGINT", () => stopping.abort());
	process.once("SIGTERM", () => stopping.abort());
	// What an earlier run left behind: a curator that is restarted does not tell the people again.
	const watch: Watch = { principal: undefined, attempts: new Map(), notBefore: 0, idle: 0, reported: null, failing: readFailing(ctx.loaded.paths.home) };
	const { curation, inference } = ctx.config;
	log(
		`know curate --watch: as ${curation.agent} for user/${requireUser(ctx.loaded)}, with ${inference.provider}. A pass starts at ${count(curation.min_notes, "pending note")}, or when the oldest has waited ${curation.max_wait}${curation.enabled ? "" : "; but `curation.enabled` is false, so none starts until that changes"}.`,
	);
	let wait: number = RECONNECT_MS[0];
	while (!stopping.signal.aborted) {
		let curator: Client;
		try {
			curator = await connectCurator(ctx, watch.principal);
		} catch (err) {
			// knowd being away is what this outlasts; anything else is a setting to fix.
			if (!(err instanceof Unreachable)) throw err;
			log(`${err.message.split("\n")[0]} Trying again in ${took(wait)}.`);
			await pause(wait, stopping.signal).catch(() => {});
			wait = Math.min(RECONNECT_MS[1], wait * 2);
			continue;
		}
		wait = RECONNECT_MS[0];
		watch.principal = curator.hello.principal.id;
		log(`Connected to knowd at ${curator.url} as ${curator.hello.principal.handle}.`);
		try {
			await ensureCurator(ctx, curator, log);
			await follow(ctx, curator, watch, stopping.signal, log);
		} catch (err) {
			if (!(err instanceof Unreachable)) throw err;
		} finally {
			curator.close();
		}
		if (!stopping.signal.aborted) log("The connection to knowd was lost.");
	}
	log("Stopped.");
}

async function curate(ctx: Context, input: Input): Promise<void> {
	if (input.on("instructions")) {
		const instructions = curationInstructions(ctx.loaded.paths);
		ctx.show(instructions, () => instructions.text);
		return;
	}
	const limit = input.number("limit") ?? PASS_MAX;
	if (input.on("watch")) {
		if (input.number("limit") !== undefined) throw new UsageError(`--limit is for one pass by hand; a pass that --watch starts takes up to ${PASS_MAX} notes.`);
		await watchNotes(ctx);
		return;
	}
	if (limit < 1 || limit > LIST_MAX) throw new UsageError(`--limit is how many notes the pass takes, 1 to ${LIST_MAX}; got ${limit}.`);
	const log = (line: string): void => ctx.note(line);
	const release = takeTurn(ctx.loaded.paths.home);
	if (typeof release === "number") {
		throw new Error(`A curation pass is already running here (process ${release}), and two would record the same notes twice. Run this again when it is done.`);
	}
	const stopping = new AbortController();
	const interrupt = (): void => stopping.abort();
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	let curator: Client | null = null;
	try {
		curator = await connectCurator(ctx);
		await ensureCurator(ctx, curator, log);
		const result = await runPass(ctx, curator, { limit, attempts: new Map(), signal: stopping.signal, log });
		if (result === null) {
			// Nothing is pending, so nothing is failing: a state left from when the service was
			// away would otherwise go on being reported after the notes were resolved by hand.
			const unwritten = writeFailing(ctx.loaded.paths.home, null);
			if (unwritten !== null) log(unwritten);
			ctx.show(null, () => "No notes are pending.");
			return;
		}
		const resolved = result.notes.filter(note => note.outcome !== "pending").length;
		// A pass that resolved nothing has nothing to put on record: whoever ran it reads why right here.
		if (resolved > 0) await report(curator, result.report, log);
		// A pass by hand says as much about whether curation works as one `--watch` ran.
		const failed = resolved === 0 && result.problem !== null ? ({ message: result.problem, down: result.down } satisfies Problem) : null;
		const home = ctx.loaded.paths.home;
		const before = readFailing(home);
		if (failed !== null || before !== null) {
			const { pending } = await curator.request({ op: "note.status" });
			const unwritten = writeFailing(home, afterPass(before, failed, pending, new Date()));
			if (unwritten !== null) log(unwritten);
		}
		ctx.show(result, () => resultText(result));
		if (result.problem !== null) process.exitCode = 1;
	} finally {
		curator?.close();
		release();
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}

export const CURATE: readonly Command[] = [
	{
		path: ["curate"],
		summary: "Turn the pending notes into knowledge: one curation pass, or with --watch a pass whenever enough notes wait.",
		details: [
			"A pass has a model go through the pending notes, oldest first, and for each one promote it (record proper entries from it), merge it into an existing entry, or discard it, and then resolve it with the reason. What it does it does as the curator, an agent of its own (`curation.agent`, `know/curator` when not set) that works for you. The first run makes that agent a curator, which lets it read and resolve every note whatever its scope.",
			"Which model is `inference.provider`. `omp`: a headless session of the omp harness on this machine (`inference.command`), with its own model and the Know extension. `openai`: a service with an OpenAI-compatible chat-completions API and tool calling (`inference.url`, `inference.model`; the key in the environment variable `inference.key_env` names, or in the file `inference.key_file`); the agent loop then runs here. `know config --help` describes the keys.",
			`With --watch it stays up, follows the pending notes, and starts a pass once \`curation.min_notes\` are pending or the oldest has waited \`curation.max_wait\`. One pass runs at a time, of at most ${PASS_MAX} notes. It outlasts knowd being restarted, reads the configuration again before each decision, and says what each pass did on standard output (with --json: one object per pass, the rest on standard error).`,
			`A pass that got nowhere holds the next one off: fifteen minutes, doubling to six hours, when the model left the notes, but only a minute, doubling to half an hour, when the inference service could not be reached — and while it waits for that it asks the service whether it answers again, so an outage that ends starts a pass at once. After ${FAILURES_TOLD} failed passes in a row the curator tells you once what is wrong and how many notes wait; \`know setup --check\` and \`know notes\` say \`Curation is failing: …\` until a pass gets through.`,
			"After a pass the curator tells you what it did in a direct message (`know channels list --direct`): how many notes it promoted, merged and discarded, and the ids of the entries. `know notes --resolved` shows each note with what became of it and why. A note the model could not decide stays pending.",
			"The instructions the model is given are built in; `know curate --instructions` prints them. An ingestion called `curate` (`know ingest new curate --global`, or the project's) replaces them whole.",
		].join("\n\n"),
		flags: [
			{ name: "watch", kind: "boolean", description: "Stay up and run a pass whenever one is due, until interrupted." },
			{ name: "limit", kind: "integer", value: "n", description: `Without --watch: the most notes to take, oldest first; ${PASS_MAX} when not given.` },
			{ name: "instructions", kind: "boolean", description: "Print the curation instructions in effect here, and do nothing else." },
		],
		run: curate,
	},
];
