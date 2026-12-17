import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OFFICIAL_REPO, TARGETS } from "../cli/src/update/release.ts";

const root = await mkdtemp(join(tmpdir(), "know-updater-e2e-"));
const home = join(root, "home");
const bin = join(home, ".local", "bin");
const installed = join(bin, "know");
const original = join(root, "know-0.1.0");
const replacement = join(root, "know-0.2.0");
const previous = `${installed}.previous`;
const tag = "v0.2.0";
const target = `${process.platform}-${process.arch}`;
assert.ok(TARGETS.some(t => t === target), "Use a supported Linux or macOS host.");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const old = { tag_name: "v0.1.0", draft: false, prerelease: false };
const next = { tag_name: tag, draft: false, prerelease: false };
let release = next;
let fault: "none" | "signature" | "digest" = "none";
let count = 0;
let assets = 0;

async function build(version: string, outfile: string) {
	const child = Bun.spawn([process.execPath, "build", "--compile",
		"--define", `KNOW_VERSION=${JSON.stringify(version)}`,
		"--define", `KNOW_RELEASE_KEY=${JSON.stringify(publicPem)}`,
		"cli/test/fixtures/update-entry.ts", "--outfile", outfile,
	], { stdout: "ignore", stderr: "inherit" });
	assert.equal(await child.exited, 0, `fixture compile ${version}`);
}

