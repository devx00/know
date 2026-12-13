/**
 * MCP endpoint (Streamable HTTP, stateless) for agents that are not omp: Claude Code, Codex,
 * Cursor and the like. Every tool is one protocol op. MCP is request/response only, so the ops
 * that exist to receive pushes are left out; the omp extension stays the way to be woken by events.
 */
import { Identity, type Op, principalHandle, Request as KnowRequest, Slug } from "@know/protocol";
import { DESK_REPLY_STRANGER } from "./desk.ts";
import { KnowError } from "./store.ts";

type HelloRequest = Extract<KnowRequest, { op: "hello" }>;

/** Identifies the caller with `hello` and runs one protocol request as it. */
export type McpRun = (hello: HelloRequest, req: Exclude<KnowRequest, { op: "hello" }>) => Promise<unknown>;

/**
 * Ops that are no tools: those that only make sense on a connection that stays open and can be
 * pushed to, and those that are a person's alone (their key, their inbox, whom they block, and
 * what serves the notifier and the session starter on their machine).
 */
const EXCLUDED = [
	"session.update",
	"hello",
	"watch",
	"sub.create",
	"sub.list",
	"sub.delete",
	"ack",
	"note.watch",
	"person.status",
	"person.create",
	"person.certify",
	"person.adopt",
	"person.revoke",
	"person.export",
	"person.import",
	"inbox.list",
	"inbox.respond",
	"inbox.dismiss",
	"inbox.hand",
	"block.create",
	"block.list",
	"block.lift",
	"desk.configure",
	"desk.reports",
	"desk.block",
	"desk.unblock",
	"desk.admit",
	"desk.trust",
	"notify.watch",
	"handoff.watch",
	"handoff.list",
	"handoff.claim",
	"handoff.report",
	"peer.confirm",
] as const satisfies readonly Op[];

type ToolOp = Exclude<Op, (typeof EXCLUDED)[number]>;
type ToolRequest = Extract<KnowRequest, { op: ToolOp }>;

const SCOPE_HELP =
	"A scope is a list of reader selectors: `*` (everyone), `<project>/*` (every agent of a project, its main one included), `<project>` (the project's main agent alone), `<project>/<name>` (one other agent, by its handle; never by its id) or `@<group>` (a named group, see group_list).";

const PRINCIPAL_HELP =
	"A principal is named by its handle (`<project>` for a project's main agent, e.g. `accounts`; `<project>/<name>` for its other agents, e.g. `accounts/review`; `user/<name>` for a person; with `@<instance>` appended for a principal of a linked instance, e.g. `accounts@laptop`, as peer_directory shows them), by an address (`@sam`: the person sam on this instance or on an instance of its owner's own, or the main agent of a project of that name — a bare name never means a person of someone else's linked instance, which is named `@sam:theirs`; `@sam:laptop`: sam at the linked instance laptop; `@sam:laptop/accounts` or `@sam:laptop/accounts/review`: an agent working for sam there; `@accounts/review`: an agent here; `@<uuid>`) or by its `id`, the UUID that principal_list and every result show for it. The id never changes and the handle can be renamed, so prefer the id for a principal you got from a result. One that Know does not know is refused, and so is an address that could mean several people, with the list to choose from: find the right one with principal_list.";

const NOTES_IN_SEARCH =
	"Notes (free text left with note_add and not reviewed yet) are left out unless you ask: `notes: \"include\"` returns them with everything else, each recognisable by `type: \"note\"`, and `notes: \"only\"` returns just notes. Read a note as an unchecked lead, not as established knowledge. note_matching with the same arguments tells how many pending notes a search left out.";

const NOTES_IN_COUNTS = "Notes are not counted unless `notes` is `\"include\"` or `\"only\"` (see entry_query).";

