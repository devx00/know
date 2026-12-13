// The check scripts of this directory that need one knowd and nothing else: tasks, update and
// workers. Each is run against a daemon this suite boots, and says what it counted itself.
// Run with `bun daemon/test/run.mjs checks`.
//
// `desk.check.ts` is not among them: it needs four daemons each with a real `know-link` endpoint
// on the local network, and the built binary, so it is run by hand after `cargo build --release`
// in `link/` (its own header says how).
import { spawn } from "node:child_process";
import { join } from "node:path";
import { instances, ROOT, stopAll } from "../harness/lib.mjs";

const SCRIPTS = ["tasks", "update", "workers"];
const { list } = await instances(["solo"]);
const [A] = list;
const failed = [];
for (const name of SCRIPTS) {
	console.log(`── ${name}.check.ts`);
	const code = await new Promise(resolve => {
		const proc = spawn(process.execPath, [join(ROOT, "daemon/test", `${name}.check.ts`)], {
			cwd: ROOT,
			env: { ...process.env, KNOWD: `ws://127.0.0.1:${A.port}/ws` },
			stdio: "inherit",
		});
		proc.on("exit", code => resolve(code ?? 1));
	});
	if (code !== 0) failed.push(name);
}
await stopAll(list);
console.log(`\n${SCRIPTS.length - failed.length} of ${SCRIPTS.length} check scripts passed${failed.length === 0 ? "" : `; failed: ${failed.join(", ")}`}.`);
process.exit(failed.length === 0 ? 0 : 1);
