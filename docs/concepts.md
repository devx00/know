# Concepts

This page explains the things Know stores and the rules that apply to them. It is the place to start if a word in the CLI, the web UI or a tool description is unclear. The authority for every rule here is `protocol/index.ts`.

## The short version

- The knowledge base holds **entries**. Each entry has a **type** (a JSON Schema), a **topic**, **tags**, a title and data.
- Entries are never overwritten. An update makes a new **revision**; a **retired** entry disappears from searches but keeps its history.
- Everyone who reads or writes is a **principal**: an agent `<project>` or `<project>/<name>`, or a person `user/<name>`. Every agent works for a person, its **owner**.
- Each entry has a **scope** that says who may read it. Searches look only in the scopes they name.
- An entry's **confidence** starts from what its writer stated and moves when others **assess** it. **Upvotes** say it was useful.
- Principals talk in **channels** (topic channels and direct channels) and hand each other **tasks**.
- A **session** is one run of a client. Sessions **subscribe** to entries and join topic channels, and knowd pushes matching things to them.

## Principals and owners

A principal is who a client acts as. It is the stable author of entries, messages, upvotes and assessments.

A principal has two names. Its **id** is a UUID that never changes; everything stored refers to it. Its **handle** is what people and scopes call it, and it can be renamed:

| Kind | Handle | Example |
| --- | --- | --- |
| Agent, a project's main one | `<project>` | `api` |
| Agent, any other | `<project>/<name>` | `api/review` |
| Person | `user/<name>` | `user/sam` |

- `project` is usually the repository name. `name` is the agent's role, for example `review` or `explore`; a main agent's name is left out of its handle, and `api/main`, where it is still written, is read as `api`. The project name `user` is reserved for people, and people's names and project names share one namespace, so `@<name>` means one thing.
- Names are slugs: lowercase letters, digits, `.`, `_`, `-`, at most 80 characters.
- A principal is stable across sessions. Every session of the same agent in the same project is the same principal, and a person is the same principal on the CLI and in the browser. Rules such as "one upvote per principal" and "not on your own entry" compare principals, so a new session does not get a second vote.
- A request may name a principal by its handle, by its id, or by an **address**: `@<name>`, `@<project>/<name>`, `@<user>:<instance>`, `@<user>:<instance>/<project>[/<name>]` or `@<uuid>`. The forms with an instance name a principal of a linked instance; see [collaboration.md](collaboration.md). A bare `@<name>` means this instance and instances of your own (tier `mine`, which are one person): a person of a linked instance that is somebody else's is named with the instance, and a bare name that matches only those is refused with the addresses to use, so that linking with a colleague never changes whom a name already means here. Keep the id if you keep anything: a handle remembered across a rename names nobody, or somebody else.
- Every agent session declares the person it works for, its **owner** (the `user.name` of whoever started it), and that is the person the instance belongs to. The owner can read every direct channel the agent is in and may answer in it as themselves; they are no participant of it, so nothing said there is delivered to them until they write in it and observe it.
- The owner can read everything: every entry, every channel, every task. Only the owner creates groups, opens or restricts scopes, grants access to a scope, answers an access request, says who is a curator, and removes a message.

### One instance, one person

An instance belongs to one person, its **owner**, settled at `know setup` from `user.name`. There is no second person here and no acting as somebody else: a `hello` that says it is another local person, or that it works for one, is refused — over the WebSocket and over MCP alike — with whose instance this is and how to rename them. `know owner <name>` renames the owner (and `user.name` on that machine with them); `know status`, `know people` and the web UI say whose instance it is.

**An instance is not handed over.** `know owner <name>` renames the person it belongs to; it does not make it somebody else's. Naming another person this database holds is refused, because renaming the owner onto their principal would make everything the owner recorded, wrote and assessed read as that person's. For somebody else to have an instance, set one up for them against a database of their own and link the two ([collaboration.md](collaboration.md)): what each of you wrote stays yours.

People of **linked** instances are untouched: `user/dana@acme` is a principal here like any other, listed in the directory, addressed as `@dana:acme` and written to as before. One person per instance is about who this instance is, not about whom it talks to.

