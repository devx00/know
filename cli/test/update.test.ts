import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceBinary } from "../src/update/install.ts";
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
