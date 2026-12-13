import {
	addressOf,
	isKnowdAgent,
	isUuid,
	type Group,
	KNOWD_HANDLE,
	MAIN_AGENT,
	parseAddress,
	type Principal,
	type PrincipalInfo,
	type Request,
	type ScopeInfo,
	Slug,
	type Tier,
} from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { ENTRY_LOCK } from "./db.ts";
import { isDeskAgent } from "./desk.ts";
import { alternatives, KnowError, type PrincipalColumns, toPrincipal } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** Row shape of the group lookup in {@link requireGroups}. */
interface GroupNameRow {
	name: string;
}

/** Throws for an `@group` that does not exist: a typo would otherwise silently name nobody. */
export async function requireGroups(sql: SQL, selectors: string[]): Promise<void> {
	const groups = selectors.filter(selector => selector.startsWith("@")).map(selector => selector.slice(1));
	if (groups.length === 0) return;
	const rows: GroupNameRow[] = await sql`select name from groups where name = any(${sql.array(groups, "TEXT")})`;
	const known = new Set(rows.map(row => row.name));
	const missing = groups.filter(name => !known.has(name));
	if (missing.length > 0) {
		throw new KnowError(
			`unknown group ${missing.map(name => `@${name}`).join(", ")}; list groups to find the right name. Only a person can create a group, so name projects (<project>/*) or principals (<project>/<name>) instead if none fits`,
		);
	}
}

/**
 * The scope as it is stored: without duplicates, and `["*"]` as soon as it admits everyone.
 * Throws for an `@group` that does not exist, so a typo does not silently lock readers out.
 */
export async function normalizeScope(sql: SQL, scope: string[]): Promise<string[]> {
	if (scope.includes("*")) return ["*"];
	const selectors = [...new Set(scope)];
	await requireGroups(sql, selectors);
	return selectors;
}

/**
 * An entry's `related_scopes` as they are stored: without duplicates and without `*`, which
 * everyone searches anyway and so points nowhere. Throws for an `@group` that does not exist.
 */
export async function normalizeRelated(sql: SQL, selectors: string[]): Promise<string[]> {
	const related = [...new Set(selectors)].filter(selector => selector !== "*");
	await requireGroups(sql, related);
	return related;
}

/** Row shape of the lookup in {@link scopeReach}. */
interface ReachRow {
	admitting: string[] | null;
	restricted: string[];
}

/**
 * Where the principal with this id may look. `admitting`: the selectors that admit it, `*`
 * included; null for a person, whom every selector admits. `restricted`: those of `named` it may
 * not search, being neither `*`, open, nor among the former.
 */
export async function scopeReach(sql: SQL, principal: string, named: string[]): Promise<ReachRow> {
	// A selector on its own has no creator, hence the null author: what is left of "can read" is
	// exactly "is `*`, is open, or admits the principal".
	const rows: ReachRow[] = await sql`
		select know_reader_keys(${principal}::uuid) as admitting,
			array(
				select s.selector from unnest(${sql.array(named, "TEXT")}::text[]) as s (selector)
				where not know_can_read(array[s.selector], null::uuid, ${principal}::uuid)
			) as restricted`;
	const [row] = rows;
	if (!row) throw new Error(`scope lookup for ${principal} returned no row`);
	return row;
}

/**
 * A principal's default search scopes: `*` and every selector that admits it (its handle, its
 * project, the groups it is in, what it was granted). For a person just `["*"]`, which there
 * means everything: people search everything by default.
 */
export async function searchScopes(sql: SQL, principal: Principal): Promise<string[]> {
	const { admitting } = await scopeReach(sql, principal.id, []);
	return admitting === null ? ["*"] : [...new Set(admitting)];
}

/** Where a query says to look: `scopes` instead of the reader's default search scopes, or `addScopes` besides them. */
export interface ScopeSearch {
	scopes?: string[];
	addScopes?: string[];
}

/** Where a query looks, as {@link searchedScopes} resolves it. */
export interface Searched {
	/** An entry matches when its scope has one of these. */
	scopes: string[];
	/**
	 * Whether what the reader itself recorded matches too, whatever its scope: so with the default
	 * scopes, where an agent expects to find its own entries again, and not with an explicit list,
	 * which is exact.
	 */
	own: boolean;
}