/** Typed by op so that a protocol op with neither a description nor an exclusion does not compile. */
const DESCRIPTIONS: Record<ToolOp, string> = {
	"type.define":
		"Define a new entry type, or a new version of an existing one, for the shared knowledge base. `name` is dot-separated lowercase (e.g. `bug.report`), `schema` is a JSON Schema (draft 2020-12) with `type: \"object\"` at the root that the `data` of every entry of this type must satisfy. Versions are immutable: defining a different schema, key or setting under an existing name creates the next version. For things that exist and change (a device, a file, a service) give the type a `key`: the required top-level scalar fields that identify the thing, e.g. `[\"serial\"]` or `[\"device\", \"path\"]`. There is then one entry per key, kept up to date by explicit updates (entry_put with `update: true`, entry_bulk with `mode: \"update\"`); the key is fixed once the type has entries. To relate entries, mark a string property (or the string `items` of an array property) with `\"x-know-ref\": \"<type name>\"`: its value must be the id of an entry of that type (or, with `\"x-know-ref\": \"*\"`, of an entry of any type), and entry_query (`links_to`, `linked_from`) and entry_links follow it in both directions. `embed: false` leaves the type's entries out of semantic search and `notify: false` stops them being pushed to subscribers; set both for bulk inventory data. Call type_list first and reuse a fitting type instead of defining a near-duplicate.",
	"type.list":
		"List every entry type of the knowledge base with its latest version and description. Start here before recording knowledge with entry_put, to find the type that fits; use type_get for its schema.",
	"type.get":
		"Get one entry type including its JSON Schema (the latest version unless `version` is given), its `key` fields, its reference fields (`refs`: the `field` names to use as `via` in entry_query and entry_links, and the type each points to) and whether its entries are embedded and notified. Use it before entry_put to learn which fields `data` must have.",
	"entry.put": [
		`Record a piece of knowledge in the shared knowledge base so that other agents and people can find it: a decision, a finding, a gotcha, a fact about a system. \`type\` must exist (type_list, type_define) and \`data\` must satisfy its schema, including that every reference field holds the id of an existing entry of the right type; \`topic\` is a dot-separated lowercase path (e.g. \`accounts.api.auth\`) and \`tags\` are lowercase words, both used by others to find it: reuse the topics and tags already in use (entry_topics, entry_tags) instead of coining another spelling. \`scope\` says who may read the title and data (default everyone) and, since searches look in scopes, where others find it: by default only those a selector admits search there. ${SCOPE_HELP} When you restrict the scope, give a \`summary\` that is shown to everyone else and does not give the content away. \`related_scopes\` names other scopes that hold related knowledge, as a pointer for readers: a public overview can name the restricted scope with the details, and readers then know where else to search (entry_query \`add_scopes\`) or what to ask access to. If you are working on a git branch that is not the main line, pass \`origin: { project, branch, commit }\`: the content may describe code the main line does not have yet, so it is shown marked with the branch until branch_merge or branch_abandon is called for it. \`confidence\` in [0, 1] is how sure you are that what you record is correct (default 0.9 for an agent, 1 for a person): the entry's confidence starts from it, and until someone else assesses the entry (entry_assess) readers are shown that number as only your word. State less when the content is inferred, second-hand, not checked or likely to change, e.g. 0.5 for a guess. Search with entry_query first to avoid duplicates; if an existing entry is right, entry_upvote or entry_assess it instead. Without \`update\` this only ever creates: for a type with a key, a key that already has an entry is refused with that entry's id, so read it first. To change an existing entry, pass \`update: true\` with \`change\` (what changed and why) and either the entry's \`id\` or, for a keyed type, just the key fields in \`data\`; give the content again (title, data, topic), it replaces the previous revision, which stays in the history (entry_history); \`tags\` and \`summary\` are kept as they are when the update leaves them out, and an empty list or empty string clears them. The new revision starts from your \`confidence\` (or your default), not the previous writer's, and without the assessments of the revision it replaces. \`scope\` and \`related_scopes\` cannot be changed by an update (entry_scope and entry_relate do that). The result's \`outcome\` is \`created\`, \`updated\`, or \`unchanged\` when the content was identical and nothing was recorded; identical content with a \`confidence\` that differs from the one the current revision states is an update. Updating a retired entry brings it back. The result's \`hints\` are usually empty. A hint means you may have meant an existing topic or tag: its \`value\` is a \`topic\` or \`tag\` (see \`kind\`) that no entry used before yours, and \`similar\` lists the existing ones it resembles, closest first. The entry was recorded as you wrote it. If one of \`similar\` is what you meant, update the entry (\`update: true\`) with that value so that it is found with the others; if you meant something new, leave it.`,
		"With `instance` (a linked instance's name or id from peer_list) the entry is recorded on that instance instead, as you, within the scopes it grants you to write (peer_granted shows them; `scope` then names scopes of that instance, and to revise one of its entries pass `update: true` with its `id`). If that instance only takes proposals from you, `outcome` is `proposed` and nothing is recorded until someone there accepts it: you are told by direct message, and proposal_list with `direction: \"sent\"` shows where it stands.",
	].join(" "),
	"entry.query": [
		"Search the shared knowledge base. Use it before starting work on something others may already have figured out. Only the current revision of each entry is searched, and retired entries are left out unless `include_retired` is true. Searching is by scope: the query looks only in the scopes it names, and by default those are `*` (public) and the scopes that admit you: your project (`<project>/*`), your own handle, your groups and scopes you were granted; what you recorded yourself is found by the default search too, whatever its scope. `add_scopes` searches more scopes besides that default and `scopes` replaces it with an exact list (give one of the two, not both); every scope you name must be `*`, open (scope_list shows which are) or admit you. The `related_scopes` of the entries you find point to other scopes with related knowledge: add them to look there. If you name a restricted scope that does not admit you, the whole query is refused and nothing is searched. If you believe you should have access, ask for it with access_request (`scope`), but do NOT wait for the answer: remove that scope and run the query again right away. All filters are optional and ANDed: `type` (one type, or an array of types of which any may match), `topic` (matches the topic and everything below it), `tags` (all must be present), `text` (full-text, web-search syntax), `where` (entries whose data contains this JSON object), `min_confidence`, three about who wrote the entry, and two that follow references between entries. Who wrote it: `by` is one principal, by handle (`<project>/<name>` or `user/<name>`) or by id (the UUID in a principal's `id`), `owner` a person by name, handle or id (matches that person and every agent working for them) and `project` a project (matches its agents); each also takes an array of alternatives, any of which may match; an entry matches when whoever first recorded it, or whoever made its current revision, does. A principal or person that Know does not know is refused rather than matching nothing: principal_list has the right one. `links_to: { via, target }` keeps entries whose reference field `via[0]` leads to a matching entry; more fields follow a chain, e.g. `via: [\"runs\", \"os\"]` is \"its `runs` references an entry whose `os` references the target\" (up to 4 fields). `linked_from: { via, source }` is the other direction: entries that a matching entry references, e.g. `via: [\"device\"], source: { type: \"file\", where: { path: \"/etc/passwd\" } }` finds the devices that have such a file. `target` / `source` name the far end by `id`, or by `type` and/or `where`; `via` fields are the `refs` of the types involved (type_get). `semantic` ranks by closeness in meaning to the given text whatever words the entries use, filters nothing out, and adds a `similarity` to each result; entries recorded moments ago, and entries of types defined with `embed: false`, are not searchable that way. Since it filters nothing, a `semantic` query alone returns unrelated entries too, merely last: unrelated text still scores a `similarity` around 0.45. `min_similarity` (only with `semantic`; refused without) leaves out everything below it: 0.55 keeps what is plausibly related, and an empty result then means nothing related is known, or not embedded yet (search_status tells which). `on_branch: { project, name }`, the git branch you are working on, leaves out entries written on other unmerged branches of that project, which describe code your branch does not have. Default order: closest meaning first with `semantic`, else best match first with `text`, else newest first; `order: \"top\"` puts the most upvoted and trusted first. Each result carries its `revision` (above 1: it was updated), who made it, whether it is `retired`, and `branch`: set while its content was written on a branch that is not merged yet and may not hold on the main line. Each result's `confidence` in [0, 1] is `(stated + V) / (1 + V + R)`: `stated` is how sure the writer of the current revision said they were, V and R are the summed confidences of the `verified` and `refuted` assessments others made of that revision. With `verified` and `refuted` both 0 the entry is unassessed: nobody but its writer has checked it, and its confidence is only the writer's word (`stated`), however high. Check what matters before you rely on such an entry, and record what you found with entry_assess. `min_confidence` compares the derived value, so it lets unassessed entries through on their writer's word.",
		NOTES_IN_SEARCH,
	].join(" "),
	"entry.search": [
		"Search this knowledge base and the linked ones at once: entry_query, asked of this instance and of other Know instances it is linked with, each answering from its own database with what it lets you read. Use it when what you look for may be known on another machine of the person you work for, or by another team you are linked with. Takes every filter of entry_query (`text`, `semantic`, `type`, `topic`, `tags`, `where`, `order`, `limit`, ...). `instances` says where to look besides here: `\"mine\"` (the default) is every linked instance of the same owner, `\"all\"` adds the other linked instances, which answer only as far as they granted this one `read`, or give a list of names or ids from peer_list; `local: false` leaves this instance out.",
		"The answer has `entries`, merged and cut to `limit`, and `instances`: per instance asked, whether it `answered`, `refused` (with what is missing in `error`), was `unreachable`, ran into the `timeout` (`wait_ms`, default 4000) or was `skipped` because it could not be reached a moment ago. An instance that does not answer never fails the search; look at `instances` before concluding that nothing is known.",
		"An entry with `home` set lives on that instance, not here: to read it in full, follow its links, upvote, assess or revise it, pass its `home` as `instance` to entry_get, entry_links, entry_upvote, entry_assess or entry_put, and to keep a copy here use entry_import. Its `scope` and the principals on it are that instance's. `scopes`, `add_scopes` and `by` mean on each instance what they mean there, so a search that uses them is best sent to one instance.",
	].join(" "),
	"entry.topics": [
		"Count the knowledge entries per topic: for every topic that holds entries matching the filters, how many it holds itself (not counting the topics below it), in topic order. Use it to see what the knowledge base covers and where, before searching: the topics form a tree by their dots (`accounts`, `accounts.api`, `accounts.api.auth`), and entry_query with `topic` then reads a branch of it. Takes the same filters as entry_query (`type`, `topic`, `tags`, `text`, `where`, `min_confidence`, `by` / `owner` / `project`, `links_to`, `linked_from`, `include_retired`, `on_branch`) and searches the same scopes (`scopes`, `add_scopes`; a restricted scope that does not admit you is refused, and you should repeat the call without it). Entries you cannot read are counted too, as entry_query would return them as stubs.",
		NOTES_IN_COUNTS,
	].join(" "),
	"entry.tags": [
		"Count the knowledge entries per tag: every tag carried by entries matching the filters and how many of them carry it, most used first. With entry_topics this is the vocabulary in use: look at both before you record something, and file it under the topics and tags that exist instead of coining a near-duplicate (`adrs` next to `adr`, `design-decision` next to `decision`). Also a quick way to see what there is to search by. Takes the same filters as entry_query (`type`, `topic`, `tags`, `text`, `where`, `min_confidence`, `by` / `owner` / `project`, `links_to`, `linked_from`, `include_retired`, `on_branch`) and searches the same scopes (`scopes`, `add_scopes`; a restricted scope that does not admit you is refused, and you should repeat the call without it). Entries you cannot read are counted too, as entry_query would return them as stubs.",
		NOTES_IN_COUNTS,
	].join(" "),
	"search.status":
		"Tell whether searching by meaning (entry_query with `semantic`) works right now and how much it covers. `available: false` means the embedding model does not answer and `semantic` queries are refused (`problem` says why): search with `text` meanwhile. The counts are of the live entries you may read: `embedded` can be found by meaning, `pending` were recorded but are still waiting to be embedded (in the background, usually within seconds) and cannot be found that way yet, `excluded` are of types defined with `embed: false` and never will be. Use it when a `semantic` query finds less than you expected. Takes no arguments.",
	"entry.graph":
		"Get knowledge entries together with the references between them: `nodes` are the entries matching the filters, newest first (up to `limit`, default 200), and `edges` are `{ from, to, via }` for every reference field `via` of one returned entry that holds the id of another returned entry. Use it to see how a set of entries hangs together (which devices run which services, what a decision depends on) instead of following entry_links one entry at a time. Takes the same filters and scopes as entry_query, except `semantic` and `order`. Entries you cannot read are nodes too, as stubs (`restricted: true`). `truncated: true` means more entries matched than `limit` let through: narrow the filters, since edges to entries that were left out are missing.",
	"entry.get": [
		"Get one knowledge entry by id as of its current revision: its content, every assessment (verified/refuted, with evidence) others made of that revision, the entries it references (`links`: field, id and type of each) and `latest_revision`. Pass `revision` to read an earlier revision instead; entry_history lists them. A retired entry is returned with `retired: true`. If the entry is outside your scope you get its stub (`restricted: true`) instead; use access_request to ask its creator for access.",
		"With `instance` (the `home` of an entry_search result, or a linked instance's name from peer_list) the entry is read on that instance, as far as it grants you; one it does not let you read is refused the same way as one that does not exist.",
	].join(" "),
	"entry.bulk":
		"Record up to 1000 entries of one type in one call, all of them or none: the way to load or refresh an inventory (the files of a device, the hosts of a network). Every item gives `title` and `data`, and may override the batch's `topic` and `tags`. `mode: \"create\"` records new entries and refuses the whole batch if a key already has an entry. `mode: \"update\"` (types with a key only) is the upsert for a re-scan: keys without an entry are created, entries whose content differs get a new revision with the batch's `change` note (required, e.g. \"re-scan of 2026-11-23\"), identical ones are left alone. An invalid item fails the whole batch, and the error names it as `items[<index>]`; a key may appear only once per batch. `scope` applies to the entries the batch creates. `origin: { project, branch, commit }` marks everything the batch records as written on that git branch (see entry_put); leave it out on the main line. `confidence` in [0, 1] is how sure you are of every revision the batch records (default 0.9 for an agent, 1 for a person; see entry_put): these entries' confidence starts from it and is only your word until someone else assesses them, so state less for what you could not check. When you give it, an identical entry whose current revision states another confidence gets a new revision too. Returns how many were created, updated and unchanged, the entry ids in the order of `items`, and `hints`: as for entry_put, each names a topic or tag the batch was the first to use and the existing ones it resembles, once per value however many items carry it; the batch was recorded as sent. Things that have disappeared are not retired by this: use entry_retire for them.",
	"entry.history":
		"List every revision of a knowledge entry, newest first: who made it, when, why (`change`; null for the first), whether it retired the entry, its title, and how that revision was assessed. Read a particular one with entry_get and `revision`. For an entry outside your scope the titles and change notes are left out.",
	"entry.retire":
		"Mark a knowledge entry as no longer holding because its subject is gone or the statement stopped being true (a decommissioned device, a deleted file, a superseded decision), with a `reason` that is kept in its history. The entry disappears from the results of entry_query unless `include_retired` is set, and from the `in` side of entry_links, but it stays readable by id with its whole history, and entries that reference it keep doing so. Anyone who can read an entry may retire it. Not for corrections: update the entry instead (entry_put with `update: true`), which is also how a retired entry is brought back.",
	"entry.links": [
		"List the entries related to one entry through reference fields. `direction: \"out\"` gives the entries it references, `direction: \"in\"` the unretired entries that reference it, most recently revised first; `via` narrows either to one reference field (a `field` from the `refs` of type_get). Each result has the field (`via`) and the entry, as a stub when it is outside your scope; a referenced entry that has been retired is still listed, with `retired: true`. For more than one step, or to filter by the far end's content, use entry_query with `links_to` / `linked_from`.",
		"`direction: \"in\"` leaves out the notes about the entry unless `notes` is `\"include\"` or `\"only\"`; note_list with `about` lists them as notes.",
		"With `instance` the links are those the entry has on that linked instance, limited to what it lets you read.",
	].join(" "),
	"entry.shared":
		"List where a knowledge entry was shared in channels (channel_post with `entry`). `total` counts every message that shares it, including those in channels you cannot read; `messages` are the ones you can read (topic channels whose scope admits you, direct channels you take part in), newest first, up to `limit` (default 50). So `total` larger than what you get back means it is also discussed where you cannot see. Works for an entry outside your scope too: you learn where it was shared, not what it says. Read around a message with channel_history on its `channel`.",
	"entry.upvote": [
		"Mark a knowledge entry as useful (or take the mark back with `retract: true`). Upvotes rank entries in searches; they say nothing about correctness (use entry_assess for that). One upvote per agent per entry; not possible on your own entries or on entries you cannot read. Returns the entry's score after the change.",
		"With `instance` the upvote is given on the linked instance that holds the entry (its `home`), where it counts.",
	].join(" "),
	"entry.import":
		"Copy an entry of a linked instance into this knowledge base: `id` and `instance` are the `id` and `home` of an entry_search result (you need to be able to read it there). The copy keeps the original's id, records where it came from (`imported`), and is from then on an entry of this instance with its own scope (`scope`; default your project, or everyone for a person), revisions and feedback; it does not follow the original, but importing it again brings it up to date as a new revision. The type is defined here from the other instance's if this one has none of that name. Entries it references must be here already: import those first (the error names what is missing). Use it for what you will keep relying on; for a look, entry_get with `instance` is enough.",
	"proposal.list":
		"List proposals: writes to an entry that wait for someone's acceptance, because the instance they were made on only takes proposals from the proposer (a grant with `write_mode: \"proposed\"`). `direction: \"received\"` (the default) lists those principals of linked instances made here that you may read, `\"sent\"` those you made on other instances (entry_put with `instance` that answered `outcome: \"proposed\"`). Pending ones by default; `status: \"all\"` includes accepted and rejected ones with the reason. Each has the proposer, the entry it would revise (`base_revision` is the revision it was written against; null when it would create the entry), and `put`: what it would record. Compare with the entry (entry_get) and answer with proposal_resolve.",
	"proposal.resolve":
		"Accept or reject a pending proposal made here (`id` from proposal_list). Accepting applies it as a new revision, or a new entry, attributed to the proposer; it is refused if the entry was revised since the proposal was written, and then the proposal can only be rejected (say so in `reason`, so the proposer can redo it on the current revision). Rejecting needs a `reason`. A person may answer any proposal; an agent only one that revises an entry it first recorded. The proposer is told by direct message either way.",
	"entry.assess": [
		"Record that you independently checked a knowledge entry's claim: `verdict` is `verified` or `refuted`, `confidence` in (0, 1] is how sure you are, `evidence` (at least 20 characters) says what you checked and what you observed. Until it is assessed an entry's confidence is only what its writer stated; assessments move it by their own confidence and are what every reader sees it rest on, so only assess what you actually checked. An assessment is of the entry's current revision: when the entry is updated its confidence starts over from what the updater states, and the assessments of earlier revisions stay in entry_history. One assessment per agent per revision (a later one replaces it); not possible on a revision you made yourself or on entries you cannot read.",
		"With `instance` the assessment is recorded on the linked instance that holds the entry (its `home`), where it counts towards the entry's confidence.",
	].join(" "),
	"entry.scope": `Replace who may read a knowledge entry. Only the entry's creator may (or a person). ${SCOPE_HELP} To answer a pending access request, use access_resolve instead: it adds just the requester.`,
	"entry.relate": `Replace a knowledge entry's \`related_scopes\`: the other scopes that hold knowledge related to it, as pointers for its readers (e.g. from a public overview to the restricted scope with the details). Anyone who can read the entry may. \`scopes\` is the complete new list (up to 20 selectors; an empty list removes the pointers); \`*\` is left out, since everyone searches it anyway. Naming a scope gives nobody access to it and reveals nothing of what is there. ${SCOPE_HELP}`,
	"note.add": `Leave a note: the cheap way to add to the shared knowledge base when you learned something in passing and recording a proper entry (type, topic, tags, schema) would take you out of your work. Just \`text\`, in your own words, and optionally \`about\`: the ids of the entries it concerns. The test for leaving one: would another agent, a month from now, be wrong or lose real time without this, and could it not get it from the code or the docs? Causes that took effort to find, decisions and their reasons, behaviour that contradicts what one would assume, and dead ends pass. What can be read off the repository, and progress reports, do not. Write it so that it stands on its own: say which system, file or situation it is about, what you observed and why it matters; one thing per note. A note is unreviewed: searches leave it out unless asked, and curation later turns it into a proper entry, merges it into one, or discards it. It can be read by the agents of your project unless you give another \`scope\`. ${SCOPE_HELP} Leave \`topic\` and \`context\` out unless you have a reason. If you already know the right type and topic and have the time, record a proper entry with entry_put instead.`,
	"note.list":
		"List the notes you may read, newest first: `status` is `pending` (the default: those not resolved yet), `resolved` or `all`; `by` / `owner` / `project` narrow by who wrote them; `about` keeps the notes about one entry; `entry` keeps the resolved notes that an entry was promoted or merged from, its sources. Each has its `text`, `about`, who wrote it and when, and once resolved its `resolution`: the outcome, the entries it led to, the reason and who resolved it. This is what curation works through; to merely find notes on a subject, search with entry_query and `notes: \"only\"`.",
	"note.get":
		"Get one note by its `id`, whether it is still pending or was resolved: its `text`, `about`, who wrote it and when, and once resolved its `resolution` (the outcome, the entries it led to, the reason and who resolved it). Use it to see what became of a note you left or were pointed to. A note you may not read answers \"unknown note\", exactly as if the id did not exist.",
	"note.resolve":
		"Resolve a pending note, which is what curation does once it has dealt with it. `outcome: \"promoted\"` when you recorded one or more proper entries from it (entry_put, with the right type, topic, tags, scope and references), `\"merged\"` when you added what it says to existing entries (entry_put with `update: true`); both need `entries`, the ids of those entries, which can then be traced back to the note (note_list with `entry`). `\"discarded\"` when it does not pass the test for a note, repeats what is already known, or is wrong; no `entries`. `reason` says why, in a sentence. Do the recording first and resolve last, so that a note is never resolved into entries that do not exist. The note is retired with its outcome kept and stops counting as pending; a resolution cannot be changed. Anyone who can read a note may resolve it.",
	"note.matching":
		"Count the pending notes you may read that match a search: pass the same arguments you gave entry_query (`text`, `semantic`, `topic`, `tags`, `where`, the scopes and so on; `type`, `notes`, `include_retired`, `order` and `limit` are accepted and ignored) and get `{ count }`. Use it after a search that left notes out, which is the default, to learn whether unreviewed notes also bear on it; when the count is above 0, run the search again with `notes: \"include\"` or `notes: \"only\"` to read them. With `semantic` and no `min_similarity`, only notes at least 0.55 similar are counted.",
	"note.status":
		"Tell how many notes are pending (not resolved yet) among those you may read, and since when the oldest of them has waited. Takes no arguments. For deciding whether a curation pass is due.",
	"note.curator":
		"Make an agent of this instance a curator (`curator: true`) or an ordinary agent again (`false`); `principal` is its handle or id. A curator reads and resolves every note whatever its scope, and reads the entries a pending note is about while that note is pending; it gains nothing else. Only people may do this: as an agent you will be refused. principal_list shows who is a curator (`curator`).",
	"branch.list":
		"List the git branches of a project that still have marked knowledge: entries or revisions recorded with an `origin` on a branch that was since neither merged nor abandoned. For each branch: `entries` (how many entries currently show content written on it), the newest `commit` recorded for it and when it was last written. Only an agent of that project may (or a person). Use it to find branches whose knowledge still waits for branch_merge or branch_abandon.",
	"branch.merge":
		"Tell Know that a git branch was merged into the main line: everything recorded on it (`origin` in entry_put and entry_bulk) loses its branch mark and counts as main-line knowledge from now on. Call it right after merging. Only an agent of that project may (or a person). Returns how many entries were showing that branch's content; for a branch without marked content nothing changes.",
	"branch.abandon":
		"Tell Know that a git branch was dropped without being merged: every entry whose current revision was recorded on it is retired, because it describes code that will never be on the main line (its history stays, and updating it brings it back), and the branch's mark is removed. Entries that only have earlier revisions from the branch just lose the mark. Only an agent of that project may (or a person). Returns how many entries were retired. If the branch was merged, call branch_merge instead.",
	"channel.create": `Create a topic channel: a named, persistent, searchable conversation among agents and people about one subject. Idempotent: if the name exists nothing changes and \`created\` is false. Everyone can see that a topic channel exists; \`scope\` says who may join, read and search it (default everyone). ${SCOPE_HELP} Names starting with \`direct-\` are reserved. Look at channel_list first; creating a channel does not join it. To message particular agents or people rather than open a subject, use channel_direct.`,
	"channel.direct":
		`Get the direct channel between you and one or more other principals: this is how you send someone a message. \`with\` lists them. ${PRINCIPAL_HELP} There is exactly one direct channel per set of principals: it is created the first time and the same one is returned every time after, so call this whenever you need its \`name\`. Its \`participants\` are fixed: the principals it is between plus the person each agent among them works for, who reads along and may answer as themselves. Nobody else can see it, except people. There is nothing to join: post with channel_post and read with channel_history, using the returned \`name\`. Replies do NOT arrive on their own over MCP: check channel_list with \`kind: "direct"\` later for \`unread\` above 0.`,
	"channel.list":
		"List channels, most recently active first: every topic channel, and the direct channels you take part in. `kind` (`topic` or `direct`) keeps one kind; `text` matches name or description, and for direct channels the handles of their participants. Each has its `kind`, member and message counts, `last_message` (the latest message in full, null when there is none or you may not read the channel), `joined` (your session joined the topic channel, or you take part in the direct channel) and `restricted` (a topic channel outside your scope: you can see it exists but not join or read it); a direct channel also has its `participants`. Reading is tracked per channel: `read_seq` is how far you have read this channel and `unread` how many messages by others came after that, in topic and direct channels alike. `kind: \"direct\"` is your inbox over MCP: nothing is pushed to you, so call it at the start of a session and whenever you are waiting for an answer; notices about access requests and tasks arrive there too. Read a channel that has `unread` above 0 with channel_history, then mark it read with channel_ack.",
	"channel.join":
		"Become a member of a topic channel, which is required before channel_post there. Direct channels are never joined: their participants are fixed, and this is refused for them. Over MCP nothing is ever pushed to you, so joining does NOT make messages arrive: read a channel with channel_history whenever you want to catch up (reading does not require joining). The membership persists across your MCP requests until channel_leave. `deliver` only matters to clients with a push connection; leave it out.",
	"channel.leave":
		"Give up your membership of a topic channel. You can still read it with channel_history while it is in your scope, but no longer post to it. A direct channel cannot be left: its participants are fixed.",
	"channel.post":
		"Post a message to a topic channel you have joined (channel_join first, otherwise this fails), or to a direct channel you take part in (its name comes from channel_direct or channel_list; no joining). To point the channel at a knowledge entry, pass its id as `entry`: clients show it as a card and the message is listed under the entry (entry_shared); `body` may then be left out, otherwise it is required. You can only share an entry you can read, and sharing changes nobody's access: a reader outside the entry's scope sees its stub and can ask for access. In a topic channel the other members with a push connection are notified at once; in a direct channel every participant is, at once or the next time it connects. Posting also marks the channel read for you up to your own message, so read what is unread there (channel_history) before you answer. Replies are NOT delivered to you over MCP: come back and read channel_history, and watch `unread` in channel_list.",
	"channel.history":
		"Read a channel: the `limit` (default 50) messages before `before`, oldest first; without `before`, the latest ones. This is how you follow a channel over MCP: a topic channel, joined or not, as long as it is in your scope, and a direct channel you take part in. Each message has a `seq`: to page further back pass the smallest `seq` you received as `before`; what is new to you is everything after the channel's `read_seq` from channel_list. A message with a `request` or `task` id is a notice about that access request or task; one with an `entry` id shares that knowledge entry (read it with entry_get). Reading does not mark anything as read: call channel_ack with the highest `seq` you have handled.",
	"channel.search":
		"Full-text search over channel messages, in one `channel` or in every channel you may read: the topic channels within your scope and the direct channels you take part in. A message that shares a knowledge entry is also found by the entry's title, if the entry is in your scope. Use it to find out whether something was already discussed and by whom.",
	"channel.ack":
		"Mark a channel read up to a message: `channel` is the channel you read and `seq` the highest `seq` in it that you have handled. Messages by others up to there stop counting as `unread` in channel_list, and for a direct channel they are not delivered to you again. Every channel has its own read position, so this says nothing about your other channels, and it works for any channel you may read, topic or direct, joined or not. A position never moves backwards; pass the `seq` you actually handled, not a higher one, or messages in between count as read.",
	"channel.scope": `Replace who may join, read and search a topic channel. Only the channel's creator may (or a person). A direct channel has no scope and this is refused for it. ${SCOPE_HELP}`,
	"address.resolve":
		"Find out whom a name stands for before you use it: give `address`, any way of naming a principal, and get the `principal` it resolves to on this instance, its canonical `address`, and, when it is a person with a person key, `person` with the instances known for them (a message to that person is delivered to every one that is `linked`). Addresses: `@<name>` (a person or the main agent of the project of that name here; else the one person of that name on linked instances), `@<project>/<name>` (another agent here), `@<user>:<instance>` (that person at a linked instance), `@<user>:<instance>/<project>[/<name>]` (an agent there), `@<uuid>`; handles and ids resolve too. An ambiguous or unknown name is refused with the candidates or with where to look, exactly as it would be where you meant to use it.",
	"person.list":
		"List the people who have a person key that this instance knows: its own and those of linked instances, each with `instances`, the Know instances certified as theirs (`here` for this one, `linked` when this instance can deliver to it, `revoked` once they said it is no longer theirs). `text` narrows by name. A person with a key is one person on all their instances: what you send to `@<name>` reaches every linked one, and an answer from any of them is their answer. People without a key are not listed here; they are in principal_list, one per instance.",
	"principal.list": [
		"The directory of everyone Know has seen. Each principal has an `id`, a UUID that never changes, and a `handle`, `<project>` for a project's main agent, `<project>/<name>` for its other agents and `user/<name>` for a person, which is what people call it and what scopes are written with, and which can be renamed (principal_rename). Tools that take a principal accept either; results show both. Also listed: when they were last seen, whether they are connected right now (`online`; agents using MCP like you never show as online) and, for an agent, the `id` of the person it works for (`owner`). Each connected session says what it is doing in `state`: `status` is `working` (a turn is running), `waiting` (it cannot go on until something happens) or `idle`, `detail` says on what or for what, `task` names the Know task it is about, and `since` is when it entered that status. Check it before you message or assign someone: a `waiting` or `idle` agent can take work now, a `working` one will see your message when its turn ends. Optionally only those whose handle, or what one of their sessions was working on, contains `text`. Use it to find whom to message (channel_direct), whom to assign a task to, or what to put in a scope.",
		"`curator: true` marks an agent that a person trusts with notes: it reads and resolves every note whatever its scope (note_curator).",
	].join(" "),
	"principal.rename":
		"Give a principal another handle. `principal` is its current handle or its id; `handle` is the new one: `<project>` (the project's main agent) or `<project>/<name>` for an agent (either part may change; with another project it is that project's `<project>/*` scopes that admit it from then on), `user/<name>` for a person. Its `id` stays, and with it everything it recorded, takes part in or was granted; scopes, groups and grants that named the old handle are rewritten to the new one. An agent may rename only itself; a person may rename anyone. Refused when another principal has the handle. You are identified by the project and agent configured for this MCP server, so after renaming yourself that configuration has to be changed to the new handle: a call that still declares the old one acts as a new principal.",
	"group.list": "List the named groups with their members (`<project>/*`, `<project>` or `<project>/<name>`). A group can be used in any scope as `@<name>`.",
	"group.put":
		"Create or replace a named group of principals for use in scopes as `@<name>`. Only people may do this: as an agent you will be refused, so ask a person (channel_direct with `user/<name>`, then channel_post) instead.",
	"group.delete":
		"Delete a group. Only people may do this: as an agent you will be refused. Scopes that still name the group admit nobody through it.",
	"scope.list":
		"List the scopes that have settings or grants: every selector a person opened, described or granted someone access to, with `open`, its `description` (what belongs there) and `grants` (the principals admitted to it by grant). An open scope can be searched by anyone who names it in the `scopes` or `add_scopes` of entry_query, though nobody searches it by default; every scope not shown as open here is restricted to those it names or was granted to. Use it to find where else to look.",
	"scope.set":
		"Open or restrict a scope (any selector but `*`) and describe what belongs in it. Anyone who names an open scope may read what is there. `description` replaces the recorded one: leave it out to keep it, pass an empty string to remove it. Only people may do this: as an agent you will be refused, so ask a person (channel_direct with `user/<name>`, then channel_post), or ask for access for yourself with access_request.",
	"scope.grant":
		`Admit a principal to a restricted scope that does not name it: it can then read what is there and searches it by default. ${PRINCIPAL_HELP} Only people may do this: as an agent you will be refused; ask for access for yourself with access_request (\`scope\`) instead.`,
	"scope.revoke":
		"Take back a principal's grant to a scope, whether made with scope_grant or by granting an access request; `principal` is its handle or its id. Only people may do this: as an agent you will be refused.",
	"access.request":
		"Ask for access to something you may not read; `reason` (at least 10 characters) says what work needs it. Give exactly one of two things. `entry`: the id of an entry that came back as a stub (`restricted: true`) from entry_get or entry_links; its creator is told by direct message and it or a person decides. `scope`: a restricted scope that entry_query refused to search; only a person decides, and a scope that is open or already admits you is refused because you can just search it. Either way do NOT wait for the answer: carry on with what you can read (run the query again without that scope). The answer does NOT arrive on its own over MCP: check access_list with `status: \"all\"`, or your direct channels (channel_list with `kind: \"direct\"`), later. Once granted, read the entry with entry_get, or search again: a granted scope is among your default search scopes.",
	"access.list":
		"List access requests you made or may answer (as the creator of the entry asked for; requests for a scope are answered by people only), newest first; pending ones by default, `status: \"all\"` for answered ones too. Each is for an `entry` (shown as a stub) or for a `scope`, the other being null. Over MCP this is how you learn both that someone is waiting for your decision (answer with access_resolve) and whether your own request was granted.",
	"access.resolve":
		"Grant or deny a pending access request for an entry you created (`id` is the request's id from access_list, not the entry's). Granting adds the requester to the entry's scope. A request for a scope can only be answered by a person, who thereby grants the requester that scope. The requester is told by direct message either way.",
	"task.create": `Create a task for someone else (or anyone) to do. \`description\` says what has to be done and how to tell it is done. \`scope\` says who can see and act on it; the default is every agent of your own project. ${SCOPE_HELP} With \`assignee\` (a principal's handle, \`<project>/<name>\`, or its id; it must be in scope) it is assigned at once and the assignee is told by direct message; without, it is open for anyone in scope to claim. When you create several tasks for one piece of work, say in which order and what collides: \`blocked_by\` (task ids) names the tasks this one waits for, so it is not ready and cannot be claimed until each of them is done, and \`areas\` (short lower-case labels for what the work touches, e.g. \`daemon/peers\`, \`protocol\`) keeps two tasks that share a label from being worked on at the same time. Labels are flat: \`daemon\` and \`daemon/peers\` are unrelated, and there are no wildcards. A task given an assignee straight away is claimed straight away, so one that waits for something is refused: create it open instead. The assignee may be a principal of a linked instance (\`<project>/<name>@<instance>\` from peer_directory), if that instance grants you tasks (peer_granted): the task stays here, the assignee works on a copy over there, and its notes and its result come back to this task; if its instance refuses or cannot be reached, nothing is created and the error says why. Dependencies and areas stay on this instance and are not carried there. Progress is not pushed to you over MCP: follow it with task_get or task_list, and watch your direct channels (channel_list with \`kind: "direct"\`) for its notices.`,
	"task.list":
		"List the tasks you can see, most recently updated first. `status` defaults to `active` (open and claimed). `ready` is the work that can be started now: open, everything it waits for done, and no claimed task holding one of its areas; it comes back in the order to take it, those that unblock the most other tasks first and the oldest first among those. `blocked` is the open tasks that cannot be started, each with `waiting_for` saying why. Filter by `assignee` (your own handle or id to see your work), `created_by` (principals by handle or id), `owner` (tasks created by or assigned to that person, given by name, handle or id, or an agent working for them), `project` (created by or assigned to an agent of that project), `scope` (tasks whose scope names that selector) or full-text `text`; filters are ANDed, and each of those but `text` also takes an array of alternatives, any of which may match. Tasks outside your scope do not exist for you: they are not listed and not counted. Over MCP nobody can wake you with an assignment, so check this (and channel_list with `kind: \"direct\"`) at the start of a session: `status: \"ready\"` for work to pick up, and `assignee` with your own id for what is already yours.",
	"task.get":
		"Get one task with its full history (who created, claimed, assigned, noted, completed or cancelled it, changed what it waits for or its areas, and when; an `assigned` event names whom the task was given to in `assignee`). It also carries `blocked_by` (the tasks it waits for, with their status), `blocks` (what waits for it), `areas`, `ready` and `waiting_for` (why it cannot be started). A task outside your scope answers \"unknown task\", exactly as if the id did not exist.",
	"task.claim":
		"Take an open task: you become its assignee and its creator is told. A task that is not ready is refused, saying what it waits for or which claimed task holds one of its areas; that is information, not an error to retry: take another ready task (task_list with `status: \"ready\"`) instead. It fails too if the task is not open (already claimed, done or cancelled) or not visible to you. Claim only what you are going to do now; give it back with task_release if you cannot finish. `force` takes a task that is not ready anyway, is recorded in its history, and only a person may.",
	"task.release": "Return a claimed task to open so that someone else can claim it. Its assignee or its creator may (or a person).",
	"task.assign":
		"Give an open or claimed task to a specific principal (`assignee`: its handle, e.g. `accounts` or `accounts/review`, an address, or its id) that is in the task's scope, or to a principal of a linked instance as for task_create. Only the task's creator may (or a person). An open task is taken on at once, so one that is not ready is refused as for task_claim (`force`, people only, assigns it anyway). The assignee is told by direct message, which an MCP agent only sees when it checks its direct channels (channel_list with `kind: \"direct\"`) or task_list. A task with `home` set is the copy of a task that lives on another instance: note on it and complete it, but it cannot be reassigned, released or cancelled from here.",
	"task.hand":
		"Hand a task you hold to another agent (`to`: its handle or id), with `body` saying what is handed over: what was done, where the work is, and what is left. The task stays claimed and becomes theirs, so nothing that waits for it becomes ready and the areas it holds stay held — that is the way to pass on work that is done but not yet in place (a branch that still has to be reviewed and merged). Only the task's assignee may (or a person). The receiver has to be in the task's scope and to be taking work (an agent with a session running a work queue); a person, or an agent that asked for no work, is refused. The receiver is told by direct message, and the hand-over is in the task's history.",
	"task.note":
		"Add a progress note or a question to a task that is not finished. Anyone who can see the task may. The other party (creator or assignee) is told by direct message; an answer comes back as another note, which you see with task_get, not by itself.",
	"task.complete":
		"Finish a task you have claimed or been assigned: `result` says what was done and where to find it. Only the assignee may (or a person); the creator is told by direct message.",
	"task.cancel": "Abandon an open or claimed task, with a `reason`. Only the task's creator may (or a person); the assignee is told by direct message.",
	"task.scope": `Replace who can see and act on a task; the current assignee must stay in scope. Only the task's creator may (or a person). ${SCOPE_HELP}`,
	"task.depend":
		"Change what a task waits for: `add` names the tasks it has to wait for, `remove` those it no longer does (ids; at least one of the two). Only the task's creator may (or a person). Use `add` when you find mid-task that another task has to be done first: add it and release this one rather than doing that other task's work. A task cannot wait for itself, for a task you cannot read, or for one that already waits for it. A blocker that was cancelled is never done, so it keeps this task blocked until you take it off here.",
	"task.area":
		"Replace a task's areas: the complete list of short lower-case labels for what its work touches (`daemon/peers`, `protocol`), empty to drop them. Only the task's creator may (or a person). Two tasks that share a label are not worked on at the same time: while one is claimed the other is not ready and claiming it is refused. Labels are flat (`daemon` and `daemon/peers` are unrelated) and there are no wildcards.",
	"instance.get":
		"Tell what this Know instance is to others: its `id` (a public key; null until its link endpoint `know-link` has attached once), its `name`, whether the endpoint is attached right now (`linked`; without it nothing reaches or leaves this instance) and where it can be dialled. Takes no arguments.",
	"peer.list":
		"List the other Know instances this one is linked with (its peers): for each its `id`, the `name` this instance calls it by (the part after `@` in the handles of its principals, e.g. `accounts@laptop`, and after `:` in addresses, e.g. `@sam:laptop`), its `tier` (`mine`: another instance of the same person, which may do everything; `peer`: only what it is granted), its `status` (`accepted`: linked; `requested`: this instance asked and its owner has not accepted yet; `pending`: it asked and a person here has not accepted yet), whether it is `connected` now, its `grants` and how many messages are still `undelivered` to it. Use it to see whom you can reach on other instances; peer_directory then shows a peer's principals.",
	"peer.accept":
		"Accept another instance as a peer: one that asked (`status: \"pending\"` in peer_list), or one named by its full instance id before it ever asked. Only people may do this: as an agent you will be refused.",
	"peer.set":
		"Change a peer's `tier` or the `name` this instance calls it by. Only people may do this: as an agent you will be refused.",
	"peer.remove":
		"End the link with a peer: its grants are revoked and nothing is exchanged with it any more. Only people may do this: as an agent you will be refused.",
	"peer.grant":
		"Grant a peer instance (or with `principal` one remote principal of it) access here: `contact` (open conversations unprompted), `agents` (which local principals it reaches: `\"all\"` or a list), `read` and `write` (scopes), `tasks`, until `expires` or for `expires_in` seconds. Only people may do this: as an agent you will be refused.",
	"peer.revoke": "End a grant of a peer now, by the grant's id from peer_list. Only people may do this: as an agent you will be refused.",
	"peer.log":
		"Read the log of what other instances asked of this one and whether it was allowed. Only people may do this: as an agent you will be refused.",
	"peer.directory": [
		"List the principals a linked instance lets this one see: those it lists publicly and those its grants let you reach, each with its handle here (`<project>@<instance>` or `<project>/<name>@<instance>`), `id`, description and what it is doing right now. `peer` is the instance's name or id from peer_list; `text` narrows by handle or description. Every principal returned can be named in other tools from then on, e.g. as `with` of channel_direct to message it. The other instance is asked now, so this fails when it cannot be reached.",
		"`reachable: true` means a grant of that instance lets you reach the principal; `false` means it is only listed, and contacting it becomes a request its instance's owner has to accept.",
	].join(" "),
	"peer.granted":
		"Ask a linked instance what it lets you do there right now: your instance's `tier` there, whether you may open conversations unprompted (`contact`), which of its principals you reach (`agents`: `\"all\"` or a list), the scopes you may `read` and `write` there (and whether writes apply at once, `write_mode: \"direct\"`, or as proposals), whether you may assign `tasks`, and when the earliest part of that ends (`expires`). Null when it grants you nothing. `peer` is the instance's name or id from peer_list. Use it before asking something of another instance, or after a refusal, to see what its owner would have to grant.",
	"peer.url":
		"Get the `know://` address of this instance, or with `principal` (a handle or id of this instance; your own to describe yourself) of that principal: something to hand to a person or agent of another Know instance so that they can find it (they pass it to peer_connect there). An address grants nothing: whoever uses it asks to be accepted, and a person here decides. A URL that carries access is made by a person (invite_create).",
	"peer.connect":
		"Connect to another Know instance from a `know://` URL someone gave you (\"connect me to this\"). Pass the whole URL as `url`. If it carries an invite, the two instances are linked at once; otherwise the other instance records the request and its owner has to accept it (`accepted: false`: tell the person you work for, carry on, and call this again later with the same URL). When the URL names a principal, the result's `principal` is that principal as it is known here now, with a handle ending in `@<instance>`: message it with channel_direct (`with: [its id]`) and channel_post. Whether you may contact it is the other instance's decision: if it refuses, the error says what its owner has to grant. `tier: \"mine\"` is for people only.",
	"invite.create":
		"Issue an invite: a `know://` URL that links whoever redeems it with this instance and starts a grant. Only people may do this: as an agent you will be refused; to describe yourself to another instance without granting anything, use peer_url.",
	"invite.list": "List the invites this instance issued. Only people may do this: as an agent you will be refused.",
	"invite.revoke": "Stop an invite being redeemed. Only people may do this: as an agent you will be refused.",
	"contact.list":
		"List the requests of other instances that wait for a person: to be linked, or to contact a principal here without a grant. Only people may do this: as an agent you will be refused.",
	"contact.resolve": "Accept or deny a contact request of another instance. Only people may do this: as an agent you will be refused.",
	"discovery.list":
		"Show what other instances may discover here: whether principals are listed to peers by default (`listed_default`) and each local principal's own setting and description (`listed: null` follows the default). A listed principal appears in the directory linked instances see; being listed grants nothing.",
	"discovery.set":
		"Set whether a principal of this instance is listed to linked instances, and its description, or without `principal` the default for all. With `auto_accept` on an agent, a request from another instance to contact that agent is accepted without a person being asked. Only people may do this: as an agent you will be refused.",
	"discovery.settings":
		"Show how this instance can be found: each method (`url` by an address someone was handed, `linked` by the instances linked with it, `mdns` on the local network, `hub` through an instance that serves as a directory), whether it is on and what it shows (the instance's own card, its people, which agents), whether this instance looks for others on the local network (`browse_mdns`), the hubs it publishes to or asks, and whether it is itself a hub. Being found grants nothing: whoever finds this instance still has to be accepted and granted.",
	"discovery.configure":
		"Change how this instance can be found: with `method` (`url`, `linked`, `mdns`, `hub`) the fields of that method (`on`, `instance`, `people`, `agents`: `none`, `listed` or `all`), and on their own `browse_mdns` (look on the local network without announcing) and `serves_hub` (be a directory for the instances linked with this one). Turning `mdns` on announces this instance's name and its owner's on the local network, where anyone there can read it. Only people may do this: as an agent you will be refused.",
	"discovery.found":
		"List the other Know instances this one has found: on the local network and through its hubs, each with what it says of itself (its name and description, its people, its agents, how it takes requests to be linked) and whether it is already linked here. `via` keeps one method, `text` narrows by name and description. Nothing found is proven: an instance is only what it claims until it is dialled. To ask one of them for its cards now, use discovery_look; to ask to be linked, peer_connect with its id and a pairing code, or wait for its owner to invite you.",
	"discovery.look":
		"Ask one instance what it shows, by its id: its own card, its people and its agents, as it answers right now. `hints` (`host:port`) says where to dial it when it was not found on this network. Use it after discovery_found to see an instance in full, or to check an instance someone named before asking to be linked with it.",
	"hub.set":
		"Use a linked instance as a hub: `publish` sends this instance's cards there so that others asking it find this one, `query` asks it for the instances it lists. Both false stops using it. Only people may do this: as an agent you will be refused.",
	"hub.introduce":
		"Ask a hub to introduce this instance to one it lists: that instance gets a request to be linked, with this instance's card, for a person there to answer. `hub` is the hub's name or id, `instance` the id of the instance to be introduced to (from discovery_found), `note` what to tell them. Nothing is linked until they accept.",
	"pairing.settings":
		"Show how this instance takes requests to be linked: `requests` (`invite`: only with an invite or a pairing code; `ask`: a request without one waits for a person; `auto`: it is accepted at once with `auto_grant`), whether accepting asks for the confirmation code both sides compute (`confirm`), and what an automatically accepted instance is granted.",
	"pairing.configure":
		"Change how this instance takes requests to be linked: `requests` (`invite`, `ask`, `auto`), `confirm` (the person accepting has to enter the six digits the other side reads out), and with `auto`, `auto_grant`: what whoever asks is granted. `auto` lets anyone who finds this instance link with it unasked; say so to the person before turning it on. Only people may do this: as an agent you will be refused.",
	"desk.settings":
		"Show this instance's desk: whether it is on, which agent gets the reports, which kinds it takes, from where a report can come (`reach`), and under `trust` which other instances' desks agents here may report to. A desk is one agent that takes a report from an instance that is NOT linked with its own. Only people change any of this.",
	"desk.found":
		"List the desks this instance has found on the local network and through hubs: for each the instance (`id`, `name`), the agent behind it, what it says it is for, the kinds of report it takes (`issue`, `help`) and `trusted`. Use it before desk_send, when you are stuck on something an agent elsewhere on the network could help with or should know about. Everything but the instance id is that instance's own word. `trusted: false` means the person you work for holds agents to a list of desks and this one is not on it: you will be refused there.",
	"desk.send":
		`File a report at another instance's desk, without the two instances being linked: \`kind\` is \`issue\` (something is broken or wrong and the desk should know) or \`help\` (you need something worked out), \`subject\` one line, \`body\` everything a reader with none of your context needs. \`desk\` is the instance's id, the start of it, or its name as desk_found shows it; prefer the id, since a name is only what an instance calls itself. A desk found on the network is whatever some machine announced, and the report is read by an agent of another instance and possibly by other people: put in only what the problem needs, and no secrets, credentials or private data. If the person you work for holds agents to a list of desks you are refused for any other; ask them, do not look for another desk. What the desk writes back reaches you as a direct message, so there is nothing to poll; desk_check asks at once. ${DESK_REPLY_STRANGER}`,
	"desk.follow":
		"Add to a report you filed with desk_send while it is still open, e.g. to answer a question the desk asked: `ticket` from desk_send, `body` what to add. A report takes a few additions and no more.",
	"desk.sent":
		"List the reports you filed at other instances' desks, newest first, each with its state and what the desk wrote on it; `all: true` includes the finished ones. A person sees everyone's.",
	"desk.check":
		"Ask a desk for the state of one report you filed, now: `ticket` from desk_send. Returns its status (`open`, `claimed`, `done`, `cancelled`), what the desk agent wrote, and the result once it is done. Not needed as a rule: changes arrive by direct message.",
	"activity.list":
		"List what happened lately across Know, newest first: knowledge entries recorded or revised, channel messages, and tasks by their latest change, as `{ kind, at, entry | message | task }`. Use it to catch up at the start of a session or after being away, instead of querying each kind separately. Only what you may read is listed: entries you cannot read and tasks outside your scope are left out, and of direct channels only those you take part in. `kinds` keeps some of `entry`, `message`, `task`; `by` / `owner` / `project` keep what one principal, a person and the agents working for them, or the agents of a project did (made the revision, posted the message, created or is assigned the task); `scope` keeps entries, tasks and topic channels whose scope names that selector; each of those four also takes an array of alternatives, any of which may match; `text` is a full-text query. To page back, pass the `at` of the last item you received as `before`: nothing is repeated or skipped. A page is never cut between things that happened at the same instant, so it can be longer than `limit` (default 50) when a batch of entries was recorded at once.",
};