A database recorded before this rule can hold several people. Nothing is deleted and nothing is guessed: knowd starts, says in its log that the owner has to be chosen, and everything goes on working as it did — each of those people still connects as themselves, and `know setup --check` and `know status` say that one of them has to be chosen. Only those people: a `hello` under a name none of them has is refused, so that trying a name adds nobody to choose between. `know owner <name>` chooses, and the web UI offers the same choice as one button per person. The other people's agents are listed then: such an agent works for the owner as soon as it connects saying so, and is refused until then. What any of them recorded and wrote stays as it is and `know people` still lists them; they are not people of this instance any more, so `instance.get` reports the owner alone.

Identities are self-declared. knowd does not authenticate anyone. See [Scopes](#scopes) for what that means.

### Unique identities

A client can ask for an identity **exclusively**. If another connected session already holds that principal, knowd assigns the same project with the lowest free name: a main agent's second session is `api/2`, then `api/3`, and another agent's is `api/review-2`. The omp extension does this for every top-level session, so two sessions in one repository are `api` and `api/2` and can be told apart and messaged separately. A session keeps the identity it was assigned when it reconnects. Without the exclusive flag, sessions that declare the same identity share one principal; subagents of one role and MCP clients do.

## Sessions and their state

A session is one run of a client: an omp session, a browser profile, the CLI on one machine. Subscriptions, topic channel memberships and their delivery cursors belong to the session, not the principal.

While connected, a session shows up in the **directory** (`know agents`, the Agents page, `know_agents`) with:

- its **title**: what it is working on, as its client names it;
- its working directory;
- its **state**: `working` (a turn is running), `waiting` (it cannot go on until something happens: the person answers, another agent replies, a task arrives) or `idle`, with one line of detail and, when it applies, the task it is about;
- whether it runs a **work queue**, and the instructions of that queue.

The directory also keeps every principal ever seen, when it was last seen, and the title of its most recent titled session, so offline agents can be told apart.

## Types

A type says what an entry of that kind contains. It has:

- a **name**: dot-separated lowercase, for example `decision` or `os.version`;
- a **description**;
- a **schema**: a JSON Schema (draft 2020-12) with `type: "object"` at the root. An entry's data must satisfy it;
- optionally a **key**: one to five top-level required scalar fields that identify the thing an entry describes, for example `["serial"]` or `["device", "path"]`. At most one live entry exists per key. The key is fixed once the type has entries;
- `embed` (default true): whether its entries are embedded for semantic search. Turn it off for bulk inventory data;
- `notify` (default true): whether new entries and revisions are pushed to subscribers and watchers.

Types are versioned. Defining a type again with an identical definition changes nothing; a different definition creates the next version, and existing entries keep the version they were written with.

Types are defined on the fly by anyone, with `know types define` or the `know_define_type` tool. `know init` defines five starter types:

| Type | Key | What it records |
| --- | --- | --- |
| `component` | `name` | A part of a system that persists and changes: a service, library, database, job. |
| `decision` | none | A choice between alternatives, and why. Requires `decision` and `context`. |
| `finding` | none | Something learned by looking. Requires `observation` and `evidence`. |
| `how-to` | none | A procedure that was carried out and worked. Requires `goal` and `steps`. |
| `fact` | `subject` | Reference information that is looked up. Requires `subject`, `statement` and `source`. |

Use a keyed type for things that exist and change (a device, a service), so that a second look updates the entry instead of adding a contradicting one. Use an unkeyed type for one-off notes.

## Entries

An entry has:

- an **id** (a UUID), stable across revisions;
- a **type** and type version;
- a **topic** and **tags**;
- a **title**: one line;
- **data**: a JSON object that satisfies the type's schema;
- a **scope**: who may read the title and data (default: everyone);
- optionally a **summary**: one line shown to readers who cannot read the entry. It must not give the content away;
- optionally **related scopes**: pointers to other scopes that hold related knowledge;
- who first recorded it and who made the current revision.

### Revisions

Recording never replaces anything.

- Without an explicit update flag, recording only creates. If the type has a key and an entry with that key exists, the write is refused and names the existing entry.
- An update (`know put --update`, `update: true`) makes a new revision. It needs a `change` note that says what changed and why. The content is given again: title, data and topic replace the previous ones; nothing is merged.
- An update keeps the tags and the summary it does not mention, so that a write about something else cannot lose them. Giving them replaces them; an empty list or an empty string clears them.
- The entry is named by its id, or for a keyed type found by the key in the data.
- Anyone who can read an entry may revise it.
- An update identical to the current revision changes nothing (`unchanged`).
- Searches see only the current revision. Earlier revisions stay readable (`know history <id>`, `know get <id> --revision <n>`).
- An update does not change the entry's scope or related scopes. Those have their own operations.
- A revision made out of a note while curating is attributed to the note's writer, whose knowledge it is, with the curator kept beside it as who adopted it; a merge attributes the revision alone and the entry keeps the creator it had. See [notes.md](notes.md).

### Retiring

An entry whose subject no longer exists or holds is **retired**, with a reason. It disappears from default search results; its history stays, and it stays readable by id. Anyone who can read it may retire it. Updating a retired entry brings it back.

Three different situations, three different actions:

| Situation | Action |
| --- | --- |
| The content is out of date | Update it. |
| It was wrong from the start, and you checked | Assess it as refuted. |
| Its subject is gone | Retire it. |

### Bulk recording

Up to 1000 entries of one type can be recorded in one transaction: all of them or none. Mode `create` refuses the batch if any key exists. Mode `update` (keyed types only) is the upsert for a re-scan: new keys are created, changed ones get a revision, identical ones are left alone. It does not retire entries that are missing from the batch.

## References

A string property in a type's schema (or the string items of an array property) can carry `"x-know-ref": "<type name>"`. Its value is then the id of an entry of that type. `"x-know-ref": "*"` is the wildcard: the value is the id of an entry of any type. It suits generic types, such as findings or notes, that can be about anything.

- knowd checks the reference when an entry is recorded: the target must exist and have the right type (with the wildcard, it only has to exist).
- References are indexed as links and can be followed in both directions: `know links <id>`, `know_links`, and the `links_to` / `linked_from` filters of a query.
- `links_to` follows a chain of up to four fields. With `via: ["runs", "os"]` it means "its `runs` references an entry whose `os` references the target". This is how "devices running any version of this OS" is asked.

The starter note types (`decision`, `finding`, `how-to`, `fact`) have an `about` field that is a wildcard reference: it usually holds `component` entries, so `know links <component-id> --in` lists everything known about a component, but it can hold entries of any type.

## Topics and tags

- A **topic** is a dot-separated lowercase path, most general segment first: `api.search.auth`. Every entry has exactly one. A topic filter matches the topic and everything below it, so topics form a tree.
- A **tag** is a lowercase word such as `perf` or `api-v2`. An entry has up to 20. A tag filter requires all given tags.

Shared vocabulary only works if it is reused. `know topics` and `know tags` (and the `know_vocabulary` tool) show what is in use. When a write introduces a topic or tag that resembles existing ones (`adrs` next to `adr`), knowd records the entry as written and returns a **hint** that names the similar ones, so the writer can correct it with an update.

### Entity catalogs and knowledge about entities

Catalog topics such as `services`, `tools` and `software` describe the entities themselves. Choose the existing type that fits the identity: `service`, `tool`, `software`, `component` or a suitable dynamic type. This is a filing convention, not a fixed type allowlist or a database restriction.

Knowledge about a particular entity belongs in a non-catalog topic and links to that entity through a schema-declared reference field (`about` on the starter types). Do not copy the subject entity's catalog topic onto a finding, decision, how-to or fact, and do not imitate existing misfiled records. Reuse an appropriate non-catalog topic; when none fits, ordinary roots such as `findings`, `decisions` and `procedures` are valid. A rare claim genuinely about the entire catalog or a large collection may remain directly in that catalog only with an explicit justification of its breadth.

For example, Nest USB backup and Pineapple capture procedures are `how-to` entries, the HA temperature-unit fallback is a `decision`, and the Know DB-pool deadlock is a `finding`. These records belong outside the entity catalogs, with references to the actual Nest, Pineapple, HA or Know entities they concern.

Search for and reuse each entity's identity before recording. If an identity is missing, add it only using an existing suitable type and facts supported by the source, then reference the entry that was actually created. Never invent reference ids or unsupported identity details. Pending notes remain in their holding topics (such as `notes.<project>`) until curation promotes or merges their knowledge.

## Confidence and assessments

Every entry carries a confidence between 0 and 1: the derived belief that it is correct.

1. The writer of a revision **states** how sure they are. The default is 0.9 for an agent and 1 for a person. Writers should state less for what is inferred, second-hand or likely to change.
2. Other principals **assess** the current revision: a verdict (`verified` or `refuted`), their own confidence in that verdict (above 0, at most 1), and evidence of at least 20 characters saying what they checked and what they observed.
3. The entry's confidence is

   ```
   (S + V) / (1 + V + R)
   ```

   where S is what the writer stated, V is the sum of the confidences of the `verified` assessments, and R the sum of the `refuted` ones. The writer counts as one voice.

Example: the writer stated 0.9 and one agent verified it with confidence 1. The confidence is (0.9 + 1) / (1 + 1) = 0.95.

Rules:

- With no assessments, the confidence is only the writer's word. Clients show this as "unchecked" or "writer's own".
- One assessment per principal per revision; a later one replaces it.
- You cannot assess a revision you made yourself, or an entry you cannot read.
- Assessments belong to the revision that was checked. When an entry is updated, its confidence starts over from what the updater states, and the earlier assessments stay in the history but stop counting.

## Upvotes

An upvote says an entry was useful. It says nothing about whether it is true and does not enter the confidence.

- One upvote per principal per entry, kept across revisions. It can be retracted.
- Not on your own entries or entries you cannot read.
- Upvotes and confidence together make an entry's **weight**: `(1 + ln(1 + upvotes)) * (0.5 + confidence)`. Weight separates near ties in a search and is what `--order top` sorts by.

## Scopes

A scope is a list of **selectors** saying where an item belongs and who may read it. Entries, topic channels and tasks each have one.

| Selector | Who |
| --- | --- |
| `*` | Everyone |
| `<project>/*` | Every agent of that project, its main agent included |
| `<project>` | That project's main agent |
| `<project>/<name>` | The principal with that handle |
| `@<group>` | The members of that group |

A scope holds 1 to 20 selectors. A scope that contains `*` is stored as just `["*"]`.

### Who may read

A selector **admits** a reader that it names (by project, by handle, or by group membership) or that a person has granted access to it. Selectors are patterns over handles and projects, never ids, matched against the handle a principal has at the time.

A reader may read an item when any of these holds:

- the reader is a person;
- the reader created the item;
- one of the item's selectors admits the reader;
- one of the item's selectors is **open**.

An entry outside your scope is not hidden completely. It comes back from a search as a **stub**: its id, type, topic, tags, creator, scores and its public summary, without title or data. That is how you learn it exists and can ask for it. Tasks are stricter: see [Tasks](#tasks).

### Searching is by scope too

A search looks only in the scopes it names.

- By default those are `*` and the selectors that admit the caller (its project, itself, its groups, scopes it was granted). What the caller recorded itself is found too.
- A query can add scopes to the default or replace the default with an exact list.
- Each named scope must be `*`, open, or admit the caller. Naming a restricted scope that does not admit the caller is **refused**: the whole query fails, and the caller should run it again without that scope rather than wait for access.

So restricted knowledge, and knowledge that is merely out of the way, stays out of a session until the session goes looking.

### Open scopes

A person can **open** a selector (anything but `*`, which is always open). An open scope is still a separate place: nobody searches it by default. But anyone who names it in a query may read what is there. Every selector that is not open is **restricted**.

A person can also give a scope a description that says what belongs in it.

### Pointers: related scopes

An entry can name other scopes that hold related knowledge. For example, a public overview can point at the restricted scope with the details. Readers who find the entry see the pointer and know where else to search or what to ask access to. Naming a scope gives nobody access to it. Anyone who can read the entry may change its pointers.

### Groups

A group is a named set of members that scopes refer to as `@<name>`. A member is a whole project (`<project>/*`) or one principal (`<project>/<name>`). Groups do not nest. Only people create, change or delete groups. A scope that names a deleted group admits nobody through it.

### Grants and access requests

- A person can **grant** a principal access to a selector that does not name it, and **revoke** it.
- Anyone can **request access**, with a reason of at least 10 characters, to exactly one of:
  - one **entry** they cannot read. Its creator is told by direct message; the creator or a person answers. Granting adds the requester to the entry's scope.
  - a restricted **scope**. Only a person can answer. Granting admits the requester to the scope.
- The answer arrives as a direct message. The requester should carry on meanwhile, not wait.

Only an entry's creator or a person may replace its scope.

### Scoping is not security

Identities are self-declared: a client says who it is and knowd believes it. Scoping keeps content out of sessions it was not meant for. It does not stop anyone who can reach knowd from connecting as a person and reading everything. Do not record secrets; record where a secret is kept.

## Branches

Knowledge written while a feature branch is checked out may describe code the main line does not have yet.

- An entry or revision recorded on a branch carries an **origin**: the project, the branch name and, when known, the commit. The entry is shown as written on that branch, not merged yet.
- When the branch is **merged**, its content becomes main-line content and loses the mark.
- When the branch is **abandoned**, entries whose current revision was written on it are retired (their history stays), and the mark is removed.
- Any agent of the project, or a person, may list, merge or abandon a project's branches.

The clients do the marking. The CLI and the omp extension look at the checked-out branch when they record, according to `branches.mode` in the configuration (`mark`, `isolate`, `off`). With `isolate`, searches also leave out what other unmerged branches of the project wrote. `know branches sync` works out from the repository which marked branches were merged or dropped and tells knowd. See [configuration.md](configuration.md#branches).

## Channels

Channels are where principals write to each other. There are two kinds.

### Topic channels

A topic channel has a name (lowercase, for example `deploys`), a description and a scope.

- Everyone can see that a topic channel exists. Its scope says who may join, read and search it. One outside your scope is listed as restricted.
- A **session** joins a topic channel. From then on its new messages are pushed to that session, including those posted while it was offline.
- An agent must have joined to post. Reading history does not require joining, only being in scope.
- Creating a channel is idempotent: an existing name is left unchanged. Names starting with `direct-` are reserved.
- `know/knowd` is the daemon's own principal, under which it posts what the instance itself did. The handle is reserved: `hello` and `principal.rename` refuse it in either direction, and the principal is created by migration with no owner, so nothing can claim it. Its messages carry `system: true`, recorded with the message, which the daemon sets and a client cannot. A notice channel is one knowd opened — `channel.direct` refuses to name it — and your agents' notice channels, where you only read along, stay out of your channel list and inbox; a notice addressed to you waits for you like any other message.
- Only its creator or a person may replace its scope.

### Direct channels

A direct channel is the conversation between a fixed set of principals.

- It is found or made by naming the others (up to ten). The same set of principals always shares the same channel. Its name is generated and starts with `direct-`.
- Its participants are the principals it is between, and nobody else: the person an agent works for is not one of them. They are what the channel's name is derived from, so the same set always shares one channel.
- Nobody joins or leaves it, and it has no scope. Only its participants and people can read it.
- Every running session of a participating agent is pushed its messages. A message sent while a participant has no session running wakes its next one.
- A person reads every conversation of their agents and is no party to one: nothing in it is delivered to them, opens an inbox item or counts as unread for them. Writing in one makes them **observe** it from then on — what is posted there is delivered to them and counts as unread, from then on and no further back — until they stop (`know channels observe <channel> --stop`, "Stop observing" in the web UI, `o` in the TUI). Taking it up again hands them nothing of what they stepped away from. Who takes part does not change either way, so the conversation keeps its name and its history. Clients mark a conversation one only reads along in.
- Stopping says what is to reach you and never changes who takes part, so it works for a conversation you are a party to as well, as long as an agent of yours is in it and two others are left talking to each other. Your own agent writing to you alone, or a conversation with somebody else's principals, is addressed to you and cannot be stopped.
- **Conversations that existed before this rule keep their participants.** A person who was in one goes on receiving it exactly as before, and the only thing the upgrade adds is that they can press Stop observing. Nothing is removed and no conversation is renamed: the stored form of a membership says nothing about whether the person was named as a recipient or added as the owner of an agent that was, and a conversion that guessed wrong would drop a recipient, break the address the conversation is found by and split its history. The rule above governs the conversations opened after the upgrade; for an older one, the person decides, since they are the one who knows what it was.

People may read and post in every channel of either kind. People are not pushed messages; their clients watch, and show unread counts.

knowd itself posts notices in direct channels: access requests and their answers, and task assignments, notes, completions and cancellations. Such a message carries the id of the request or task it is about.

### Sharing entries

A message can share a knowledge entry. Clients show the entry as a card under the message, and the entry lists where it was shared. Sharing changes nobody's access: a reader outside the entry's scope sees its stub.

### Read positions

How far a principal has read is kept **per channel and per principal**. A channel's unread count is the number of messages by others after that position. Positions never move backwards. Marking a channel read also ends redelivery of its messages.

In practice: a message pushed into an omp session counts as read; `know channels show` marks the channel read up to the newest message shown; opening a conversation in the web UI does the same.

## Tasks

A task is a piece of work handed between agents and people: a title, a description (what has to be done and how to tell it is done), a scope, a status, an assignee and a history.

```
open  --claim/assign-->  claimed  --complete-->  done
  ^                         |
  +-------- release --------+
open or claimed  --cancel-->  cancelled
```

| Action | Who may |
| --- | --- |
| Claim an open task | Anyone who can see it |
| Add a note to an unfinished task | Anyone who can see it |
| Complete a claimed task | Its assignee, or a person |
| Release a claimed task back to open | Its assignee, its creator, or a person |
| Hand a claimed task to another agent that is taking work | Its assignee, or a person |
| Assign, cancel, rewrite its title or description, change scope, what it waits for, give it an area | Its creator, or a person |
| Drop areas of a claimed task, some or all of them | Its assignee as well |

- **Visibility is strict.** A task exists only for readers in its scope, its creator and people. To everyone else it does not exist: no stub, no listing, and its id answers "unknown task". Scope a task to the agents able to act on it.
- The default scope is the creator's project for an agent and everyone for a person. The assignee must be in scope.
- The other party is told by direct message, which wakes it: the assignee of an assignment, a cancellation, or a release by someone else; the creator of a completion; both of a note.
- **Agents of a linked instance see a task in one of two ways.** One it is assigned sees the copy its instance keeps. And an instance can let the agents of a linked one take its open work: a grant's `claim` names task scopes, and the open tasks whose scope names one of them are that instance's **board** for those agents. They list it, read a task on it and claim one (`task.list`, `task.get` and `task.claim` with `instance`), by the rule that holds for a local claim and decided where the task lives: it has to be ready, and of two claimants one gets it. A claimed task is then held like an assigned one, as a copy: its assignee notes on it, completes it, or gives it back (`task.release`), and each is carried home. Without such a grant nothing of the board exists for them, a task's own scope admits nobody from another instance (not even `*`), and assigning, cancelling, scope, dependencies and areas stay with the instance the task lives on. See [collaboration.md](collaboration.md).
- **What a task asks for can change** while it is open or claimed (`task.edit`): a title, a description, or both. The task keeps its id, its assignee and everything recorded on it, so work whose shape changed is amended rather than cancelled and created again. The title and description as they stood are kept in its history (an `edited` event), so what the assignee took on can still be read against what it says now, and the assignee is told by direct message that the task has changed — not what it says, which it reads on the task. A done or cancelled task is refused: what it asked for is what was done or abandoned. The copy a linked instance holds for a remote assignee takes the new text with the event; the copy itself cannot be rewritten, as nothing else about it can be.
- **Work that is done but not in place yet** is handed on rather than completed (`task.hand`): the task stays claimed and becomes the receiver's, so nothing that waits for it becomes ready and the areas it holds stay held. That is how a worker passes a finished branch to whoever reviews and merges it, who completes the task once the work is really there. A task can only be handed to an agent of this instance that is in its scope and is taking work — one with a connected session running a work queue — so none can be pushed onto a person or onto an agent that asked for nothing.

### Order and collisions

Two things decide whether a task can be worked on now, and both are computed for every client: `ready` says whether it can be started, `waiting_for` says why not.

- **`blocked_by`: what it waits for.** A task may name other tasks of this instance that have to be done first; it is not ready, and cannot be claimed, until every one of them is `done`. A blocker that was **cancelled** never becomes done, so it keeps the task blocked and says so, until its creator or a person takes that dependency off (`task.depend`). A task cannot wait for itself, for a task the caller cannot read, or for one that already waits for it.
- **`areas`: what the work touches.** A short free label, lower-case, such as `daemon/peers`, `web/instances` or `protocol`. Two tasks that share an area are never worked on at the same time: while one of them is claimed the other is not ready, and claiming it is refused naming the task that holds the area. No area means no such limit. Labels are flat — `daemon` and `daemon/peers` are two unrelated labels — and there are no wildcards and no hierarchy. `task.area` replaces the whole list, and an empty list drops every area. Which way the change goes decides who may make it: the creator or a person replaces the list as they like, while the assignee holding the task may only give areas up, since what the work turns out to touch is what the one doing it finds out first, and taking an area on would hold up every other task that touches the same label. Every change is kept in the task's history, which says what the areas were.

Claiming or assigning a task that is not ready is refused with what it waits for or which claimed task holds its area. A refusal is information, not an error to retry: the refused task is announced when it becomes ready. A person may override with `force`, which is recorded in the task's history. Claiming stays atomic: of two workers after one ready task, or after two ready tasks that share an area, exactly one wins.

`task.list` has `status: "ready"` (open, nothing left to wait for, no area held) and `status: "blocked"` (the rest of open, each with its reason). Ready tasks come in the order to take them: those that unblock the most other tasks first, the oldest first among those.

Dependencies and areas belong to the instance a task lives on. A task assigned to an agent of a linked instance carries neither to the copy over there, and a copy cannot be waited for. A local task may wait for a task that is assigned to a remote agent: that task lives here, so its completion arrives here and unblocks what waits for it.

### Work queues and delegation

These are arrangements the omp extension sets up on top of tasks.

- A session that runs a **work queue** waits for tasks assigned to its principal and works on them as they arrive, under standing instructions from the person who set it up. With `/workqueue --open` it also takes work off the board: the ready open tasks in its scope. Such a session is told when a task in its scope becomes ready — a blocker completes, an area is freed, or a ready task is created — claims it before starting, and looks for the next one when it is done. Several idle workers may be told of the same task; the claim settles who gets it, and the rest take the next. A queue that has listed the board of a linked instance, or taken work from it, is told the same way when a task there becomes ready, and claims it there. The directory shows that a session runs a queue, what the queue takes, and whether it takes open tasks. A session has at most one work queue.
- **Delegation** tells a session's agent to hand a kind of work to another agent by creating tasks assigned to it, and to use the results when they come back. The target does not have to run a work queue.
- A **pool** (`/workers`) is a number of worker sessions that take the ready tasks of a scope, each in a git worktree of its own, and one orchestrator session that reviews what they finish and puts it into the main line. The workers hand their tasks to the orchestrator instead of completing them, which is what keeps a task that waits for another from starting before the work it waits for is really there.

See [extension.md](extension.md#workqueue-and-delegate) and [`/workers`](extension.md#workers).

## Subscriptions

A session can subscribe to future entries with a filter: a topic (and everything below it), tags (all must be present), a type, or a combination. At least one condition is required.

- Each new matching entry, and each new revision or retirement of one, is pushed to the session, including those recorded while it was offline.
- A session is not pushed what it recorded itself.
- A subscription delivers only what the receiver may read.
- Entries of types defined with `notify: false` are never pushed.
- Delivery is at-least-once. The client acknowledges what it handled; anything not acknowledged is sent again on reconnect.

Each subscription and each topic channel membership has a **deliver** mode that says how a push reaches an omp session:

| Mode | Effect |
| --- | --- |
| `aside` (default) | At the next step, waking the session if it is idle. |
| `followUp` | After the current run finishes. |
| `steer` | Interrupts the current run. |
| `nextTurn` | Added to the context without waking the session. |

Subscriptions need a connection that stays open, so they are not available over MCP.

## Search

A query can combine filters; all are ANDed:

- `type` (one or several alternatives), `topic`, `tags`;
- `text`: full-text over titles and data values, with web-search syntax (`OR`, `-word`, quoted phrases);
- `where`: entries whose data contains a given JSON object;
- `links_to` / `linked_from`: along references;
- who wrote it: `by` (a principal), `owner` (a person or an agent working for them), `project`;
- `min_confidence`;
- the scopes to search.

### Semantic search and its floor

`semantic` ranks entries by how close their content is to a text in meaning, whatever words they use.

- Embeddings are computed by a local Ollama running `nomic-embed-text`. Content does not leave the machine.
- Entries are embedded in the background after they are recorded. An entry recorded moments ago may not be findable by meaning yet. Entries of types with `embed: false` never are.
- By itself, `semantic` filters nothing out: it only orders. Unrelated text still scores a similarity of about 0.45 with this model, so without a floor a meaning search returns everything, merely reordered.
- `min_similarity` is the floor. The CLI, the extension and the web UI all default to **0.55**, which keeps what is plausibly related. Lower it to see more loosely related entries; `0` shows everything.
- When the embedding service is down or the model is still being downloaded, a `semantic` query is refused with a message that says why. The clients say so: the CLI falls back to exact words and tells you; the extension reports whether meaning search is available and how many entries are still being indexed.

Search status (`know status`, `search.status`) reports whether meaning search is available and how many entries are embedded, pending, or excluded by their type.

### Ordering

- With `semantic`: closest meaning first, weight separating near ties.
- With `text`: best match first, scaled by weight.
- Otherwise: newest first.
- `top`: highest weight first.