/**
 * Where a query searches. Null when nothing limits the search, which only a person gets, by naming
 * no scopes. Throws when the reader names a restricted selector that does not admit it; nothing is
 * searched then, so that a result never silently lacks a scope the reader asked for.
 */
export async function searchedScopes(sql: SQL, reader: Principal, search: ScopeSearch): Promise<Searched | null> {
	const { scopes, addScopes } = search;
	if (scopes !== undefined && addScopes !== undefined) {
		throw new KnowError(
			"`scopes` replaces your default search scopes and `add_scopes` extends them, so they cannot be combined: give `scopes` with everything to search, or only `add_scopes`",
		);
	}
	const named = [...new Set(scopes ?? addScopes ?? [])];
	await requireGroups(sql, named);
	const { admitting, restricted } = await scopeReach(sql, reader.id, named);
	if (restricted.length > 0) {
		const [subject, them] = restricted.length > 1 ? ["scopes", "them"] : ["scope", "it"];
		const are = restricted.length > 1 ? "are" : "is";
		throw new KnowError(
			`${subject} ${restricted.join(", ")} ${are} restricted and you have not been granted access. If you believe you should have access, request it (access.request with \`scope\` and a \`reason\`; a person decides), but do not wait for the answer: remove ${them} from the query and run it again now`,
		);
	}
	if (scopes !== undefined) return { scopes: named, own: false };
	// A person's default is everything, to which nothing can be added.
	return admitting === null ? null : { scopes: [...new Set([...admitting, ...named])], own: true };
}

/** Row shape of the select list in {@link listPrincipals}. */
interface PrincipalRow extends PrincipalColumns {
	last_seen: Date;
	last_title: string | null;
	curator: boolean;
}

/** A principal as the directory knows it; which of its sessions are connected is the hub's to say. */
export type DirectoryRow = Omit<PrincipalInfo, "online" | "presence" | "sessions">;

interface PrincipalSelection {
	/** Only principals whose handle, or what any of their sessions was working on, contains this. */
	text?: string;
	/** Only the principal with this id. */
	id?: string;
}

/** The directory, most recently seen first. */
export async function listPrincipals(sql: SQL, q: PrincipalSelection): Promise<DirectoryRow[]> {
	const text = q.text?.toLowerCase() ?? null;
	const id = q.id ?? null;
	const rows: PrincipalRow[] = await sql`
		select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner, p.last_seen, p.curator,
			(select s.title from sessions s
				where s.principal_id = p.id and s.title is not null
				order by s.last_seen desc limit 1) as last_title
		from principals p
		-- knowd's own agent is not in the directory: it has no session and nobody addresses it.
		where (${id}::uuid is not null or p.handle <> ${KNOWD_HANDLE})
			and (${id}::uuid is null or p.id = ${id}::uuid)
			and (${text}::text is null
				or position(${text} in p.handle) > 0
				or exists (
					select 1 from sessions s
					where s.principal_id = p.id and position(${text} in lower(s.title)) > 0
				))
		order by p.last_seen desc, p.handle`;
	return rows.map(row => ({
		...toPrincipal(row),
		last_seen: row.last_seen.toISOString(),
		last_title: row.last_title,
		curator: row.curator,
	}));
}

/** A name as an instance is called by others: a slug, from whatever it calls itself. */
export function slugged(given: string): string {
	const slug = given
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.replace(/-+$/, "")
		.slice(0, 60);
	return slug === "" ? "instance" : slug;
}

const PRINCIPAL_COLUMNS = `p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
	p.home as principal_home, p.project as principal_project, p.name as principal_name, p.owner as principal_owner`;

/** What narrows the lookup in {@link findPrincipals}; conditions left out do not narrow. */
interface PrincipalMatch {
	id?: string;
	handle?: string;
	kind?: Principal["kind"];
	project?: string;
	name?: string;
	/** The instance it belongs to; null: this one. */
	home?: string | null;
	/** Only principals of linked instances. */
	linked?: boolean;
	/** Only principals of linked instances of this tier. */
	tier?: Tier;
}

