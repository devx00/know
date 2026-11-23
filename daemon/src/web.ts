/** The built web UI (`web/dist`), served from the daemon's own origin. */
import { stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

const root = resolve(process.env.WEB_DIR ?? resolve(import.meta.dir, "../../web/dist"));
const index = resolve(root, "index.html");
/** Vite puts everything it emits here and content-hashes the names, so such a URL never changes meaning. */
const hashed = resolve(root, "assets") + sep;

const IMMUTABLE = "public, max-age=31536000, immutable";
/** Stored but revalidated on every use: `index.html` names the current hashed assets. */
const REVALIDATE = "no-cache";

/** `stat` failures that mean "there is no such file" rather than "something is wrong". */
const ABSENT: Record<string, true> = { ENOENT: true, ENOTDIR: true, ENAMETOOLONG: true };

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch (err) {
		if (err instanceof Error && "code" in err && typeof err.code === "string" && ABSENT[err.code] === true) return false;
		throw err;
	}
}

/** Answers every HTTP path the daemon does not handle itself. */
export async function serveWeb(pathname: string): Promise<Response> {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return new Response("malformed path\n", { status: 400 });
	}
	if (decoded.includes("\0")) return new Response("malformed path\n", { status: 400 });
	// URL parsing has already collapsed literal `..` segments, but not an encoded separator (`..%2f`).
	const path = resolve(root, `.${sep}${decoded}`);
	if (path !== root && !path.startsWith(root + sep)) return new Response("forbidden\n", { status: 403 });

	if (path !== root && (await isFile(path))) {
		return new Response(Bun.file(path), {
			headers: { "cache-control": path.startsWith(hashed) ? IMMUTABLE : REVALIDATE },
		});
	}
	// A missing asset is a stale page asking for a previous build's chunk; answering with HTML would only hide that.
	if (path.startsWith(hashed)) return new Response("not found\n", { status: 404 });
	// Anything else is the app itself, which keeps its location in the URL hash.
	if (await isFile(index)) return new Response(Bun.file(index), { headers: { "cache-control": REVALIDATE } });
	return new Response(
		`The web UI is not built: ${index} does not exist. Run \`bun run build\` in web/, or point WEB_DIR at a build.\n`,
		{ status: 404 },
	);
}
