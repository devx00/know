/**
 * How `know` reads its command line, in particular that `BUN_OPTIONS` cannot reach it.
 *
 *   bun test cli/test/args.test.ts
 */
import { describe, expect, test } from "bun:test";
import { commandLine, parseInput } from "../src/args.ts";
import { findCommand } from "../src/commands/index.ts";

const PRELOAD = "--preload=/tmp/omp/_omp_preload.cjs";

/** The command a line resolves to, as `main` resolves it. */
function resolve(argv: readonly string[], bunOptions?: string): { path: readonly string[]; lead: readonly string[]; rest: readonly string[] } {
	const { lead, words } = commandLine(argv, bunOptions);
	const found = findCommand(words);
	if ("group" in found) throw new Error(`a group: ${found.group}`);
	return { path: found.command.path, lead, rest: found.rest };
}

describe("commandLine", () => {
	test("reads a plain line", () => {
		const { path, lead, rest } = resolve(["--json", "search", "cli"]);
		expect(path).toEqual(["search"]);
		expect(lead).toEqual(["--json"]);
		expect(rest).toEqual(["cli"]);
	});

	test("the command resolves when bun leaves BUN_OPTIONS in argv", () => {
		expect(resolve([PRELOAD, "search", "cli"], PRELOAD).path).toEqual(["search"]);
		expect(resolve([PRELOAD, "--json", "search", "cli"], PRELOAD).lead).toEqual(["--json"]);
		// The space form arrives as two words, the first with bun's separating space still on it.
		const spaced = "--preload /tmp/pre.ts";
		expect(resolve(["--preload ", "/tmp/pre.ts", "status"], spaced).path).toEqual(["status"]);
	});

	test("keeps the same word when the user types it too", () => {
		const { path, rest } = resolve([PRELOAD, "search", PRELOAD], PRELOAD);
		expect(path).toEqual(["search"]);
		expect(rest).toEqual([PRELOAD]);
	});

	test("keeps a word the user types that BUN_OPTIONS did not contribute", () => {
		expect(commandLine(["status"], PRELOAD).words).toEqual(["status"]);
		expect(commandLine(["--loader=x", "status"], PRELOAD).words).toEqual(["--loader=x", "status"]);
		expect(commandLine([PRELOAD, "status"], undefined).words).toEqual([PRELOAD, "status"]);
		expect(commandLine([PRELOAD, "status"], "   ").words).toEqual([PRELOAD, "status"]);
	});

	test("reads BUN_OPTIONS the way a shell words it", () => {
		expect(commandLine(["--preload", "/tmp/a b.ts", "status"], '--preload "/tmp/a b.ts"').words).toEqual(["status"]);
		expect(commandLine(["--preload", "/tmp/a b.ts", "status"], "--preload '/tmp/a b.ts'").words).toEqual(["status"]);
		expect(commandLine(["--preload", "/tmp/a b.ts", "status"], "--preload /tmp/a\\ b.ts").words).toEqual(["status"]);
	});
});

describe("know --version", () => {
	/** What `main` runs for `argv`, and the flags it reads from the line. */
	async function run(argv: readonly string[]): Promise<{ path: readonly string[]; json: boolean; version: number | undefined }> {
		const { lead, words } = commandLine(argv);
		const found = findCommand(words);
		if ("group" in found) throw new Error(`a group: ${found.group}`);
		const input = await parseInput(found.command, [...lead, ...found.rest]);
		return { path: found.command.path, json: input.on("json"), version: input.number("version") };
	}

	test("in the command's place it is `know version`, with the global flags on either side", async () => {
		expect(await run(["--version"])).toMatchObject({ path: ["version"], json: false });
		expect(await run(["--json", "--version"])).toMatchObject({ path: ["version"], json: true });
		expect(await run(["--version", "--json"])).toMatchObject({ path: ["version"], json: true });
	});

	test("after a command's name it is still that command's own flag", async () => {
		expect(await run(["types", "show", "decision", "--version", "1"])).toMatchObject({ path: ["types", "show"], version: 1 });
	});
});

describe("know tasks area", () => {
	const found = findCommand(["tasks", "area"]);
	if ("group" in found) throw new Error(`a group: ${found.group}`);
	const { command } = found;

	test("takes every label after the task as the new list", async () => {
		const input = await parseInput(command, ["4f2a9c", "daemon/peers", "protocol"]);
		expect(input.rest).toEqual(["daemon/peers", "protocol"]);
	});

	test("no labels at all is the list the task is to have, not a line that is missing one", async () => {
		const input = await parseInput(command, ["4f2a9c"]);
		expect(input.rest).toEqual([]);
	});
});

describe("know replicas replay", () => {
	function replay(words: readonly string[]) {
		const found = findCommand(["replicas", "replay", ...words]);
		if ("group" in found) throw new Error(`a group: ${found.group}`);
		return found;
	}

	test("is a command of its own, taking the subscription as <id>", async () => {
		const { command, rest } = replay(["4f2a"]);
		expect(command.path).toEqual(["replicas", "replay"]);
		expect((await parseInput(command, rest)).arg("id")).toBe("4f2a");
	});

	test("without a subscription it is refused before knowd is asked", async () => {
		const { command } = replay([]);
		await expect(parseInput(command, [])).rejects.toThrow("<id> is missing");
	});
});
