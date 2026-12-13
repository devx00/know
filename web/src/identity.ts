/**
 * Whom the page connects as, and what this browser profile's session is called.
 *
 * A Know instance belongs to one person, its owner, so the page does not ask who the reader is: it
 * asks knowd (`GET /owner`, which needs no connection, since the page has to know whom to connect
 * as before it can say `hello`) and connects as whom it names. Only the session id lives in
 * `localStorage`, so a reload is the same session of the same person.
 */

const SESSION_KEY = "know.session";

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

/** What knowd last said about whose instance this is. */
export type Owner =
	/** Nothing has been asked yet; the first answer follows at once on a local daemon. */
	| { state: "asking" }
	| { state: "unreachable"; error: string }
	/**
	 * knowd answered that no owner is settled: the instance has not been set up, or its owner has
	 * still to be chosen. `people` are the names this instance's database holds — on an instance
	 * nobody has used it is empty, and then naming one settles whose it is; where it is not, one of
	 * those is to be chosen and knowd refuses a `hello` under any other name.
	 */
	| { state: "none"; people: string[] }
	| { state: "owner"; name: string };

let owner: Owner = { state: "asking" };
const listeners = new Set<() => void>();
/** One request at a time: the page asks again on every reconnect, which can be often. */
let asking: Promise<void> | null = null;

export function subscribeOwner(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function currentOwner(): Owner {
	return owner;
}

/** What a state is as one value, so that an answer saying the same thing again wakes nobody. */
function key(state: Owner): string {
	switch (state.state) {
		case "owner":
			return `owner:${state.name}`;
		case "unreachable":
			return `unreachable:${state.error}`;
		case "none":
			return `none:${state.people.join(",")}`;
		case "asking":
			return "asking";
	}
}

function announce(next: Owner): void {
	if (key(next) === key(owner)) return;
	owner = next;
	for (const listener of listeners) listener();
}

/**
 * Asks knowd whose instance this is. Worth asking again whenever the page is not online: the daemon
 * may have been set up, or the owner renamed from another client, since the last answer.
 */
export function refreshOwner(): Promise<void> {
	asking ??= ask().finally(() => {
		asking = null;
	});
	return asking;
}

async function ask(): Promise<void> {
	try {
		const res = await fetch("/owner", { headers: { accept: "application/json" }, cache: "no-store" });
		if (!res.ok) throw new Error(`knowd answered ${res.status} to /owner`);
		const body: unknown = await res.json();
		if (typeof body !== "object" || body === null || !("owner" in body)) throw new Error("knowd answered /owner with no owner field");
		const name: unknown = body.owner;
		if (name === null) announce({ state: "none", people: peopleOf(body) });
		else if (typeof name === "string" && nameProblem(name) === null) announce({ state: "owner", name });
		else throw new Error("knowd named an owner the page cannot connect as");
	} catch (err) {
		announce({ state: "unreachable", error: err instanceof Error ? err.message : String(err) });
	}
}

/**
 * The people knowd named to choose between. Each is a name the page would connect as, so one it
 * cannot is left out rather than offered and refused; a daemon from before the field names none.
 */
function peopleOf(body: object): string[] {
	const people: unknown = "people" in body ? body.people : [];
	if (!Array.isArray(people)) return [];
	return people.filter((one): one is string => typeof one === "string" && nameProblem(one) === null);
}

/**
 * The owner is now `name`: they renamed themselves here, or an instance with no owner was claimed
 * by connecting as them. The page reconnects under the new name, so that a reconnect does not
 * declare the old one, which knowd would refuse as somebody else.
 */
export function ownerIs(name: string): void {
	announce({ state: "owner", name });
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
