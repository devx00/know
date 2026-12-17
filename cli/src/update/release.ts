import { createHash, createPublicKey, verify } from "node:crypto";

export const OFFICIAL_REPO = "devx00/know";
export const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;
export type Target = typeof TARGETS[number];
export const MAX_BINARY = 256 * 1024 * 1024;
declare const KNOW_VERSION: string;
declare const KNOW_RELEASE_KEY: string;
export const VERSION = typeof KNOW_VERSION === "string" ? KNOW_VERSION : "0.1.0";
export const RELEASE_KEY = typeof KNOW_RELEASE_KEY === "string" ? KNOW_RELEASE_KEY : "";

export type Asset = { name: string; bytes: number; sha256: string };
export type Manifest = { schema: 1; repo: string; tag: string; assets: Record<Target, Asset> };

function parts(version: string): bigint[] {
	if (!/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?![\s\S])/.test(version)) throw new Error("Invalid stable version.");
	return version.split(".").map(value => BigInt(value));
}

export function newer(tag: string, current: string): boolean {
	if (!tag.startsWith("v")) throw new Error("Invalid release tag.");
	const left = parts(tag.slice(1));
	const right = parts(current);
	for (const [i, n] of left.entries()) {
		const previous = right[i]!;
		if (n !== previous) return n > previous;
	}
	return false;
}

export function authenticate(raw: Uint8Array, signature: Uint8Array, key: string, tag: string): Manifest {
	const publicKey = createPublicKey(key);
	if (publicKey.asymmetricKeyType !== "ed25519" || signature.byteLength !== 64 || !verify(null, raw, publicKey, signature)) {
		throw new Error("Invalid release manifest signature.");
	}
	const m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Manifest;
	if (!m || m.schema !== 1 || m.repo !== OFFICIAL_REPO || m.tag !== tag || !m.assets || Object.keys(m.assets).length !== TARGETS.length) {
		throw new Error("Release manifest does not match this release.");
	}
	for (const target of TARGETS) {
		const asset = m.assets[target];
		if (!asset || asset.name !== `know-${target}` || !Number.isSafeInteger(asset.bytes) ||
			asset.bytes <= 0 || asset.bytes > MAX_BINARY || typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
			throw new Error(`Invalid release asset: ${target}.`);
		}
	}
	return m;
}

export function verifyAsset(bytes: Uint8Array, asset: Asset): void {
	if (bytes.byteLength !== asset.bytes || createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
		throw new Error("Release binary does not match the signed manifest.");
	}
}

export async function bounded(url: string, limit: number, timeoutMs = 15_000): Promise<Uint8Array> {
	let next = new URL(url);
	const signal = AbortSignal.timeout(timeoutMs);
	for (let i = 0; i < 4; i++) {
		if (next.protocol !== "https:" || next.username || next.password || next.port ||
			!["api.github.com", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(next.hostname)) {
			throw new Error("Unexpected release download host.");
		}
		const headers: Record<string, string> = { "User-Agent": "know-updater" };
		if (next.hostname === "api.github.com") headers.Accept = "application/vnd.github+json";
		const response = await fetch(next, { signal, redirect: "manual", headers });
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			const redirect = response.headers.get("location");
			await response.body?.cancel().catch(() => {});
			if (!redirect) throw new Error("Invalid release download redirect.");
			next = new URL(redirect, next);
			continue;
		}
		if (!response.ok || !response.body) {
			await response.body?.cancel().catch(() => {});
			throw new Error(`GitHub release request failed (HTTP ${response.status}).`);
		}
		// One bounded buffer, rather than retaining all chunks and copying a full second binary.
		const output = new Uint8Array(limit);
		const reader = response.body.getReader();
		let size = 0;
		try {
			while (true) {
				const result = await reader.read();
				if (result.done) break;
				if (size + result.value.byteLength > limit) throw new Error("Release download exceeds its size limit.");
				output.set(result.value, size);
				size += result.value.byteLength;
			}
		} finally {
			await reader.cancel().catch(() => {});
		}
		return output.subarray(0, size);
	}
	throw new Error("Too many release download redirects.");
}

export async function findUpdate(current = VERSION): Promise<string | null> {
	const raw = await bounded(`https://api.github.com/repos/${OFFICIAL_REPO}/releases/latest`, 512 * 1024);
	const info = JSON.parse(new TextDecoder().decode(raw)) as { tag_name?: unknown; draft?: unknown; prerelease?: unknown };
	if (!info || typeof info.tag_name !== "string" || info.draft !== false || info.prerelease !== false) throw new Error("Unexpected GitHub release metadata.");
	return newer(info.tag_name, current) ? info.tag_name : null;
}

export async function download(tag: string, target: Target, key: string): Promise<Uint8Array> {
	if (!tag.startsWith("v")) throw new Error("Invalid release tag.");
	parts(tag.slice(1));
	const base = `https://github.com/${OFFICIAL_REPO}/releases/download/${tag}`;
	const [manifest, signature] = await Promise.all([
		bounded(`${base}/know-manifest.json`, 65536),
		bounded(`${base}/know-manifest.sig`, 64),
	]);
	const asset = authenticate(manifest, signature, key, tag).assets[target];
	const bytes = await bounded(`${base}/${asset.name}`, asset.bytes, 300_000);
	verifyAsset(bytes, asset);
	return bytes;
}
