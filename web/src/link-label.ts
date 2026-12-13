/**
 * What a link says about where it goes, and whether the reader can read that off its words alone.
 *
 * A message's links are written by someone else, so the renderer shows the destination beside the
 * words unless the words themselves name it. Deciding that is this module's whole job, kept apart
 * from the renderer so it can be exercised directly: a label that is suppressed when it should not
 * be is the difference between a link the reader judged and one they did not.
 */

/**
 * Bidirectional controls: an override or an isolate in someone else's text reverses what is drawn
 * around it, which is how `[safe \u202Egnp.exe](…)` reads as `safe exe.png`.
 */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** The text as it may be shown: the characters that reorder their surroundings taken out. */
export const strip = (text: string): string => text.replace(BIDI, "");

/**
 * The host the text names, when the text is a URL or a bare host written in ASCII and nothing else;
 * else null. Anything the reader cannot read off as that host names nothing: `аpple.example` with a
 * Cyrillic `а` and `good.example⁄login.evil.example.invalid` with U+2044 each resolve to a host
 * other than the one they are read as, and `good.example@evil.example.invalid` is userinfo in front
 * of a different host.
 */
export function namedHost(text: string): string | null {
	const said = strip(text).trim();
	// Printable ASCII only, which also rules out the spaces a host cannot hold.
	if (said === "" || /[^\x21-\x7e]/.test(said)) return null;
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(said) ? said : `https://${said}`);
		if (url.username !== "" || url.password !== "") return null;
		return url.host.toLowerCase();
	} catch {
		return null;
	}
}

/** The address a `mailto:` sends to, which is what the reader is agreeing to write to. */
function mailAddress(url: URL): string {
	try {
		return decodeURIComponent(url.pathname);
	} catch {
		return url.pathname;
	}
}

/** Where the link goes, in the terms the reader judges it by: a host, or the address of a mail. */
export function destination(url: URL): string {
	return url.protocol === "mailto:" ? mailAddress(url) : url.host;
}

/**
 * Whether the words the reader sees name that same destination, in which case nothing need be shown
 * beside them. A `title` is never shown and so never counts, and a substring test would let
 * `example.co` hide inside `example.com`.
 */
export function saysDestination(said: string, url: URL): boolean {
	const dest = destination(url);
	if (dest === "") return false;
	if (url.protocol === "mailto:") return strip(said).trim().toLowerCase() === dest.toLowerCase();
	return namedHost(said) === dest.toLowerCase();
}