async function findPrincipals(sql: SQL, m: PrincipalMatch): Promise<(Principal & { person: string | null })[]> {
	const anyHome = m.home === undefined;
	const rows: (PrincipalColumns & { person: string | null })[] = await sql`
		select ${sql.unsafe(PRINCIPAL_COLUMNS)}, p.person
		from principals p left join peers pe on pe.id = p.home
		where (${m.id ?? null}::uuid is null or p.id = ${m.id ?? null}::uuid)
			and (${m.handle ?? null}::text is null or p.handle = ${m.handle ?? null})
			and (${m.kind ?? null}::text is null or p.kind = ${m.kind ?? null})
			and (${m.project ?? null}::text is null or p.project = ${m.project ?? null})
			and (${m.name ?? null}::text is null or p.name = ${m.name ?? null})
			and (${anyHome}::boolean or p.home is not distinct from ${m.home ?? null}::text)
			and (not ${m.linked ?? false}::boolean or pe.status = 'accepted')
			and (${m.tier ?? null}::text is null or (pe.status = 'accepted' and pe.tier = ${m.tier ?? null}))
		order by p.handle`;
	return rows.map(row => ({ ...toPrincipal(row), person: row.person }));
}

function unknownPrincipal(ref: string, hint = ""): KnowError {
	return new KnowError(
		`unknown principal ${ref}${hint}; list principals (principal.list, with \`text\` to narrow) to find the right handle or id. A principal exists once it has connected, and one that was renamed answers to its new handle and to its id, not to the old handle`,
	);
}

/**
 * `@<name>`: a person or the main agent of a project of this instance, else the one person of
 * that name on an instance of tier `mine`.
 *
 * A bare name never crosses to another party's instance. Instances of tier `mine` are one
 * person's own, so a person found there is the same person the name means here; a person of any
 * other linked instance has to be named with the instance (`@dana:theirs`), and a bare name that
 * matches only those is refused with the addresses to use. Otherwise linking with a colleague
 * would quietly change whom `@dana` means on this machine.
 */
async function resolveName(sql: SQL, name: string, ref: string): Promise<Principal> {
	// The two share a namespace, so at most one exists; where both do from before they did, the person.
	const [person] = await findPrincipals(sql, { handle: `user/${name}` });
	if (person) return person;
	const [agent] = await findPrincipals(sql, { handle: name });
	if (agent) return agent;
	const elsewhere = await findPrincipals(sql, { kind: "user", name, tier: "mine" });
	// A person with a key is one person, on however many instances they were seen.
	const people = new Map<string, Principal>();
	for (const candidate of elsewhere) {
		const who = candidate.person ?? candidate.id;
		if (!people.has(who)) people.set(who, candidate);
	}
	const addressed = (candidate: Principal): string => `@${name}:${candidate.handle.slice(candidate.handle.lastIndexOf("@") + 1)}`;
	const [only, ...more] = [...people.values()];
	if (!only) {
		// Known on an instance that is not this person's: say so, and say how to name them there.
		const others = await findPrincipals(sql, { kind: "user", name, linked: true });
		if (others.length > 0) {
			throw new KnowError(
				`${ref} is a person of ${others.length === 1 ? "a linked instance that is" : "linked instances that are"} not yours, and a bare name reaches only this instance and instances of your own (tier \`mine\`). Name them with their instance: ${[...new Set(others.map(addressed))].join(", ")}`,
			);
		}
		throw unknownPrincipal(ref, `: there is no person and no project ${name} on this instance, and no person of that name on an instance of your own`);
	}
	if (more.length > 0) {
		throw new KnowError(
			`${ref} is ambiguous: several people of your instances are called ${name}, and nothing says they are one person. Name the one you mean with their instance: ${[only, ...more].map(addressed).join(", ")}`,
		);
	}
	return only;
}

/**
 * The instance an address names: a linked instance by the name this one has for it, else this
 * instance by its own name (null), else a linked instance by what it currently calls itself,
 * when exactly one does. A peer that happens to carry this instance's name wins: this
 * instance's principals need no instance to be named.
 *
 * The local name decides first and always. A peer renaming itself can therefore never take over
 * an address that resolves here already; its given name only reaches an instance that has no
 * better name here yet, or that nobody has renamed since it renamed itself.
 */
