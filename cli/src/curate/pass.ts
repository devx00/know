/** What one curation pass is, whatever does the thinking: the notes, the instructions, and the curator's connection. */
import type { Config } from "@know/config";
import type { Note } from "@know/protocol";
import type { Client } from "../client.ts";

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
	log(line: string): void;
}

/**
 * Has a model work through the pass. Resolves when it is done, with null, or with why it stopped
 * before it was: the notes it did not get to stay pending, and the next pass takes them.
 */
export type Provider = (pass: Pass) => Promise<string | null>;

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
