/**
 * Branches of a project's repository, as far as the knowledge base knows them: a revision written
 * on a branch is marked with it (`Origin` in the protocol) until the branch is merged, which makes
 * the content main-line content, or abandoned, which retires what only the branch said.
 */
import type { BranchInfo, Entry, Request, Results } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { ENTRY_LOCK } from "./db.ts";
import { nudgeEmbedding } from "./embed.ts";
import { committedRevisions, KnowError, type Retirement, retireRevisions } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** What became of a branch is for its project to say: `action` completes "can ... of <project>". */
function requireProject(caller: Caller, project: string, action: string): void {
	const { principal } = caller;
	if (principal.kind === "user" || principal.project === project) return;
	throw new KnowError(
		`only an agent of ${project} or a person can ${action} of ${project}, and you are ${principal.handle}; send an agent of ${project} a direct message to ask (list principals to find one)`,
	);
}

/** Row shape of the select list in {@link listBranches}. */
interface BranchRow {
	name: string;
	entries: number;
	commit: string | null;
	last_written: Date;
}

/** The project's branches that still mark a revision, most recently written first. */
export async function listBranches(sql: SQL, caller: Caller, req: Req<"branch.list">): Promise<BranchInfo[]> {
	requireProject(caller, req.project, "list the branches");
	// `branch_name is not null` follows from the project being set; it is spelled out for the partial index.
	const rows: BranchRow[] = await sql`
		select r.branch_name as name,
			count(*) filter (where r.current)::int as entries,
			(array_agg(r.branch_commit order by r.seq desc) filter (where r.branch_commit is not null))[1] as commit,
			max(r.revised_at) as last_written
		from entry_revisions r
		where r.branch_project = ${req.project} and r.branch_name is not null
		group by r.branch_name
		order by last_written desc, name`;
	return rows.map(row => ({ ...row, last_written: row.last_written.toISOString() }));
}

/** Row shape of the count in {@link clearMark}. */
interface ClearedRow {
	entries: number;
}

/** Removes the branch's mark from every revision that has it; returns how many of them were current. */
async function clearMark(sql: SQL, project: string, name: string): Promise<number> {
	const rows: ClearedRow[] = await sql`
		with cleared as (
			update entry_revisions set branch_project = null, branch_name = null, branch_commit = null
			where branch_project = ${project} and branch_name = ${name}
			returning current
		)
		select count(*) filter (where current)::int as entries from cleared`;
	return rows[0]?.entries ?? 0;
}

/**
 * The branch was merged: what was written on it is main-line content from now on. Not an event,
 * since no content changed. A branch without marked content is not an error: it may have been
 * merged already, or nothing was recorded on it.
 */
export async function mergeBranch(sql: SQL, caller: Caller, req: Req<"branch.merge">): Promise<Results["branch.merge"]> {
	requireProject(caller, req.project, "merge a branch");
	return { entries: await clearMark(sql, req.project, req.name) };
}

/** Row shape of the lookup in {@link abandonBranch}: a current revision the branch marks. */
interface MarkedRow {
	id: string;
	revision: number;
}

/**
 * The branch was dropped: every entry whose current revision was written on it is retired, since
 * it describes code that will never be on the main line, and the mark is removed everywhere.
 * Entries the caller cannot read are retired too: unlike `entry.retire` this is not a judgement
 * of their content. `published` holds the retirements, oldest first, for the caller to push; those
 * of types that do not notify are left out.
 */
export async function abandonBranch(
	sql: SQL,
	caller: Caller,
	req: Req<"branch.abandon">,
): Promise<{ result: Results["branch.abandon"]; published: Entry[] }> {
	requireProject(caller, req.project, "abandon a branch");
	const retired: Retirement[] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		const marked: MarkedRow[] = await tx`
			select entry_id as id, revision from entry_revisions
			where branch_project = ${req.project} and branch_name = ${req.name} and current and not retired`;
		const retirements =
			marked.length === 0
				? []
				: await retireRevisions(
						tx,
						caller,
						marked,
						`branch ${req.name} of ${req.project} was abandoned without being merged`,
					);
		// After the retirements, which repeat the mark of the revision they retire.
		await clearMark(tx, req.project, req.name);
		return retirements;
	});
	// Without effect unless a retired revision inherited no embedding because none was computed yet.
	if (retired.length > 0) nudgeEmbedding();
	const pushed = retired.filter(retirement => retirement.notify).map(retirement => Number(retirement.seq));
	return {
		result: { retired: retired.length },
		published: await committedRevisions(sql, caller.principal, pushed),
	};
}
