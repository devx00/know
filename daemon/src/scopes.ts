import type { Group, PrincipalInfo, Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** Row shape of the group lookup in {@link normalizeScope}. */
interface GroupNameRow {
	name: string;
}

/**
 * The scope as it is stored: without duplicates, and `["*"]` as soon as it admits everyone.
 * Throws for an `@group` that does not exist, so a typo does not silently lock readers out.
 */
export async function normalizeScope(sql: SQL, scope: string[]): Promise<string[]> {
	if (scope.includes("*")) return ["*"];
	const selectors = [...new Set(scope)];
	const groups = selectors.filter(selector => selector.startsWith("@")).map(selector => selector.slice(1));
	if (groups.length > 0) {
		const rows: GroupNameRow[] = await sql`select name from groups where name = any(${sql.array(groups, "TEXT")})`;
		const known = new Set(rows.map(row => row.name));
		const missing = groups.filter(name => !known.has(name));
		if (missing.length > 0) {
			throw new KnowError(
				`unknown group ${missing.map(name => `@${name}`).join(", ")}; list groups to find the right name. Only a person can create a group, so name projects (<project>/*) or principals (<project>/<name>) instead if none fits`,
			);
		}
	}
	return selectors;
}

/** Row shape of the select list in {@link listPrincipals}. */
interface PrincipalRow {
	id: string;
	kind: PrincipalInfo["kind"];
	project: string | null;
	name: string;
	last_seen: Date;
}

/** The directory, most recently seen first. Whether a principal is connected is the hub's to say. */
export async function listPrincipals(sql: SQL, req: Req<"principal.list">): Promise<Omit<PrincipalInfo, "online">[]> {
	// Ids are lowercase.
	const text = req.text?.toLowerCase() ?? null;
	const rows: PrincipalRow[] = await sql`
		select id, kind, project, name, last_seen
		from principals
		where (${text}::text is null or position(${text} in id) > 0)
		order by last_seen desc, id`;
	return rows.map(row => ({ ...row, last_seen: row.last_seen.toISOString() }));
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

/** Groups decide who reads what, so only people edit them. */
function requirePerson(caller: Caller, action: string): void {
	if (caller.principal.kind === "user") return;
	throw new KnowError(
		`only a person can ${action} a group; scope to projects (<project>/*) or principals (<project>/<name>) instead, or ask a person to do it`,
	);
}

/** Creates the group or replaces its description and members. */
export async function putGroup(sql: SQL, caller: Caller, req: Req<"group.put">): Promise<Group> {
	requirePerson(caller, "create or change");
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
	requirePerson(caller, "delete");
	const rows: GroupNameRow[] = await sql`delete from groups where name = ${name} returning name`;
	return rows.length > 0;
}
