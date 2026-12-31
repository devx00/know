import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readdirSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceBinary } from "../src/update/install.ts";
import { takeLock, updating } from "../src/update/lock.ts";
import { authenticate, newer, OFFICIAL_REPO, TARGETS, verifyAsset } from "../src/update/release.ts";

test("stable versions compare numerically and reject prereleases or path-like tags", () => {
	expect(newer("v0.10.0", "0.9.0")).toBe(true);
	expect(newer("v0.9.0", "0.9.0")).toBe(false);
	expect(newer("v0.8.0", "0.9.0")).toBe(false);
	for (const tag of ["v0.9.1-rc1", "v00.9.0", "../v0.9.1", "v0.9.1\n"]) expect(() => newer(tag, "0.9.0")).toThrow();
});

test("only a valid official, same-tag manifest and matching binary are accepted", () => {
	const keys = generateKeyPairSync("ed25519");
	const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
	const contents = Buffer.from("known good binary");
	const sha256 = createHash("sha256").update(contents).digest("hex");
	const assets = Object.fromEntries(TARGETS.map(target => [target, { name: `know-${target}`, bytes: contents.byteLength, sha256 }]));
	const make = (repo = OFFICIAL_REPO) => Buffer.from(JSON.stringify({ schema: 1, repo, tag: "v0.2.0", assets }));
	const raw = make();
	const sig = sign(null, raw, keys.privateKey);
	const verified = authenticate(raw, sig, publicKey, "v0.2.0");
	verifyAsset(contents, verified.assets["linux-x64"]);
	expect(() => verifyAsset(Buffer.alloc(contents.byteLength), verified.assets["linux-x64"])).toThrow();
	expect(() => authenticate(raw, sig, publicKey, "v0.2.1")).toThrow();
	expect(() => authenticate(make("fork/know"), sig, publicKey, "v0.2.0")).toThrow();
	const fork = make("fork/know");
	expect(() => authenticate(fork, sign(null, fork, keys.privateKey), publicKey, "v0.2.0")).toThrow();
});

test("a replacement keeps the previous executable with its contents", async () => {
	const dir = await mkdtemp(join(tmpdir(), "know-update-test-"));
	try {
		const target = join(dir, "know");
		await writeFile(target, "old", { mode: 0o755 });
		await replaceBinary(target, Buffer.from("new"));
		expect(await readFile(target, "utf8")).toBe("new");
		expect(await readFile(`${target}.previous`, "utf8")).toBe("old");
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test("one update holds the lock at a time, and it is free once its holder gives it back or is killed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "know-lock-test-"));
	const target = join(dir, "know");
	const lock = `${target}.update-lock`;
	// Another process holds the lock, as an update running in the background does, until it is killed.
	const holder = Bun.spawn([process.execPath, "-e", [
		`import { takeLock } from ${JSON.stringify(join(import.meta.dir, "../src/update/lock.ts"))};`,
		`const unlock = takeLock(${JSON.stringify(target)});`,
		`console.log("held");`,
		`await Bun.stdin.text();`,
		`unlock();`,
	].join("\n")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
	try {
		const first = await holder.stdout.getReader().read();
		expect(new TextDecoder().decode(first.value).trim()).toBe("held");
		expect(updating(target)).toBe(true);
		expect(() => takeLock(target)).toThrow("Another update is running.");
		holder.kill("SIGKILL");
		await holder.exited;
		expect(updating(target)).toBe(false);

		const unlock = takeLock(target);
		expect(updating(target)).toBe(true);
		unlock();
		expect(updating(target)).toBe(false);
		// The file stays, readable by nobody else, and nothing appears beside it.
		await chmod(lock, 0o644);
		takeLock(target)();
		expect(readdirSync(dir)).toEqual(["know.update-lock"]);
		expect((await stat(lock)).mode & 0o777).toBe(0o600);
	} finally {
		holder.kill();
		await rm(dir, { recursive: true, force: true });
	}
});

test("a symlink where the update lock goes is refused, and what it points to is left alone", async () => {
	const dir = await mkdtemp(join(tmpdir(), "know-lock-test-"));
	try {
		const target = join(dir, "know");
		const elsewhere = join(dir, "elsewhere");
		await writeFile(elsewhere, "not a lock", { mode: 0o644 });
		await symlink(elsewhere, `${target}.update-lock`);
		expect(() => takeLock(target)).toThrow("is not an update lock");
		expect((await stat(elsewhere)).mode & 0o777).toBe(0o644);
		expect(await readFile(elsewhere, "utf8")).toBe("not a lock");
	} finally { await rm(dir, { recursive: true, force: true }); }
});