async function resolveInstance(sql: SQL, name: string, ref: string): Promise<string | null> {
	const peers: { id: string }[] = await sql`select id from peers where name = ${name} and status <> 'removed'`;
	if (peers[0]) return peers[0].id;
	const own: { name: string | null }[] = await sql`select name from instance`;
	if (own[0]?.name && slugged(own[0].name) === name) return null;
	const linked: { id: string; name: string; given_name: string }[] = await sql`
		select id, name, given_name from peers where status = 'accepted'`;
	const called = linked.filter(peer => slugged(peer.given_name) === name);
	const one = called[0];
	if (called.length === 1 && one !== undefined) return one.id;
	if (called.length > 1) {
		throw new KnowError(
			`${ref} names the instance ${name}, and ${called.length} linked instances call themselves that while none is called ${name} here. Name the one you mean by what this instance calls it (${called.map(peer => peer.name).join(", ")}), or give one of them that name (peer.set)`,
		);
	}
	throw new KnowError(
		`${ref} names the instance ${name}, and this instance knows none by that name; the linked instances are listed with the names to use (peer.list)`,
	);
}

async function resolveAddress(sql: SQL, ref: string): Promise<Principal> {
	const parsed = parseAddress(ref);
	if (parsed === null) throw unknownPrincipal(ref, ", which is not an address (@<name>, @<project>/<name>, @<user>:<instance>, @<user>:<instance>/<project>[/<name>], @<uuid>)");
	if (parsed.kind === "id") {
		const [found] = await findPrincipals(sql, { id: parsed.id });
		if (!found) throw unknownPrincipal(ref);
		return found;
	}
	if (parsed.kind === "name") return resolveName(sql, parsed.name, ref);
	if (parsed.kind === "agent") {
		const [found] = await findPrincipals(sql, { kind: "agent", project: parsed.project, name: parsed.name, home: null });
		if (!found) throw unknownPrincipal(ref);
		return found;
	}
	const home = await resolveInstance(sql, parsed.instance, ref);
	const at = home === null ? "this instance" : parsed.instance;
	const seen = home === null ? "" : `; a principal of another instance can be named once this one has seen it (peer.directory with \`peer: "${parsed.instance}"\` makes those it shows known)`;
	if (parsed.kind === "person_at") {
		const [found] = await findPrincipals(sql, { kind: "user", name: parsed.user, home });
		if (!found) throw unknownPrincipal(ref, `: no person ${parsed.user} is known on ${at}${seen}`);
		return found;
	}
	const [found] = await findPrincipals(sql, { kind: "agent", project: parsed.project, name: parsed.name, home });
	if (!found) throw unknownPrincipal(ref, `: no such agent is known on ${at}${seen}`);
	if (found.owner !== null) {
		const [owner] = await findPrincipals(sql, { id: found.owner });
		if (owner && owner.name !== parsed.user) {
			throw new KnowError(
				`${ref} names an agent of ${parsed.user}, but ${found.handle} works for ${owner.name}: write ${addressOf(found, owner.name)}, or name it by its handle or id`,
			);
		}
	}
	return found;
}

/** `<project>/main`, as handles were written, is the project's main agent: `<project>`. */
function withoutMain(handle: string): string {
	const [local = "", at] = handle.split("@");
	const name = local.endsWith(`/${MAIN_AGENT}`) ? local.slice(0, -MAIN_AGENT.length - 1) : local;
	return at === undefined ? name : `${name}@${at}`;
}

async function resolveOne(sql: SQL, ref: string): Promise<Principal> {
	// Postgres writes a UUID in lowercase, whatever case it was given in.
	if (isUuid(ref)) {
		const [found] = await findPrincipals(sql, { id: ref.toLowerCase() });
		if (!found) throw unknownPrincipal(ref);
		return found;
	}
	if (ref.startsWith("@")) return resolveAddress(sql, ref);
	const handle = withoutMain(ref);
	const [found] = await findPrincipals(sql, { handle });
	if (found) return found;
	// A bare name is a handle first (the main agent of that project), then whatever `@name` is.
	if (!handle.includes("/") && !handle.includes("@")) return resolveName(sql, handle, ref);
	throw unknownPrincipal(ref);
}

/**
 * The principals a request names, in the order it names them: each by id, handle or address
 * (`PrincipalRef` in the protocol). Throws for a name no principal answers to, so that every
 * caller works with ids of principals that exist.
 */
