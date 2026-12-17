import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { authenticate, MAX_BINARY, newer, OFFICIAL_REPO, TARGETS, type Asset } from "../cli/src/update/release.ts";

const [action, tag] = process.argv.slice(2);
if (!tag || !["build", "sign"].includes(action ?? "")) throw new Error("Usage: bun scripts/release.ts build|sign vMAJOR.MINOR.PATCH");
newer(tag, "0.0.0"); // Validate syntax, even for v0.0.0.
const publicKey = process.env.KNOW_RELEASE_PUBLIC_KEY ?? "";
const dir = "dist/release";
if (publicKey && createPublicKey(publicKey).asymmetricKeyType !== "ed25519") throw new Error("Release key must be Ed25519.");

if (action === "build") {
	await mkdir(dir, { recursive: true });
	for (const platform of TARGETS) {
		const process = Bun.spawn([
			"bun", "build", "--compile", `--target=bun-${platform}`,
			"--define", `KNOW_VERSION=${JSON.stringify(tag.slice(1))}`,
			"--define", `KNOW_RELEASE_KEY=${JSON.stringify(publicKey)}`,
			"cli/src/main.ts", "--outfile", `${dir}/know-${platform}`,
		], { stdout: "inherit", stderr: "inherit" });
		if (await process.exited !== 0) throw new Error(`Build failed: ${platform}`);
	}
} else {
	if (!publicKey) throw new Error("Missing release public key.");
	const secret = process.env.KNOW_RELEASE_PRIVATE_KEY;
	if (!secret) throw new Error("Missing release signing key.");
	const key = createPrivateKey(secret);
	if (key.asymmetricKeyType !== "ed25519") throw new Error("Release signing key must be Ed25519.");
	const assets: Record<string, Asset> = {};
	for (const target of TARGETS) {
		const name = `know-${target}`;
		const contents = await readFile(`${dir}/${name}`);
		if (!contents.byteLength || contents.byteLength > MAX_BINARY) throw new Error(`Invalid asset size: ${name}`);
		assets[target] = { name, bytes: contents.byteLength, sha256: createHash("sha256").update(contents).digest("hex") };
	}
	const manifest = Buffer.from(JSON.stringify({ schema: 1, repo: OFFICIAL_REPO, tag, assets }) + "\n");
	const signature = sign(null, manifest, key);
	authenticate(manifest, signature, publicKey, tag); // Ensure this exact public key was used for the builds.
	await writeFile(`${dir}/know-manifest.json`, manifest);
	await writeFile(`${dir}/know-manifest.sig`, signature);
}
