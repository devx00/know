#!/usr/bin/env bun
/**
 * `know setup` on a machine that is not this one: to try the wizard by hand and to record a
 * run of it. The home directory, the checkout and the programs it would start are the fake
 * machine of `fake-host.ts`, kept under <root>; knowd is a real one, at KNOW_URL.
 *
 *   KNOW_URL=ws://127.0.0.1:7642/ws bun cli/test/setup-sandbox.ts <root> [arguments of `know setup`]
 *
 * A new <root> is a machine with knowd up and nothing else set up; `SANDBOX_LINK=announcing`
 * or `oldest` starts it with that older build of `know-link` installed. What the wizard would
 * have run is in <root>/commands.log, and the next run finds the machine as this one left it.
 */
import { join, resolve } from "node:path";
import { parseInput } from "../src/args.ts";
import { helpFor } from "../src/commands/index.ts";
import { runSetup, SETUP } from "../src/commands/setup.ts";
import { createContext } from "../src/context.ts";
import { systemHost } from "../src/setup/host.ts";
import { fakeHost, LINK_HELP } from "./fake-host.ts";

const [root, ...words] = process.argv.slice(2);
const command = SETUP[0];
if (root === undefined || root.startsWith("-") || command === undefined) {
	process.stderr.write("Usage: setup-sandbox.ts <root> [arguments of `know setup`]\n");
	process.exit(1);
}
// Before anything reads the configuration: the fake machine's, never this one's.
process.env.KNOW_HOME = join(resolve(root), "home", ".know");
const start = process.env.SANDBOX_LINK;
const linkHelp = start === "announcing" || start === "oldest" ? LINK_HELP[start] : null;
// The working directory too: a `.know` above this one would be read as a project's.
const cwd = resolve(root);
const real = systemHost({ cwd });
const fake = fakeHost({ root, machine: { linkHelp }, env: process.env, knowd: real.knowd, unhealthy: real.unhealthy });
try {
	const input = await parseInput(command, words);
	const { ctx, close } = createContext({ cwd, json: input.on("json"), yes: input.on("yes"), help: helpFor });
	try {
		await runSetup(ctx, input, fake.host);
	} finally {
		close();
	}
} catch (err) {
	process.stderr.write(`know: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exitCode = 1;
}
