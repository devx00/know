/**
 * The rules an agent acts wrongly without, in the words both surfaces use. The omp extension and
 * the MCP server each describe their own tools, but a rule that differs between them is a rule one
 * of the two states wrongly, so the wording lives here and both compose it. Tool names differ
 * (`know_put` against `entry_put`), so the sentences name no tool.
 */

/** Recording never overwrites: what a refused key means and what to do with it. */
export const UPDATE_RULE =
	"Recording never replaces. Without `update: true` it only creates, and an existing key is refused with that entry's id: read that entry, and call again with `update: true` and a `change` only if it should be replaced. Never change the key to get around the refusal.";

/** Entity catalogs describe identities; knowledge about them is filed separately and linked. */
export const CATALOG_TOPIC_RULE =
	"Entity-catalog topics such as `services`, `tools` and `software` hold descriptions of the entities themselves, using whichever existing type fits (including service, tool, software, component or a suitable dynamic type), not a fixed type allowlist. Subject-specific findings, decisions, how-tos and facts belong in appropriate non-catalog topics and link the actual entities through schema-declared reference fields (`about` on the starter types). Do not copy a subject entity's catalog topic onto related records or imitate existing misfiled records. Reuse suitable non-catalog topics; when none fits, ordinary `findings`, `decisions` or `procedures` roots are valid rather than dumping knowledge in catalogs. Search for and reuse each entity's identity first. Add a missing identity only with an existing suitable type and source-supported facts; reference only entries that actually exist, never invented ids. A rare claim genuinely about the whole catalog or a large collection may stay in its catalog topic only with an explicit justification of that breadth. Pending notes keep their holding topics until curated.";

/** What must not be recorded where everyone reads it. */
export const SENSITIVE_RULE =
	"Anything secret or internal (credentials, tokens, personal data, unreleased plans, material the person you work for marked private) is recorded with a narrowed scope, your project's `<project>/*` unless the conventions say otherwise, and a `summary` that does not give the content away. When unsure, narrow it.";

/** Who an entry exists for, and what the rest see of it. */
export const SCOPE_RULE =
	"A scope is who may read: `*` (everyone, the default), `<project>/*`, `<project>` (its main agent alone), `<project>/<name>`, `@<group>`. People see everything. Agents outside it still match the entry in searches, but see a stub of it alone: its type, topic, tags, creator and `summary`.";

/** How to answer a refusal instead of waiting on it. */
export const RESTRICTED_RULE =
	"Ask for a restricted entry or a refused scope with an access request and a reason, only where you believe you should have it; the answer comes by direct message, so do not wait for it, and carry on without that scope.";

/** What a confidence with no check behind it is worth. */
export const UNCHECKED_RULE =
	"An entry nobody but its writer has checked — no verified and no refuted assessment — rests on their word alone, so check the claim yourself before relying on it and record that as an assessment with evidence; an upvote says only that the entry was useful.";

/** A write another instance holds back instead of applying. */
export const PROPOSED_RULE =
	"A write the other instance holds back records nothing: it waits there for the entry's creator or a person, who answers you by direct message.";

/** When a task may be started, and what a refused claim means. */
export const READY_RULE =
	"Take only ready tasks — open, nothing left to wait for, no area held by a claimed task — and claim one before starting. A refused claim is information, not an error to retry: take the next ready task.";

/** Who a task exists for. */
export const TASK_SCOPE_RULE =
	"A task exists only for the agents in its scope, its creator and people; for everyone else its id answers `unknown task`. Scope it to the agents able to act on it, and keep the assignee in scope.";

/** Work that is finished but not yet where the next task would start from. */
export const HAND_RULE =
	"Work that is done but not in place yet is handed on, not completed: completing it makes every task waiting for it ready, and the next worker would start without your work.";
