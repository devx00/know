/**
 * Which web pages may talk to knowd.
 *
 * knowd believes whoever connects, and listens on the loopback only. A browser is the one thing
 * on the machine that runs other people's code: a page from anywhere may open a WebSocket to
 * `ws://127.0.0.1:7575/ws`, since WebSockets are not held to the same-origin rule, and would then
 * be any identity it claimed. A browser always says where the page came from (`Origin`), and a
 * page cannot change it, so that is what is checked: a request that carries an `Origin` is taken
 * only when that origin is this instance's own web UI. A request without one comes from a client
 * that is not a browser page (the CLI, the extension, an MCP client) and is taken as before.
 *
 * This also closes DNS rebinding: a page of a name that was re-pointed at 127.0.0.1 still
 * presents that name as its origin.
 */

/** The names the web UI is served under: the loopback, and `know` for `http://know`. */
const OWN_HOSTS = ["127.0.0.1", "localhost", "[::1]", "know", "know.localhost"];

/** `KNOW_HOSTS`: further names this instance's web UI is opened under, comma-separated. */
function allowedHosts(): Set<string> {
	const extra = (process.env.KNOW_HOSTS ?? "")
		.split(",")
		.map(name => name.trim().toLowerCase())
		.filter(name => name !== "");
	return new Set([...OWN_HOSTS, ...extra]);
}

const allowed = allowedHosts();

/** Null when the request may go on; otherwise the answer that refuses it. */
export function refusedOrigin(req: Request): Response | null {
	const origin = req.headers.get("origin");
	if (origin === null) return null;
	let host: string;
	try {
		host = new URL(origin).hostname.toLowerCase();
	} catch {
		host = "";
	}
	if (allowed.has(host)) return null;
	return new Response(
		`knowd takes requests from its own web UI only, and this one came from a page of ${origin}. If that is where you open Know, name the host in KNOW_HOSTS.`,
		{ status: 403 },
	);
}
