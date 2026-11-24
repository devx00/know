#!/usr/bin/env bun
/**
 * `know`: the command line of the Know knowledge base.
 *
 * Exit codes: 0 done; 1 the command line was wrong or knowd refused the request (message on
 * standard error); 2 knowd cannot be reached.
 */
import { commandHelp, isLeadingFlag, parseInput } from "./args.ts";
import { Unreachable } from "./client.ts";
import { findCommand, helpFor } from "./commands/index.ts";
import { createContext } from "./context.ts";

async function main(argv: readonly string[]): Promise<void> {
	// Global flags may come before the command's name: `know --json search ...`.
	const split = argv.findIndex(word => !isLeadingFlag(word));
	const lead = split === -1 ? argv : argv.slice(0, split);
	const words = split === -1 ? [] : argv.slice(split);
	if (words.length === 0) {
		process.stdout.write(`${helpFor([])}\n`);
		return;
	}
	const found = findCommand(words);
	if ("group" in found) {
		process.stdout.write(`${helpFor([found.group])}\n`);
		return;
	}
	const { command } = found;
	const input = await parseInput(command, [...lead, ...found.rest]);
	if (input.on("help")) {
		process.stdout.write(`${commandHelp(command)}\n`);
		return;
	}
	const { ctx, close } = createContext({ cwd: process.cwd(), json: input.on("json"), yes: input.on("yes"), help: helpFor });
	try {
		await command.run(ctx, input);
	} finally {
		close();
	}
}

try {
	await main(process.argv.slice(2));
} catch (err) {
	process.stderr.write(`${err instanceof Unreachable ? "" : "know: "}${err instanceof Error ? err.message : String(err)}\n`);
	// The code is set rather than the process ended, so that output already written is flushed.
	process.exitCode = err instanceof Unreachable ? 2 : 1;
}