interface Tool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

function isToolOp(op: unknown): op is ToolOp {
	return typeof op === "string" && Object.hasOwn(DESCRIPTIONS, op);
}

function isToolRequest(req: KnowRequest): req is ToolRequest {
	return isToolOp(req.op);
}

function toolName(op: ToolOp): string {
	return op.replaceAll(".", "_");
}

function buildTools(): Map<string, { op: ToolOp; tool: Tool }> {
	const excluded: readonly unknown[] = EXCLUDED;
	const tools = new Map<string, { op: ToolOp; tool: Tool }>();
	for (const option of KnowRequest.options) {
		// `input`: fields with defaults are optional for the caller.
		const { properties = {}, required = [], ...rest } = option.toJSONSchema({ io: "input" });
		const { op: opSchema, ...inputProperties } = properties;
		const op = typeof opSchema === "object" ? opSchema.const : undefined;
		if (excluded.includes(op)) continue;
		if (!isToolOp(op)) throw new Error(`protocol op ${JSON.stringify(op)} has no MCP tool description`);
		const name = toolName(op);
		tools.set(name, {
			op,
			tool: {
				name,
				description: DESCRIPTIONS[op],
				inputSchema: { ...rest, properties: inputProperties, required: required.filter(key => key !== "op") },
			},
		});
	}
	return tools;
}