export async function resolvePrincipals(sql: SQL, refs: string[]): Promise<Principal[]> {
	const found: Principal[] = [];
	for (const ref of refs) {
		const { id, handle, kind, project, name, owner, home } = await resolveOne(sql, ref);
		found.push({ id, handle, kind, project, name, owner, home });
	}
	return found;
}

/** The one principal a request names; see {@link resolvePrincipals}. */
export async function resolvePrincipal(sql: SQL, ref: string): Promise<Principal> {
	const [principal] = await resolvePrincipals(sql, [ref]);
	if (!principal) throw new Error(`principal ${ref} was resolved to nothing`);
	return principal;
}

/**
 * The people a filter names, each by id, handle, address or bare name (`PersonRef` in the
 * protocol): where a person is asked for, a bare name is the person, never a project.
 * Throws for one that is unknown or is an agent: `field` is the request field, for the error.
 */
async function resolvePeople(sql: SQL, refs: string[], field: string): Promise<Principal[]> {
	const people = await resolvePrincipals(
		sql,
		refs.map(ref => (isUuid(ref) || /[/@]/.test(ref) ? ref : `user/${ref}`)),
	);
	const agent = people.find(principal => principal.kind !== "user");
	if (agent) {
		throw new KnowError(
			`${agent.handle} is an agent, and \`${field}\` names a person: give the name, handle (user/<name>) or id of the person, or filter by the agent itself instead`,
		);
	}
	return people;
}

/**
 * People's names and project names are one namespace on an instance, so that `@<name>` names
 * one thing. Throws when a new project would be named like a person here, or a new person like a
 * project. A name both already have, from before the rule, is left to them.
 */
export async function requireFreeName(sql: SQL, wanted: { project: string } | { person: string }): Promise<void> {
	const name = "project" in wanted ? wanted.project : wanted.person;
	const rows: { person: boolean; project: boolean }[] = await sql`
		select exists (select 1 from principals p where p.home is null and p.kind = 'user' and p.name = ${name}) as person,
			exists (select 1 from principals p where p.home is null and p.project = ${name}) as project`;
	const [taken] = rows;
	if (!taken) return;
	if ("project" in wanted && taken.person && !taken.project) {
		throw new KnowError(
			`a project cannot be called ${name}: that is the name of a person of this instance (user/${name}), and \`@${name}\` has to name one of the two. Use another project name: clients take it from \`project\` in the directory's Know config (\`know config set project <name>\`) or the KNOW_PROJECT environment variable, and otherwise from the directory name`,
		);
	}
	if ("person" in wanted && taken.project && !taken.person) {
		throw new KnowError(
			`a person cannot be called ${name}: that is the name of a project of this instance, whose main agent is \`@${name}\`, and the name has to mean one of the two. Use another name for the person (\`know config set --global user.name <name>\`, or the KNOW_USER environment variable), or rename the project's agents first (principal.rename)`,
		);
	}
}

/**
 * Narrowing by who wrote something, as requests give it: the conditions are ANDed, several values
 * of one are alternatives.
 */
export interface Who {
	/** These principals, each by id or handle. */
	by?: string | string[];
	/** These people, each by id, handle or name, or agents that work for one of them now. */
	owner?: string | string[];
	/** Agents of these projects. */
	project?: string | string[];
}

/** Row shape of the lookup in {@link principalsMatching}. */
interface IdRow {
	id: string;
}

/**
 * The ids of the principals `who` describes; undefined when it names no condition, so that it
 * can be handed on as an optional filter. A condition nobody meets gives an empty list, which
 * matches nothing; a principal or person that does not exist is refused.
 */
