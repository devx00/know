/** Who this browser profile is to knowd. Both values live in `localStorage`, so a reload is the same person. */

const SESSION_KEY = "know.session";
const NAME_KEY = "know.name";

// `Slug` from @know/protocol, restated for the form: each way a name can be wrong gets its own message.
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
export const SLUG_MAX = 80;

/** Why `name` cannot be a principal's name, or null when it can. */
export function nameProblem(name: string): string | null {
	if (name === "") return "Enter a name.";
	if (name.length > SLUG_MAX) return `Use at most ${SLUG_MAX} characters.`;
	if (!SLUG.test(name)) return "Use lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit.";
	return null;
}

/** The name chosen on an earlier visit, if it is still usable. */
export function storedName(): string | null {
	const name = localStorage.getItem(NAME_KEY);
	return name !== null && nameProblem(name) === null ? name : null;
}

const nameListeners = new Set<() => void>();

/** Called whenever the name changes: the page connects as the person it names. */
export function subscribeName(listener: () => void): () => void {
	nameListeners.add(listener);
	return () => nameListeners.delete(listener);
}

export function storeName(name: string): void {
	localStorage.setItem(NAME_KEY, name);
	for (const listener of nameListeners) listener();
}

/** This browser profile's session id, created on first use. */
export function sessionId(): string {
	const existing = localStorage.getItem(SESSION_KEY);
	if (existing) return existing;
	// Not `crypto.randomUUID()`: that needs a secure context, which a daemon reached by plain http on a LAN address is not.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	const id = `web-${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;
	localStorage.setItem(SESSION_KEY, id);
	return id;
}
