#!/usr/bin/env bun
/**
 * `know`: the command line of the Know knowledge base.
 *
 * Exit codes: 0 done; 1 the command line was wrong or knowd refused the request (message on
 * standard error); 2 knowd cannot be reached.
 */
import { commandLine, parseInput } from "./args.ts";
import { Unreachable } from "./client.ts";
import { findCommand, helpFor } from "./commands/index.ts";
import { createContext } from "./context.ts";
import { autoExecutable, installUpdate } from "./update/install.ts";
import { homedir } from "node:os";
import { spawn } from "node:child_process";

async function main(argv: readonly string[]): Promise<void> {
	// Global flags may come before the command's name: `know --json search ...`.
	const { lead, words } = commandLine(argv, process.env.BUN_OPTIONS);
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
		process.stdout.write(`${helpFor(command.path)}\n`);
		return;
	}
	const { ctx, close } = createContext({ cwd: process.cwd(), json: input.on("json"), yes: input.on("yes"), help: helpFor });
	try {
		await command.run(ctx, input);
		if (ctx.interactive && !ctx.json && !["update", "version", "help"].includes(command.path[0] ?? "")) {
			const target = autoExecutable();
			if (target) {
				try {
					const worker = spawn(target, ["--internal-auto-update"], { cwd: homedir(), stdio: "ignore", detached: true });
					worker.on("error", () => {});
					worker.unref();
				}
				catch { /* Updating should never break the command that just ran. */ }
			}
		}
	} finally {
		close();
	}
}

try {
	const argv = process.argv.slice(2);
	if (argv.length === 1 && argv[0] === "--internal-auto-update") await installUpdate(true);
	else await main(argv);
} catch (err) {
	process.stderr.write(`${err instanceof Unreachable ? "" : "know: "}${err instanceof Error ? err.message : String(err)}\n`);
	// The code is set rather than the process ended, so that output already written is flushed.
	process.exitCode = err instanceof Unreachable ? 2 : 1;
}