try {
	await mkdir(bin, { recursive: true, mode: 0o700 });
	await build("0.1.0", original);
	await build("0.2.0", replacement);
	const size = (await stat(replacement)).size;
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(replacement)) hash.update(chunk);
	const digest = hash.digest("hex");
	const manifest = (sha256: string) => Buffer.from(JSON.stringify({
		schema: 1, repo: OFFICIAL_REPO, tag,
		assets: Object.fromEntries(TARGETS.map(t => [t, { name: `know-${t}`, bytes: size, sha256 }])),
	}));
	const good = manifest(digest);
	const badDigest = manifest("0".repeat(64));
	const goodSignature = sign(null, good, privateKey);
	const badDigestSignature = sign(null, badDigest, privateKey);
	const base = `/github.com/${OFFICIAL_REPO}/releases/download/${tag}`;
	const srv = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			if (path === `/api.github.com/repos/${OFFICIAL_REPO}/releases/latest`) {
				count++; return Response.json(release);
			}
			if (path === `${base}/know-manifest.json`) return new Response(fault === "digest" ? badDigest : good);
			if (path === `${base}/know-manifest.sig`) {
				return new Response(fault === "signature" ? Buffer.alloc(64) : fault === "digest" ? badDigestSignature : goodSignature);
			}
			if (path === `${base}/know-${target}`) {
				assets++;
				return new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/fixture" } });
			}
			if (path === "/release-assets.githubusercontent.com/fixture") return new Response(Bun.file(replacement));
			return new Response("Unknown fixture route", { status: 404 });
		},
	});
	try {
		const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), BUN_OPTIONS: "", KNOW_TEST_RELEASE_SERVER: srv.url.href };
		async function invoke(argv: string[], executable = installed, expected = 0) {
			const p = Bun.spawn([executable, ...argv], { env, cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
			assert.equal(code, expected, `${argv.join(" ")}: ${stderr}`);
			return { stdout, stderr };
		}
		const version = async (binary = installed) => JSON.parse((await invoke(["version", "--json"], binary)).stdout).version;
		const status = async () => JSON.parse((await invoke(["update", "--status", "--json"])).stdout);
		await symlink(original, installed);
		assert.match((await invoke(["update", "--enable-auto"], installed, 1)).stderr, /standalone binary|non-symlink/);
		assert.equal((await status()).managed, false);
		await unlink(installed);
		await copyFile(original, installed);
		const fresh = await status();
		assert.equal(fresh.managed, true);
		assert.equal(fresh.autoUpdate, false);
		assert.equal(fresh.attempt, null);
		assert.equal(count, 0, "status does not fetch metadata");
		assert.match((await invoke(["update", "--status", "--check"], installed, 1)).stderr, /only one update option/);

		await invoke(["--internal-auto-update"]);
		assert.equal(count, 0, "auto-update is opt-in");
		assert.match((await invoke(["update", "--check"])).stdout, /v0\.2\.0 is available/);
		assert.equal(await version(), "0.1.0");
		assert.equal(assets, 0, "check does not download the binary");
		assert.equal((await status()).attempt, null, "check-only is not an install attempt");

		fault = "signature";
		assert.match((await invoke(["update"], installed, 1)).stderr, /Invalid release manifest signature/);
		assert.equal(assets, 0, "bad signature stops before binary download");
		const rejected = await status();
		assert.equal(rejected.attempt.outcome, "failed");
		assert.equal(rejected.attempt.mode, "manual");
		assert.equal(rejected.attempt.release, "v0.2.0");
		assert.match(rejected.attempt.error, /Invalid release manifest signature/);
		fault = "digest";
		assert.match((await invoke(["update"], installed, 1)).stderr, /does not match the signed manifest/);
		assert.equal(await version(), "0.1.0");
		await assert.rejects(stat(previous), { code: "ENOENT" });
		await invoke(["update", "--enable-auto"]);
		await writeFile(`${installed}.update-checked`, "0", { mode: 0o600 });
		await invoke(["--internal-auto-update"], installed, 1);
		const backgroundFailure = await status();
		assert.equal(backgroundFailure.autoUpdate, true);
		assert.equal(backgroundFailure.attempt.mode, "automatic");
		assert.equal(backgroundFailure.attempt.outcome, "failed");
		assert.match(backgroundFailure.attempt.error, /does not match the signed manifest/);
		assert.equal(await version(), "0.1.0");
		fault = "none";
		await writeFile(`${installed}.update-checked`, "0", { mode: 0o600 });

		// Linux's util-linux script supplies a real terminal to the foreground command so
		// we can verify the normal CLI actually launches its detached auto-update worker.
		const pty = process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;
		if (pty) {
			const p = Bun.spawn(["script", "-qec", "./.local/bin/know open --print", "/dev/null"], { env, cwd: home, stdout: "pipe", stderr: "inherit" });
			const terminalOutput = await new Response(p.stdout).text();
			assert.equal(await p.exited, 0);
			const deadline = Date.now() + 15_000;
			let observed = await status();
			while ((observed.attempt?.outcome !== "installed" || observed.lockPresent) && Date.now() < deadline) {
				await Bun.sleep(100);
				observed = await status();
			}
			assert.equal(observed.attempt?.outcome, "installed", `interactive CLI did not update (metadata requests: ${count}, asset requests: ${assets}, tty output: ${terminalOutput.trim()})`);
			console.log("Verified the foreground CLI launched its background updater.");
		} else {
			await invoke(["--internal-auto-update"]);
			console.log("Verified the auto worker directly (no supported PTY launcher on this host).");
		}

		assert.equal(await version(), "0.2.0");
		assert.equal(await version(previous), "0.1.0");
		const applied = await status();
		assert.equal(applied.version, "0.2.0");
		assert.equal(applied.previousAvailable, true);
		assert.equal(applied.attempt.mode, "automatic");
		assert.equal(applied.attempt.outcome, "installed");
		assert.equal(applied.attempt.release, "v0.2.0");
		assert.equal(applied.attempt.error, null);
		const before = count;
		await invoke(["--internal-auto-update"]);
		assert.equal(count, before, "check is suppressed for 24 hours");
		assert.ok(Number(await readFile(`${installed}.update-checked`, "utf8")) > 0);

		release = old;
		assert.match((await invoke(["update"])).stdout, /up to date/);
		assert.equal(await version(), "0.2.0", "downgrades are rejected");
		assert.equal((await status()).attempt.outcome, "up-to-date");
		const statusFile = `${installed}.update-status.json`;
		await writeFile(statusFile, "not JSON");
		assert.match((await status()).recordError, /Could not read/);
		assert.equal(await readFile(statusFile, "utf8"), "not JSON", "status is read-only");
		console.log("PASS: check-only, opt-in, safe install, rollback copy, daily cap, bad signature/hash, no downgrade, symlink refusal, and offline status.");
	} finally { srv.stop(true); }
} finally { await rm(root, { recursive: true, force: true }); }
