// The check scripts of this directory that need one knowd and nothing else: tasks, update and
// workers. Each is run against a daemon of its own, because each connects as a person of its own
// and an instance belongs to one person; each says what it counted itself.
// Run with `bun daemon/test/run.mjs checks`.
//
// `desk.check.ts` is not among them: it needs four daemons each with a real `know-link` endpoint
// on the local network, and the built binary, so it is run by hand after `cargo build --release`
// in `link/` (its own header says how).
import { spawn } from "node:child_process";
import { join } from "node:path";
import { instances, ROOT, stopAll } from "../harness/lib.mjs";

const SCRIPTS = ["tasks", "update", "workers"];
const { list } = await instances(SCRIPTS);
const failed = [];
for (const [i, name] of SCRIPTS.entries()) {
	console.log(`── ${name}.check.ts`);
	const code = await new Promise(resolve => {
		const proc = spawn(process.execPath, [join(ROOT, "daemon/test", `${name}.check.ts`)], {
			cwd: ROOT,
			env: { ...process.env, KNOWD: `ws://127.0.0.1:${list[i].port}/ws` },
			stdio: "inherit",
		});
		proc.on("exit", code => resolve(code ?? 1));
	});
	if (code !== 0) failed.push(name);
}
await stopAll(list);
console.log(`\n${SCRIPTS.length - failed.length} of ${SCRIPTS.length} check scripts passed${failed.length === 0 ? "" : `; failed: ${failed.join(", ")}`}.`);
process.exit(failed.length === 0 ? 0 : 1);
