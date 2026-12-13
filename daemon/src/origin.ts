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
 * `Origin` alone leaves DNS rebinding open, where a page's own name is re-pointed at `127.0.0.1`:
 * to the browser that request is then same-origin, so it sends no `Origin` at all, and only the
 * name it was addressed to — `Host` — still carries where the page came from. So a request a
 * browser says is its own (`Sec-Fetch-Site`, which every browser sends and no page can set) has
 * its `Host` held to the same names. A client that is not a browser sends neither header and is
 * taken under whatever name it reaches knowd by, which is how a CLI pointed at another machine
 * goes on working; a browser too old to send `Sec-Fetch-Site` is the one thing this does not
 * cover.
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

/** The host part of an origin, or of a `Host` header, lowercased; "" when it does not parse. */
function hostOf(value: string): string {
	try {
		return new URL(value.includes("://") ? value : `http://${value}`).hostname.toLowerCase();
	} catch {
		return "";
	}
}

function refusal(what: string, value: string): Response {
	return new Response(
		`knowd takes requests from its own web UI only, and this one gave ${what} ${value}. If that is where you open Know, name the host in KNOW_HOSTS.`,
		{ status: 403 },
	);
}

/** Null when the request may go on; otherwise the answer that refuses it. */
export function refusedOrigin(req: Request): Response | null {
	const origin = req.headers.get("origin");
	if (origin !== null && !allowed.has(hostOf(origin))) return refusal("the origin", origin);
	// Only a browser sends this, and then the name it addressed knowd by has to be one of ours too.
	if (req.headers.get("sec-fetch-site") === null) return null;
	const host = req.headers.get("host");
	if (host !== null && !allowed.has(hostOf(host))) return refusal("the host", host);
	return null;
}
