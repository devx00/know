import type { Group, Principal, PrincipalInfo, Request, ScopeInfo } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { alternatives, KnowError } from "./store.ts";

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
 * Where a principal may look. `admitting`: the selectors that admit it, `*` included; null for a
 * person, whom every selector admits. `restricted`: those of `named` it may not search, being
 * neither `*`, open, nor among the former.
 */
export async function scopeReach(sql: SQL, principal: string, named: string[]): Promise<ReachRow> {
	// A selector on its own has no creator, hence the empty author: what is left of "can read" is
	// exactly "is `*`, is open, or admits the principal".
	const rows: ReachRow[] = await sql`
		select know_reader_keys(${principal}) as admitting,
			array(
				select s.selector from unnest(${sql.array(named, "TEXT")}::text[]) as s (selector)
				where not know_can_read(array[s.selector], '', ${principal})
			) as restricted`;
	const [row] = rows;
	if (!row) throw new Error(`scope lookup for ${principal} returned no row`);
	return row;
}

/**
 * A principal's default search scopes: `*` and every selector that admits it (its own id, its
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
interface PrincipalRow {
	id: string;
	kind: PrincipalInfo["kind"];
	project: string | null;
	name: string;
	owner: string | null;
	last_seen: Date;
	last_title: string | null;
}

/** A principal as the directory knows it; which of its sessions are connected is the hub's to say. */
export type DirectoryRow = Omit<PrincipalInfo, "online" | "sessions">;

interface PrincipalSelection {
	/** Only principals whose id, or what any of their sessions was working on, contains this. */
	text?: string;
	/** Only this principal. */
	id?: string;
}

/** The directory, most recently seen first. */
export async function listPrincipals(sql: SQL, q: PrincipalSelection): Promise<DirectoryRow[]> {
	const text = q.text?.toLowerCase() ?? null;
	const id = q.id ?? null;
	const rows: PrincipalRow[] = await sql`
		select p.id, p.kind, p.project, p.name, p.owner, p.last_seen,
			(select s.title from sessions s
				where s.principal_id = p.id and s.title is not null
				order by s.last_seen desc limit 1) as last_title
		from principals p
		where (${id}::text is null or p.id = ${id})
			and (${text}::text is null
				or position(${text} in p.id) > 0
				or exists (
					select 1 from sessions s
					where s.principal_id = p.id and position(${text} in lower(s.title)) > 0
				))
		order by p.last_seen desc, p.id`;
	return rows.map(row => ({ ...row, last_seen: row.last_seen.toISOString() }));
}

/**
 * Narrowing by who wrote something, as requests give it: the conditions are ANDed, several values
 * of one are alternatives.
 */
export interface Who {
	/** These principals. */
	by?: string | string[];
	/** These people, or agents that work for one of them now. */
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
 * matches nothing.
 */
export async function principalsMatching(sql: SQL, who: Who): Promise<string[] | undefined> {
	if (who.by === undefined && who.owner === undefined && who.project === undefined) return undefined;
	const ids = alternatives(who.by);
	const owners = alternatives(who.owner)?.map(owner => `user/${owner}`);
	const projects = alternatives(who.project);
	const by = ids ? sql.array(ids, "TEXT") : null;
	const owner = owners ? sql.array(owners, "TEXT") : null;
	const project = projects ? sql.array(projects, "TEXT") : null;
	// People have no project, so `project` leaves them out, whatever it is.
	const rows: IdRow[] = await sql`
		select p.id from principals p
		where (${by}::text[] is null or p.id = any(${by}::text[]))
			and (${owner}::text[] is null or p.id = any(${owner}::text[]) or p.owner = any(${owner}::text[]))
			and (${project}::text[] is null or p.project = any(${project}::text[]))`;
	return rows.map(row => row.id);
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
		select selector, coalesce(s.open, false) as open, s.description, coalesce(g.grants, '{}') as grants
		from scope_settings s
		full join (
			select selector, array_agg(principal_id order by principal_id) as grants
			from scope_grants group by selector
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
			array(
				select g.principal_id from scope_grants g where g.selector = ${selector} order by g.principal_id
			) as grants`;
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

/** Records that `by` admitted `principal` to `selector`; nothing changes when it already was. */
export async function admit(sql: SQL, selector: string, principal: string, by: string): Promise<void> {
	await sql`
		insert into scope_grants (selector, principal_id, granted_by) values (${selector}, ${principal}, ${by})
		on conflict (selector, principal_id) do nothing`;
}

/** Row shape of the principal lookup in {@link grantScope}. */
interface KindRow {
	kind: Principal["kind"];
}

export async function grantScope(sql: SQL, caller: Caller, req: Req<"scope.grant">): Promise<ScopeInfo> {
	requirePerson(caller, "grant access to a scope", SCOPE_INSTEAD);
	await requireGroups(sql, [req.selector]);
	const rows: KindRow[] = await sql`select kind from principals where id = ${req.principal}`;
	const [grantee] = rows;
	if (!grantee) {
		throw new KnowError(
			`unknown principal ${req.principal}; list principals to find the right id (a principal exists once it has connected)`,
		);
	}
	if (grantee.kind === "user") {
		throw new KnowError(`${req.principal} is a person, and people can read every scope; no grant is needed`);
	}
	await admit(sql, req.selector, req.principal, caller.principal.id);
	return scopeInfo(sql, req.selector);
}

/**
 * Takes a grant back; nothing changes when there was none. The selector's group is not checked,
 * so that grants left behind by a deleted group can still be removed.
 */
export async function revokeScope(sql: SQL, caller: Caller, req: Req<"scope.revoke">): Promise<ScopeInfo> {
	requirePerson(caller, "revoke access to a scope", SCOPE_INSTEAD);
	await sql`delete from scope_grants where selector = ${req.selector} and principal_id = ${req.principal}`;
	return scopeInfo(sql, req.selector);
}