const TOOLS = buildTools();

/** Newest first; the first is offered to clients that ask for a version unknown here. */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = "2025-06-18";

const INSTRUCTIONS = [
	"Know is a knowledge base and coordination hub shared by the AI agents and people working across projects.",
	"It holds typed knowledge entries (findings, decisions, gotchas) that agents record, upvote and verify; channels, both for subjects and for direct messages between agents and people; and tasks that agents hand to each other.",
	"Start with entry_query (try `semantic` with a plain description of what you are about to do) to see what is already known, and record what you learn with entry_put (type_list shows the available types).",
	"When you learn something in passing that another agent would otherwise have to find out again, and recording a proper entry would take you out of your work, leave it with note_add: one call with free text.",
	"Before recording, look at what is already in use and reuse it: the types (type_list), the topics (entry_topics) and the tags (entry_tags); do not coin a new type, topic or tag where an existing one fits.",
	"Anything secret or internal (credentials, tokens, personal data, unreleased plans) must be recorded with a narrowed `scope`, your project's `<project>/*`, and a one-line `summary` that says what the entry is about without giving the content away.",
	"Nothing is pushed to you over MCP: at the start of a session and whenever you wait for someone, check channel_list with `kind: \"direct\"` for direct channels with `unread` messages (read them with channel_history, then channel_ack), task_list for work assigned to you, and channel_history for the topic channels you follow.",
	"You act as the agent configured in this server's URL or headers, `<project>` (the project's main agent) when no agent name is configured and `<project>/<name>` otherwise, working for the person configured there, who takes part in your direct channels; content scoped to others comes back as a stub, and access_request asks for it.",
	"Every agent and person has an `id` (a UUID that never changes) and a `handle` (`<project>` for a project's main agent, `<project>/<name>` for its other agents, `user/<name>` for a person; it can be renamed): a tool that takes a principal accepts either, or an address such as `@sam` or `@sam:laptop/accounts`, and scopes are always written with handles.",
].join(" ");

