// A real `know-link` process per instance, for running the tests over the actual transport.
import { execFileSync, spawn } from "node:child_process";
import { openSync } from "node:fs";

export class RealLink {
	constructor({ bin, home, knowd, bind, name, log }) {
		Object.assign(this, { bin, home, knowd, bind, log });
		execFileSync(bin, ["--home", home, "name", name]);
		this.id = execFileSync(bin, ["--home", home, "id"]).toString().trim();
		this.proc = null;
	}

	/** Starts the endpoint and waits until it says it is attached to knowd. */
	async start() {
		const out = openSync(this.log, "a");
		// Loopback and LAN only, which is the endpoint's default: the run depends on nothing outside this machine.
		this.proc = spawn(this.bin, ["--home", this.home, "run", "--knowd", this.knowd, "--bind", this.bind], { stdio: ["ignore", out, out] });
		for (let i = 0; i < 100; i++) {
			await new Promise(r => setTimeout(r, 100));
			try {
				if (this.status().knowd.state === "attached") return;
			} catch {}
		}
		throw new Error(`know-link in ${this.home} did not attach to ${this.knowd}; see ${this.log}`);
	}

	async stop() {
		const proc = this.proc;
		if (!proc) return;
		this.proc = null;
		const gone = new Promise(r => proc.once("exit", r));
		proc.kill("SIGTERM");
		await gone;
	}

	status() {
		return JSON.parse(execFileSync(this.bin, ["--home", this.home, "status", "--json"], { stdio: ["ignore", "pipe", "ignore"] }).toString());
	}

	/** The peer `id` as the running endpoint lists it, i.e. as knowd told it last; undefined when it is not listed. */
	peer(id) {
		return this.status().peers.find(p => p.id === id);
	}
}
