/**
 * The person this instance belongs to. An instance has one: `hello` refuses a second local person
 * and an agent that says it works for anybody else (`identify` in the store), so everything here
 * can read "the owner" where it used to read "a person of this instance".
 *
 * What is here is the one way the owner changes: renaming them, and — on a database from before
 * migration 038 that holds several people — choosing which of them the instance belongs to.
 */
import type { OwnerSet, Principal, Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { requirePerson } from "./peers.ts";
import { renamePrincipal, requireFreeName } from "./scopes.ts";
import { instanceOwner, KnowError, localPeople, type PrincipalColumns, toPrincipal } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** The agents that work for a person of this instance, however they were left behind. */
async function agentsOf(sql: SQL, person: string): Promise<Principal[]> {
	const rows: PrincipalColumns[] = await sql`
		select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from principals p where p.home is null and p.kind = 'agent' and p.owner = ${person}::uuid
		order by p.handle`;
	return rows.map(toPrincipal);
}

/** The people this database still holds beside the owner, with their agents; empty on every settled instance. */
async function others(sql: SQL, owner: string): Promise<OwnerSet["others"]> {
	const people = (await localPeople(sql)).filter(person => person.id !== owner);
	return Promise.all(people.map(async person => ({ person, agents: await agentsOf(sql, person.id) })));
}

/** What `GET /owner` answers: see the route in main.ts. */
export interface OwnerCard {
	/** The owner's name, or null while there is none to connect as. */
	owner: string | null;
	/**
	 * While `owner` is null, the people this database holds, for a client to choose between: an
	 * instance with an owner is theirs alone, and an instance with no person yet has nobody here.
	 */
	people: string[];
}

export async function card(sql: SQL): Promise<OwnerCard> {
	const found = await instanceOwner(sql);
	if (found !== null) return { owner: found.name, people: [found.name] };
	return { owner: null, people: (await localPeople(sql)).map(person => person.name) };
}

/**
 * Renames the owner, or chooses one where that has still to be done. Returns who the instance
 * belongs to now and whoever else its database holds: those people's agents work for the owner as
 * soon as they connect saying so, and are refused until then. Nothing is deleted.
 */
export async function setOwner(sql: SQL, caller: Caller, req: Req<"owner.set">): Promise<OwnerSet> {
	requirePerson(caller, "say who this instance belongs to");
	const owner = await instanceOwner(sql);
	if (owner === null) {
		const people = await localPeople(sql);
		const chosen = people.find(person => person.name === req.name);
		if (chosen === undefined) {
			throw new KnowError(
				`no person of this instance is called ${req.name}: this instance has ${people.map(person => person.name).join(", ")}. \`know owner <name>\` makes one of those its person; rename them afterwards if the name is to change`,
			);
		}
		// Two sessions may be choosing at once, and both have read that nobody is chosen. Whose the
		// instance is, is said by the row this changed and not by having asked: the one that came
		// second changed nothing, and is told whose it became instead of that it chose.
		const won: { owner: string }[] = await sql`update instance set owner = ${chosen.id}::uuid where owner is null returning owner`;
		if (won.length === 0) {
			const settled = await instanceOwner(sql);
			if (settled === null) throw new Error("the owner chosen in the meantime was not read back");
			if (settled.id !== chosen.id) {
				throw new KnowError(
					`this instance is ${settled.name}'s: they were chosen as its person while you were choosing ${req.name}, and a Know instance has one person. Nothing was changed by choosing ${req.name}; connect as \`user/${settled.name}\``,
				);
			}
		}
		return { owner: chosen, renamed: false, others: await others(sql, chosen.id) };
	}
	if (caller.principal.id !== owner.id) {
		throw new KnowError(`this instance is ${owner.name}'s, and only they can rename its person; you are ${caller.principal.handle}`);
	}
	if (req.name === owner.name) return { owner: caller.principal, renamed: false, others: await others(sql, owner.id) };
	// An instance is not handed over. Renaming the owner onto somebody else's principal would make
	// everything the owner recorded, wrote and assessed read as that person's, which is the one
	// thing this must not quietly do.
	const taken = (await localPeople(sql)).find(person => person.name === req.name && person.id !== owner.id);
	if (taken !== undefined) {
		throw new KnowError(
			`${taken.handle} is another person this instance's database holds, and renaming ${owner.name} to ${req.name} would make everything ${owner.name} recorded and wrote read as theirs. A Know instance is not handed from one person to another: for ${req.name} to have an instance, set one up for them (\`know setup\` against a database of their own) and link the two (\`know peers\`). To rename ${owner.name}, pick a name no one here has`,
		);
	}
	await requireFreeName(sql, { person: req.name });
	const renamed = await renamePrincipal(sql, caller, { op: "principal.rename", principal: owner.id, handle: `user/${req.name}` });
	return { owner: renamed, renamed: true, others: await others(sql, owner.id) };
}
