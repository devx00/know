import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { authenticate, MAX_BINARY, newer, OFFICIAL_REPO, TARGETS, type Asset, type Target } from "../cli/src/update/release.ts";

const [action, tag, platform, ...extra] = process.argv.slice(2);
if (!tag || !["build", "sign"].includes(action ?? "") || extra.length ||
	(platform !== undefined && (action !== "build" || !TARGETS.includes(platform as Target)))) {
	throw new Error("Usage: bun scripts/release.ts build vMAJOR.MINOR.PATCH [platform] | sign vMAJOR.MINOR.PATCH");
}
newer(tag, "0.0.0"); // Validate syntax, even for v0.0.0.
const dir = "dist/release";
const inputKey = process.env.KNOW_RELEASE_PUBLIC_KEY ?? "";
const keyObject = inputKey ? createPublicKey(inputKey) : null;
if (keyObject && keyObject.asymmetricKeyType !== "ed25519") throw new Error("Release key must be Ed25519.");
const publicKey = keyObject?.export({ format: "pem", type: "spki" }).toString() ?? "";
const fingerprint = keyObject ? createHash("sha256").update(keyObject.export({ format: "der", type: "spki" })).digest("hex") : null;
if (!fingerprint && (action === "sign" || process.env.KNOW_REQUIRE_RELEASE_KEY === "1")) throw new Error("Missing release public key.");
const commit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8" }).trim();

async function describe(target: Target): Promise<Asset> {
	const name = `know-${target}`;
	const path = `${dir}/${name}`;
	const file = await stat(path);
	if (!file.isFile() || !file.size || file.size > MAX_BINARY) throw new Error(`Invalid asset size: ${name}`);
	const hash = createHash("sha256");
	let bytes = 0;
	for await (const chunk of createReadStream(path)) {
		bytes += chunk.length;
		if (bytes > file.size) throw new Error(`Asset changed while reading: ${name}`);
		hash.update(chunk);
	}
	if (bytes !== file.size) throw new Error(`Asset changed while reading: ${name}`);
	return { name, bytes, sha256: hash.digest("hex") };
}

function receipt(target: Target, asset: Asset): string {
	return JSON.stringify({ schema: 1, repo: OFFICIAL_REPO, tag, commit, target, fingerprint, asset }) + "\n";
}

if (action === "build") {
	await mkdir(dir, { recursive: true });
	const targets = platform === undefined ? TARGETS : [platform as Target];
	for (const target of targets) {
		const process = Bun.spawn([
			"bun", "build", "--compile", `--target=bun-${target}`,
			"--define", `KNOW_VERSION=${JSON.stringify(tag.slice(1))}`,
			"--define", `KNOW_RELEASE_KEY=${JSON.stringify(publicKey)}`,
			"cli/src/main.ts", "--outfile", `${dir}/know-${target}`,
		], { stdout: "inherit", stderr: "inherit" });
		if (await process.exited !== 0) throw new Error(`Build failed: ${target}`);
		await writeFile(`${dir}/build-${target}.json`, receipt(target, await describe(target)));
	}
} else {
	const secret = process.env.KNOW_RELEASE_PRIVATE_KEY;
	if (!secret) throw new Error("Missing release signing key.");
	const key = createPrivateKey(secret);
	if (key.asymmetricKeyType !== "ed25519") throw new Error("Release signing key must be Ed25519.");
	if (createPublicKey(key).export({ format: "pem", type: "spki" }).toString() !== publicKey) {
		throw new Error("Release signing key does not match the configured public key.");
	}
	const assets: Record<string, Asset> = {};
	for (const target of TARGETS) {
		const asset = await describe(target);
		if (await readFile(`${dir}/build-${target}.json`, "utf8") !== receipt(target, asset)) {
			throw new Error(`Build receipt mismatch for ${target}: rebuild this tag with the configured release key.`);
		}
		assets[target] = asset;
	}
	const manifest = Buffer.from(JSON.stringify({ schema: 1, repo: OFFICIAL_REPO, tag, assets }) + "\n");
	const signature = sign(null, manifest, key);
	authenticate(manifest, signature, publicKey, tag);
	await writeFile(`${dir}/know-manifest.json`, manifest);
	await writeFile(`${dir}/know-manifest.sig`, signature);
}