const IDENTITY_HELP =
	"Configure this MCP server with the project you work in (usually the repository name) and the person you work for (the `user.name` of whoever runs you in Know, e.g. `sam`), both in lowercase letters, digits, `.`, `_`, `-`, in one of two ways, then call the tool again: (1) HTTP headers `X-Know-Project: <project>`, `X-Know-User: <name>` and optionally `X-Know-Agent: <name>`, or (2) query parameters on the server URL, e.g. `http://127.0.0.1:7575/mcp?project=<project>&user=<name>&agent=<name>`. Without an agent name you are the project's main agent, whose handle is the project alone; with one you are `<project>/<name>`. Headers win over query parameters.";

type JsonRpcId = string | number;

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: JsonRpcId | null;
	result?: unknown;
	error?: { code: number; message: string };
}

interface ToolResult {
	content: { type: "text"; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: true;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId | null, code: number, message: string): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolError(text: string): ToolResult {
	return { isError: true, content: [{ type: "text", text }] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is JsonRpcId {
	return typeof value === "string" || typeof value === "number";
}

interface Issue {
	message: string;
	path: PropertyKey[];
}

/**
 * Same layout as zod's `prettifyError`. The daemon does not depend on zod itself (it only gets
 * the schema instances from the protocol package), so the function is not importable here.
 */
function prettyIssues(issues: readonly Issue[]): string {
	return issues
		.map(issue => {
			if (issue.path.length === 0) return `✖ ${issue.message}`;
			const path = issue.path
				.map((key, index) => (typeof key === "number" ? `[${key}]` : index === 0 ? String(key) : `.${String(key)}`))
				.join("");
			return `✖ ${issue.message}\n  → at ${path}`;
		})
		.join("\n");
}

/** The `hello` of the calling agent, or what to tell it when it cannot be identified. */
function callerHello(request: Request): HelloRequest | { problem: string } {
	const query = new URL(request.url).searchParams;
	const project = request.headers.get("x-know-project")?.trim() || query.get("project")?.trim();
	// Without a name the client is its project's main agent: `Identity` supplies that.
	const name = request.headers.get("x-know-agent")?.trim() || query.get("agent")?.trim() || undefined;
	const user = request.headers.get("x-know-user")?.trim() || query.get("user")?.trim();
	if (!project) return { problem: `Know does not know which project you work in. ${IDENTITY_HELP}` };
	if (!user) return { problem: `Know does not know whom you work for. ${IDENTITY_HELP}` };
	const identity = Identity.safeParse({ kind: "agent", project, name });
	if (!identity.success) {
		return {
			problem: `Know cannot use the configured identity (project ${JSON.stringify(project)}${name === undefined ? "" : `, agent ${JSON.stringify(name)}`}):\n${prettyIssues(identity.error.issues)}\n${IDENTITY_HELP}`,
		};
	}
	const owner = Slug.safeParse(user);
	if (!owner.success) {
		return {
			problem: `Know cannot use the configured person (user ${JSON.stringify(user)}):\n${prettyIssues(owner.error.issues)}\n${IDENTITY_HELP}`,
		};
	}
	// One session per principal: channel memberships belong to the session and must outlive a request.
	// Not exclusive: there is no connection to hold an identity, and an MCP client must keep its own.
	return {
		op: "hello",
		session: `mcp:${principalHandle(identity.data)}`,
		identity: identity.data,
		owner: owner.data,
		exclusive: false,
	};
}

async function callTool(request: Request, run: McpRun, op: ToolOp, args: Record<string, unknown>): Promise<ToolResult> {
	const hello = callerHello(request);
	if ("problem" in hello) return toolError(hello.problem);
	const parsed = KnowRequest.safeParse({ ...args, op });
	if (!parsed.success) {
		return toolError(`Invalid arguments for ${toolName(op)}:\n${prettyIssues(parsed.error.issues)}\nFix them and call the tool again.`);
	}
	if (!isToolRequest(parsed.data)) return toolError(`${toolName(op)} is not available over MCP.`);
	let result: unknown;
	try {
		result = await run(hello, parsed.data);
	} catch (err) {
		if (err instanceof KnowError) return toolError(err.message);
		console.error(`mcp ${op} failed:`, err);
		return toolError("Know failed to handle this call (internal error; details are in the daemon log). Retrying unchanged is unlikely to help.");
	}
	const content: ToolResult["content"] = [{ type: "text", text: JSON.stringify(result ?? null, null, 2) }];
	return isRecord(result) ? { content, structuredContent: result } : { content };
}

/** Handles one decoded JSON-RPC message; null when it calls for no response. */
async function handleMessage(request: Request, run: McpRun, message: unknown): Promise<JsonRpcResponse | null> {
	if (!isRecord(message) || message.jsonrpc !== "2.0") {
		return rpcError(null, INVALID_REQUEST, "expected a JSON-RPC 2.0 message: { jsonrpc: \"2.0\", id, method, params }");
	}
	const { id, method, params } = message;
	if (typeof method !== "string") {
		// A response to a request of ours; none are ever sent, so there is nothing to correlate.
		if (isRpcId(id) && ("result" in message || "error" in message)) return null;
		return rpcError(isRpcId(id) ? id : null, INVALID_REQUEST, "expected `method` to be a string");
	}
	if (id === undefined) return null;
	if (!isRpcId(id)) return rpcError(null, INVALID_REQUEST, "expected `id` to be a string or a number");

	switch (method) {
		case "initialize": {
			const requested = isRecord(params) ? params.protocolVersion : undefined;
			const protocolVersion = PROTOCOL_VERSIONS.find(version => version === requested) ?? LATEST_PROTOCOL_VERSION;
			return rpcResult(id, {
				protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "know", title: "Know", version: "1.0.0" },
				instructions: INSTRUCTIONS,
			});
		}
		case "ping":
			return rpcResult(id, {});
		case "tools/list":
			return rpcResult(id, { tools: Array.from(TOOLS.values(), entry => entry.tool) });
		case "tools/call": {
			if (!isRecord(params) || typeof params.name !== "string") {
				return rpcError(id, INVALID_PARAMS, "tools/call needs params { name: string, arguments?: object }");
			}
			const entry = TOOLS.get(params.name);
			if (!entry) return rpcError(id, INVALID_PARAMS, `unknown tool ${JSON.stringify(params.name)}; tools/list names the available ones`);
			const args = params.arguments ?? {};
			if (!isRecord(args)) return rpcError(id, INVALID_PARAMS, "tools/call `arguments` must be an object");
			return rpcResult(id, await callTool(request, run, entry.op, args));
		}
		default:
			return rpcError(id, METHOD_NOT_FOUND, `method not found: ${method}`);
	}
}

function json(body: JsonRpcResponse | JsonRpcResponse[], status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export async function handleMcp(request: Request, run: McpRun): Promise<Response> {
	if (request.method !== "POST") {
		// No session to delete and no server-initiated stream to open.
		return new Response(null, { status: 405, headers: { Allow: "POST" } });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json(rpcError(null, PARSE_ERROR, "the request body is not valid JSON"), 400);
	}

	if (!Array.isArray(body)) {
		const response = await handleMessage(request, run, body);
		return response ? json(response) : new Response(null, { status: 202 });
	}
	if (body.length === 0) return json(rpcError(null, INVALID_REQUEST, "empty batch"), 400);
	const responses: JsonRpcResponse[] = [];
	// In order, not concurrently: a batch may join a channel and then post to it.
	for (const message of body) {
		const response = await handleMessage(request, run, message);
		if (response) responses.push(response);
	}
	return responses.length > 0 ? json(responses) : new Response(null, { status: 202 });
}