export async function principalsMatching(sql: SQL, who: Who): Promise<string[] | undefined> {
	if (who.by === undefined && who.owner === undefined && who.project === undefined) return undefined;
	const named = alternatives(who.by);
	const people = alternatives(who.owner);
	const projects = alternatives(who.project);
	const ids = named ? (await resolvePrincipals(sql, named)).map(principal => principal.id) : null;
	const owners = people ? (await resolvePeople(sql, people, "owner")).map(person => person.id) : null;
	const by = ids ? sql.array(ids, "TEXT") : null;
	const owner = owners ? sql.array(owners, "TEXT") : null;
	const project = projects ? sql.array(projects, "TEXT") : null;
	// People have no project, so `project` leaves them out, whatever it is.
	const rows: IdRow[] = await sql`
		select p.id from principals p
		where (${by}::text[] is null or p.id = any(${by}::text[]::uuid[]))
			and (${owner}::text[] is null or p.id = any(${owner}::text[]::uuid[])
				or p.owner = any(${owner}::text[]::uuid[]))
			and (${project}::text[] is null or p.project = any(${project}::text[]))`;
	return rows.map(row => row.id);
}

/**
 * Gives a principal another handle: its project and name change, its id does not, so everything
 * that refers to it follows without being touched. What refers to it by handle is rewritten in
 * the same transaction: selectors naming exactly the old handle, in the scopes of entries,
 * channels and tasks, in `related_scopes`, in groups, and as the selector of scope settings,
 * grants and access requests. So whoever could read what was scoped to the principal still can,
 * and a principal that later takes the old handle inherits nothing.
 *
 * The settings and grants of the new handle's selector, if it had any from before a principal
 * held it, are dropped in favour of the old one's: nothing that was restricted to the principal
 * may become readable by being renamed.
 */
export async function renamePrincipal(sql: SQL, caller: Caller, req: Req<"principal.rename">): Promise<Principal> {
	const target = await resolvePrincipal(sql, req.principal);
	if (target.home !== null) {
		throw new KnowError(
			`${target.handle} is a principal of another instance, and only its home can rename it. To change the part after the \`@\`, which is what this instance calls its home, a person renames the instance (peer.set with \`name\`)`,
		);
	}
	if (isKnowdAgent(target)) {
		throw new KnowError(
			`${target.handle} is knowd's own agent, which writes the instance's own notices: it keeps this handle so that a notice can always be told from a message somebody wrote, and nothing else can take it. There is nothing here to rename`,
		);
	}
	if (caller.principal.kind !== "user" && target.id !== caller.principal.id) {
		throw new KnowError(
			`only a person, or ${target.handle} itself, can rename ${target.handle}; you are ${caller.principal.handle}. Send a person a direct message to ask`,
		);
	}
	const [first = "", second] = withoutMain(req.handle).split("/");
	const name = second ?? (target.kind === "agent" ? MAIN_AGENT : "");
	if (!Slug.safeParse(first).success || !Slug.safeParse(name).success) {
		throw new KnowError(
			`${req.handle} cannot be a handle: an agent's is <project> or <project>/<name>, a person's user/<name>, each part at most 80 characters of lowercase letters, digits, \`.\`, \`_\` or \`-\``,
		);
	}
	if (target.kind === "user" && (first !== "user" || second === undefined)) {
		throw new KnowError(
			`${target.handle} is a person, and a person's handle is user/<name>: rename to user/<new name>, not ${req.handle}`,
		);
	}
	if (target.kind === "agent" && first === "user") {
		throw new KnowError(
			`${target.handle} is an agent, and \`user/\` is for people: rename to <project> or <project>/<name> with the project the agent works in`,
		);
	}
	if (isDeskAgent({ kind: target.kind, project: first, name })) {
		throw new KnowError(`${req.handle} is the desk's own agent, which no other principal can be; choose another handle`);
	}
	if (isKnowdAgent({ kind: target.kind, project: first, name })) {
		throw new KnowError(`${req.handle} is knowd's own agent, which writes the instance's own notices and which no other principal can be; choose another handle`);
	}
	const project = target.kind === "agent" ? first : null;
	const was = target.handle;
	const now = project === null ? `user/${name}` : name === MAIN_AGENT ? project : `${project}/${name}`;
	if (now === was) return target;
	await requireFreeName(sql, target.kind === "agent" ? { project: first } : { person: name });
	return sql.begin(async tx => {
		// The rename rewrites the scope of every entry naming the old selector, and each of those is
		// a change a feed has to carry; the lock is the one every writer of the log takes.
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		const rows: PrincipalColumns[] = await tx`
			update principals p set project = ${project}, name = ${name}
			where p.id = ${target.id}::uuid and not exists (select 1 from principals other where other.handle = ${now})
			returning p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
				p.home as principal_home,
				p.project as principal_project, p.name as principal_name, p.owner as principal_owner`;
		const [row] = rows;
		if (!row) {
			throw new KnowError(
				`${now} is the handle of another principal, so ${was} cannot take it; choose one that principal.list does not show`,
			);
		}
		// `nextval` is volatile, so each row takes a position of its own: one shared position would
		// lose the rest of the group to a page cut inside it, for ever.
		await tx`
			update entries
			set scope = array_replace(array_remove(scope, ${now}::text), ${was}::text, ${now}::text),
				scope_seq = nextval('entry_revisions_seq_seq')
			where ${was}::text = any (scope)`;
		await tx`
			update entries
			set related_scopes = array_replace(array_remove(related_scopes, ${now}::text), ${was}::text, ${now}::text)
			where ${was}::text = any (related_scopes)`;
		await tx`
			update channels set scope = array_replace(array_remove(scope, ${now}::text), ${was}::text, ${now}::text)
			where ${was}::text = any (scope)`;
		await tx`
			update tasks set scope = array_replace(array_remove(scope, ${now}::text), ${was}::text, ${now}::text)
			where ${was}::text = any (scope)`;
		await tx`
			update groups set members = array_replace(array_remove(members, ${now}::text), ${was}::text, ${now}::text)
			where ${was}::text = any (members)`;
		await tx`delete from scope_settings where selector = ${now}`;
		await tx`update scope_settings set selector = ${now} where selector = ${was}`;
		await tx`delete from scope_grants where selector = ${now}`;
		await tx`update scope_grants set selector = ${now} where selector = ${was}`;
		// At most one pending request per scope and requester: where both selectors have one, the
		// old selector's stands.
		await tx`
			delete from access_requests a
			where a.scope = ${now} and a.status = 'pending' and exists (
				select 1 from access_requests o
				where o.scope = ${was} and o.status = 'pending' and o.requester = a.requester)`;
		await tx`update access_requests set scope = ${now} where scope = ${was}`;
		return toPrincipal(row);
	});
}

