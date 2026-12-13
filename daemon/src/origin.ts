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
 * `Origin` is what stands between a page and `/ws` and `/mcp`: a WebSocket handshake always
 * carries it, and so does every `POST`, which is all `/mcp` takes. That holds for DNS rebinding
 * too, where a page's own name is re-pointed at `127.0.0.1`: the page's origin is still its name.
 *
 * A `GET` is different. To a rebound page it is same-origin, so the browser sends no `Origin`, and
 * only the name it addressed knowd by — `Host` — still says where the page came from.
 * `Sec-Fetch-Site` does not tell such a request apart either: a browser sends it to `https` and to
 * the loopback's own names only, never to a plain-`http` name, which is what a rebound page is
 * (and what `http://know` is). So the one `GET` that tells a page anything, `/owner`, has its
 * `Host` held to this instance's names whatever else the request says ({@link refusedPage}); only
 * this instance's own page asks it. `/ws` and `/mcp` are taken under any `Host` unless the request
 * says a browser made it, which is how a CLI pointed at another machine goes on working.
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

/**
 * Null when the request may go on; otherwise the answer that refuses it. For `/ws` and `/mcp`,
 * which a client that is not a page reaches under whatever name it was pointed at.
 */
export function refusedOrigin(req: Request): Response | null {
	const origin = req.headers.get("origin");
	if (origin !== null && !allowed.has(hostOf(origin))) return refusal("the origin", origin);
	// A browser's alone, and sent by it to https and the loopback's own names only: where it is
	// there, the name knowd was addressed by has to be one of ours too.
	if (req.headers.get("sec-fetch-site") === null) return null;
	const host = req.headers.get("host");
	if (host !== null && !allowed.has(hostOf(host))) return refusal("the host", host);
	return null;
}

/**
 * The same for a route only this instance's own page asks (`GET /owner`): its `Host` has to be one
 * of this instance's names whatever the request says of itself. A page whose own name was
 * re-pointed at the loopback sends nothing else that says so, and cannot change this.
 */
export function refusedPage(req: Request): Response | null {
	const refused = refusedOrigin(req);
	if (refused !== null) return refused;
	const host = req.headers.get("host");
	if (host === null || !allowed.has(hostOf(host))) return refusal("the host", host ?? "(none)");
	return null;
}
