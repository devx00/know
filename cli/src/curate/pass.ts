/** What one curation pass is, whatever does the thinking: the notes, the instructions, and the curator's connection. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, isRecord } from "@know/config";
import type { Note } from "@know/protocol";
import type { Client } from "../client.ts";
import { count, when } from "../format.ts";

export interface Pass {
	/** The connection of the curator principal: what the pass reads and writes, it does as this agent. */
	curator: Client;
	/** The person the curator works for: `user.name`. */
	user: string;
	inference: Config["inference"];
	/** The global directory, `~/.know`. */
	home: string;
	/** The pending notes of this pass, oldest first. */
	notes: readonly Note[];
	instructions: string;
	/** Aborted when the pass is to stop where it is: an interrupt, or the connection to knowd was lost. */
	signal: AbortSignal;
	/**
	 * What the pass has to tell the person besides what became of the notes, each line once:
	 * {@link noticeOnce} adds them and the report ends with them.
	 */
	notices: string[];
	log(line: string): void;
}

/** Adds a line the person is told at the end of the pass, unless the pass has said it already. */
export function noticeOnce(pass: Pass, line: string): void {
	if (!pass.notices.includes(line)) pass.notices.push(line);
}

/** Why a pass stopped before it was done. */
export interface Problem {
	message: string;
	/**
	 * The service that does the thinking could not be reached at all. Nothing here is misconfigured
	 * and nothing is to be backed off from: the pass works again as soon as the service answers.
	 */
	down: boolean;
}

/** A pass that stopped for something other than an unreachable service: a setting to fix, or a model that would not finish. */
export function stopped(message: string): Problem {
	return { message, down: false };
}

/**
 * Has a model work through the pass. Resolves when it is done, with null, or with why it stopped
 * before it was: the notes it did not get to stay pending, and the next pass takes them.
 */
export type Provider = (pass: Pass) => Promise<Problem | null>;

/** Failed passes in a row before the people of the instance are told that curation is not working, and `know setup --check` calls it a problem rather than a warning. */
export const FAILURES_TOLD = 3;

/**
 * That curation is not working, kept beside `curate.lock` in `~/.know` so that `know setup --check`
 * and `know notes` can say so: `--watch` is a process of its own, and until this was written down
 * a curator that failed every pass for days looked exactly like one with nothing to do.
 */
export interface Failing {
	/** Why the last pass failed, as the pass put it. */
	cause: string;
	/** Whether that was the inference service being unreachable. */
	down: boolean;
	/** When the first pass of this run of failures ran. */
	since: string;
	/** Failed passes in a row. */
	passes: number;
	/** Notes pending when the last of them failed. */
	pending: number;
	/** Whether the people of the instance have been told; they are told once, not after every pass. */
	told: boolean;
}

const FAILING_FILE = "curate-failing.json";

/** The failing state, or null when curation is not failing or nothing readable was left behind. */
export function readFailing(home: string): Failing | null {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(join(home, FAILING_FILE), "utf8"));
	} catch {
		return null;
	}
	if (!isRecord(raw)) return null;
	const { cause, since, passes, pending } = raw;
	if (typeof cause !== "string" || typeof since !== "string" || typeof passes !== "number" || typeof pending !== "number") return null;
	return { cause, down: raw.down === true, since, passes, pending, told: raw.told === true };
}

/** Writes the failing state, or removes it when curation works again. Returns why it could not be, which is no reason to stop curating. */
export function writeFailing(home: string, failing: Failing | null): string | null {
	const path = join(home, FAILING_FILE);
	try {
		if (failing === null) rmSync(path, { force: true });
		else {
			mkdirSync(home, { recursive: true });
			writeFileSync(path, `${JSON.stringify(failing, null, "\t")}\n`);
		}
		return null;
	} catch (err) {
		return `${path} could not be ${failing === null ? "removed" : "written"}: ${err instanceof Error ? err.message : String(err)}`;
	}
}

/** The failing state after a pass: `failure` is null when the pass did not fail, which ends the run of failures. */
export function afterPass(before: Failing | null, failure: Problem | null, pending: number, at: Date): Failing | null {
	if (failure === null) return null;
	return {
		cause: failure.message,
		down: failure.down,
		since: before?.since ?? at.toISOString(),
		passes: (before?.passes ?? 0) + 1,
		pending,
		told: before?.told ?? false,
	};
}

/** The one line that says curation is failing, wherever that is shown. */
export function failingText(failing: Failing): string {
	return `Curation is failing: ${failing.cause}. ${count(failing.passes, "pass", "passes")} in a row since ${when(failing.since)}, ${count(failing.pending, "note")} pending.`;
}

/** A note as the model is given it. */
export function noteBrief(note: Note): string {
	const lines = [
		`### Note ${note.id}`,
		`Written by ${note.created_by.handle} at ${note.created_at}. Scope: ${note.scope.join(", ")}. Filed under: ${note.topic}.`,
		note.about.length === 0 ? "About: no entries named." : `About the entries: ${note.about.join(", ")}`,
	];
	if (note.context !== null) lines.push(`What its writer was doing: ${note.context}`);
	// Fenced, so that where the note's own words end cannot be mistaken.
	lines.push("Its text:", "~~~", note.text.trim(), "~~~");
	return lines.join("\n");
}

/** `2m 5s`, `45s`. */
export function took(ms: number): string {
	const seconds = Math.round(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	if (signal.aborted) {
		reject(new Error("interrupted"));
		return promise;
	}
	const stop = (): void => {
		clearTimeout(timer);
		reject(new Error("interrupted"));
	};
	const timer = setTimeout(() => {
		signal.removeEventListener("abort", stop);
		resolve();
	}, ms);
	signal.addEventListener("abort", stop, { once: true });
	return promise;
}