/** Records what a session says it is working on; null clears it. */
export async function setSessionTitle(sql: SQL, session: string, title: string | null): Promise<void> {
	await sql`update sessions set title = ${title} where id = ${session}`;
}

/** Row shape of the group select/returning lists below. */
interface GroupRow {
	name: string;
	description: string;
	members: string[];
	updated_at: Date;
}

function toGroup(row: GroupRow): Group {
	return { ...row, updated_at: row.updated_at.toISOString() };
}

export async function listGroups(sql: SQL): Promise<Group[]> {
	const rows: GroupRow[] = await sql`select name, description, members, updated_at from groups order by name`;
	return rows.map(toGroup);
}

/** Groups, open scopes and grants decide who reads what, so only people edit them. `instead` says what an agent can do. */
function requirePerson(caller: Caller, action: string, instead: string): void {
	if (caller.principal.kind === "user") return;
	throw new KnowError(`only a person can ${action}; ${instead}`);
}

const GROUP_INSTEAD =
	"scope to projects (<project>/*) or principals (<project>/<name>) instead, or ask a person to do it";
const SCOPE_INSTEAD =
	"request access for yourself (access.request with `scope` and a `reason`), or send a person a direct message to ask";

/** Creates the group or replaces its description and members. */
export async function putGroup(sql: SQL, caller: Caller, req: Req<"group.put">): Promise<Group> {
	requirePerson(caller, "create or change a group", GROUP_INSTEAD);
	const members = [...new Set(req.members)];
	const rows: GroupRow[] = await sql`
		insert into groups (name, description, members)
		values (${req.name}, ${req.description}, ${sql.array(members, "TEXT")})
		on conflict (name) do update
			set description = excluded.description, members = excluded.members, updated_at = now()
		returning name, description, members, updated_at`;
	const [row] = rows;
	if (!row) throw new Error(`group ${req.name} upsert returned no row`);
	return toGroup(row);
}

/** Scopes that name the group are left as they are: the selector admits nobody until the group exists again. */
export async function deleteGroup(sql: SQL, caller: Caller, name: string): Promise<boolean> {
	requirePerson(caller, "delete a group", GROUP_INSTEAD);
	const rows: GroupNameRow[] = await sql`delete from groups where name = ${name} returning name`;
	return rows.length > 0;
}

/**
 * Every selector a person opened, described or granted someone access to. A selector without any
 * of these is restricted and is not listed, whatever was set on it before.
 */
export async function listScopes(sql: SQL): Promise<ScopeInfo[]> {
	return sql`
		select selector, coalesce(s.open, false) as open, s.description, coalesce(g.grants, '[]'::jsonb) as grants
		from scope_settings s
		full join (
			select t.selector, jsonb_agg(know_principal(p) order by p.handle) as grants
			from scope_grants t join principals p on p.id = t.principal_id
			group by t.selector
		) g using (selector)
		where s.open or s.description is not null or g.grants is not null
		order by selector`;
}

/** One selector as {@link listScopes} describes it; restricted and without grants when nothing is recorded for it. */
async function scopeInfo(sql: SQL, selector: string): Promise<ScopeInfo> {
	const rows: ScopeInfo[] = await sql`
		select ${selector}::text as selector,
			coalesce((select s.open from scope_settings s where s.selector = ${selector}), false) as open,
			(select s.description from scope_settings s where s.selector = ${selector}) as description,
			coalesce((
				select jsonb_agg(know_principal(p) order by p.handle)
				from scope_grants g join principals p on p.id = g.principal_id
				where g.selector = ${selector}
			), '[]'::jsonb) as grants`;
	const [row] = rows;
	if (!row) throw new Error(`scope lookup for ${selector} returned no row`);
	return row;
}

/**
 * Opens or restricts a selector. `description` replaces the one recorded, an empty one removes
 * it, and leaving it out keeps it.
 */
export async function setScope(sql: SQL, caller: Caller, req: Req<"scope.set">): Promise<ScopeInfo> {
	requirePerson(caller, "open or restrict a scope", SCOPE_INSTEAD);
	await requireGroups(sql, [req.selector]);
	const keep = req.description === undefined;
	await sql`
		insert into scope_settings (selector, open, description, updated_by)
		values (${req.selector}, ${req.open}, nullif(${req.description ?? null}::text, ''), ${caller.principal.id})
		on conflict (selector) do update
			set open = excluded.open,
				description = case when ${keep}::boolean then scope_settings.description else excluded.description end,
				updated_by = excluded.updated_by, updated_at = now()`;
	return scopeInfo(sql, req.selector);
}

/** Records that the principal `by` admitted the principal `principal` to `selector`, both by id; nothing changes when it already was. */
export async function admit(sql: SQL, selector: string, principal: string, by: string): Promise<void> {
	await sql`
		insert into scope_grants (selector, principal_id, granted_by)
		values (${selector}, ${principal}::uuid, ${by}::uuid)
		on conflict (selector, principal_id) do nothing`;
}

export async function grantScope(sql: SQL, caller: Caller, req: Req<"scope.grant">): Promise<ScopeInfo> {
	requirePerson(caller, "grant access to a scope", SCOPE_INSTEAD);
	await requireGroups(sql, [req.selector]);
	const grantee = await resolvePrincipal(sql, req.principal);
	if (grantee.home !== null) {
		throw new KnowError(
			`${grantee.handle} is a principal of another instance; no scope admits it. What its instance may read here is set by a grant for that instance (peer.grant with \`read\`)`,
		);
	}
	if (grantee.kind === "user") {
		throw new KnowError(`${grantee.handle} is a person, and people can read every scope; no grant is needed`);
	}
	await admit(sql, req.selector, grantee.id, caller.principal.id);
	return scopeInfo(sql, req.selector);
}

/**
 * Takes a grant back; nothing changes when there was none. The selector's group is not checked,
 * so that grants left behind by a deleted group can still be removed.
 */
export async function revokeScope(sql: SQL, caller: Caller, req: Req<"scope.revoke">): Promise<ScopeInfo> {
	requirePerson(caller, "revoke access to a scope", SCOPE_INSTEAD);
	const grantee = await resolvePrincipal(sql, req.principal);
	await sql`delete from scope_grants where selector = ${req.selector} and principal_id = ${grantee.id}::uuid`;
	return scopeInfo(sql, req.selector);
}
