# Protocol and architecture

This page is for people changing Know. It describes the wire protocol, how the daemon is put together, how pushes work, and what to touch when you add an operation.

What is tested automatically is narrow: `bun test cli/test` covers the CLI's argument parsing, `know setup` against a sandboxed home and a curation pass against a stand-in knowd, and `cargo test` in `link/` covers the endpoint against a stand-in knowd (with `-- --ignored` for the tests that need a network). `daemon/test/*.check.ts` are scripts run by hand against scratch databases. Everything else is checked by `bun run typecheck` and by running the stack.

## The pieces

| Workspace | Role | Runtime dependencies |
| --- | --- | --- |
| `protocol/` | The wire protocol: zod schemas for requests, TypeScript types for results and pushes. One file, `index.ts`. | `zod` |
| `daemon/` | `knowd`. | `@know/protocol`, `ajv`, `ajv-formats`, Bun built-ins |
| `config/` | The layered configuration library. | none: Node and Bun built-ins only |
| `extension/` | The omp extension. | none: it imports `@know/protocol` for types only, and `../config` |
| `cli/` | The `know` command, including the terminal UI (`cli/src/tui/`). | `@know/config`; `@know/protocol` for types only |
| `web/` | The React web UI. | built with Vite; `@know/protocol` for types only |
| `link/` | `know-link`, the instance's link endpoint: Rust on iroh, the one native part. It holds the instance key, dials and accepts, and decides nothing. | iroh; talks to knowd over a WebSocket |

Everything but `link/` is TypeScript run by Bun. The root `package.json` declares the TypeScript workspaces and three scripts: `typecheck`, `build:web`, `build:cli`.

Two constraints follow from how the clients are loaded:

- omp loads the extension's files as they are, with no installed dependencies. So `extension/` and `config/` must not import anything at run time except relative files and built-ins. Imports from `@know/protocol` there are `import type` only.
- The web bundle must not pull in zod. It also imports the protocol for types only.

Because of that, a few patterns from the protocol (the slug, the selector, the topic) are restated by hand in `config/keys.ts`, `extension/commands.ts` and the web UI. If you change one in the protocol, search for the others.

## The wire protocol

`protocol/index.ts` is authoritative and commented throughout. Read it first.

Transport: one JSON object per WebSocket text frame, on `/ws`.

```
client -> server   { "id": 1, "req": { "op": "entry.query", "text": "retries" } }
server -> client   { "id": 1, "ok": true, "result": [ ... ] }
server -> client   { "id": 1, "ok": false, "error": "..." }
server -> client   { "push": "event" | "message" | "activity", ... }
```

- The request is nested under `req` so that its own fields (for example `sub.delete`'s `id`) cannot shadow the frame id.
- `hello` must be the first request on a connection. It binds the connection to a **session** and its **principal**. An agent session must also name its `owner`. Any other request before `hello` is refused.
- Requests on one connection run strictly in arrival order.
- A frame that cannot be correlated with an id closes the connection (code 1008). A request that fails validation is answered with `ok: false` and the validation message.
- An error a caller can fix is a `KnowError` in the daemon; its message goes to the client as is. Anything else is logged and answered with `internal error`.

Three things are defined in the protocol file and must stay in step:

| Export | What |
| --- | --- |
| `Request` | A zod discriminated union on `op`: the parameters of every operation, with defaults and limits. |
| `Results` | An interface mapping each `op` to its result type. |
| `ServerPush` | `EventPush` (a subscribed entry), `MessagePush` (a channel message), `ActivityPush` (for `watch`). `NotesPush` and `HandoffPush` are separate: only a connection that asked (`note.watch`, `handoff.watch`) is sent them. |

`Request` is the type after defaults are applied (what the daemon sees); `RequestInput` is what a client writes.

Operations by area: `hello`, `session.update`; `type.*`; `entry.*`, `search.status` and `proposal.*`; `note.*`; `branch.*`; `sub.*` and `ack`; `channel.*`; `principal.*`, `address.resolve` and `person.*`; `inbox.*`, `block.*`, `notify.watch` and `handoff.*`; `group.*`; `scope.*`; `access.*`; `task.*`; `instance.get`, `peer.*`, `invite.*`, `contact.*`, `discovery.*`, `hub.*` and `pairing.*`; `activity.list`; `watch`. The file ends with the two protocols that link instances: `LinkRequest` (knowd ↔ know-link) and `PeerRequest` (knowd ↔ knowd), which clients never use.

## Compatibility

Three interfaces are versioned, each with an integer and the oldest it still speaks, in `protocol/index.ts`:

| Interface | Version | Minimum | Carried in |
| --- | --- | --- | --- |
| client ↔ knowd | `CLIENT_PROTOCOL` (2) | `MIN_CLIENT_PROTOCOL` | `hello`'s `client: { kind, protocol, version? }`; the result's `protocol: { version, min, client, stale }` |
| knowd ↔ `know-link` | `LINK_VERSION` | — (compared for equality; the two are one instance and are updated together) | `link.hello` |
| instance ↔ instance | `PEER_PROTOCOL` | `MIN_PEER_PROTOCOL` | `speaks: { protocol, min, capabilities }` on `peer.pair`, `peer.accepted`, `peer.identity` and in a `peer.cards` card |

**Two parties fit when each one's version is at or above the other's minimum.** That is a range, not equality (`compatible` / `outOfRange` in the protocol file). A party that sends no version speaks 1, which is every build up to the one that introduced these numbers, so nothing is refused on the day they land.

**What bumps a version.** Only a change the party on the other side cannot work with:

| Compatible — bump nothing | Incompatible — bump, and keep the old way working |
| --- | --- |
| a new op | removing or renaming an op or a field |
| a new optional field | changing what a field means |
| a new push kind a client may ignore | tightening validation of something already accepted |
| a new capability | a new required field |
| a new value in a set the receiver does not validate | a new value in a set the receiver does validate |

An incompatible change needs the bump, a capability for the new behaviour, and the old behaviour kept for at least one version wherever that is possible.

**Capabilities** (`CAPABILITIES`) name features, not versions: `instance.name`, `confirm.code`, `desk`, `hub`, `tasks`, `task.edit`, `proposals`, `entries`, `inbox.read`, `message.remove`, `replication`. A feature added later is a new name; the version is bumped only when something that exists changes. Before sending an op that needs one, knowd refuses locally with the capability named (`peers.requireCapable`), rather than making the other side answer `unsupported`. An instance that reports nothing is taken to have `ASSUMED_CAPABILITIES`, which is what the build before capabilities existed served.

`task.edit` is a capability rather than a bump for the reason the table gives: `peer.task`'s `event.kind` is a set the receiver validates, so an instance that does not know the `edited` kind refuses the frame and would go on showing what the task no longer says. Rewriting a task whose assignee is on such an instance is refused here, naming it, before anything changes (`tasklink.editTask`); every other event carries the task's current title and description, so a copy that missed a rewrite is put right by the next one it does take.

**The window.** `COMPAT_WINDOW` (2) is how many versions back every interface has to go on speaking. A guard runs as the protocol module loads and throws when a minimum is higher than `max(1, version - COMPAT_WINDOW)`, so a build that stops answering a version younger than that does not start. The window does not raise a minimum by itself: a party further behind is answered until someone raises the minimum because the old version really cannot be worked with. It is counted in bumps — breaking changes — not in releases or days, and each bump is tagged in git (`peer-protocol-<n>`, `client-protocol-<n>`) at the last commit that speaks it, so a compatibility check has something to boot.

**Below the minimum: denied, not degraded.** A client is refused at `hello` with what to update and how. An instance is refused on every request, on both ALPNs, pairing included, with the peer code `outdated` and an `Outdated` detail (`{ protocol, min, saw, refused_by, refused }`) beside the message. The link, its grants and everything recorded stay as they are, so updating the older of the two restores it; nothing is unlinked. The same test runs the other way: an instance that sees a peer's `min` above its own version treats itself as the outdated one. Both sides' people are told once per peer and per pair of versions (an `outdated` notification), and `know peers`, the web peer card and the TUI show it on the peer. `KNOW_MIN_CLIENT_PROTOCOL` and `KNOW_MIN_PEER_PROTOCOL` raise a minimum for a check; they can only raise it.

**The `removal` push, and why the client protocol is 2.** A message can be removed by a person, and the sessions that may be showing it are told with a `removal` push. The table above calls a new push kind compatible when "a client may ignore" it — this one is not of that kind: the extension on client protocol 1 reads any push that is not `activity` as a message, so it would inject an empty-bodied message and take a turn on it. So `CLIENT_PROTOCOL` is 2, and knowd sends the push only to sessions whose `hello` said they speak `REMOVAL_PROTOCOL` or above. A client below it is sent nothing and sees the tombstone when it next reads the channel. The peer side is a capability (`message.remove`), not a version: an instance that does not list it is told nothing and keeps its copy.

**Tightening that was done anyway, and how.** Two limits on entry text (`FIELD_MAX`, 20,000 characters for any string in `data`; `ENTRY_MAX`, 100,000 for the whole of `data` as JSON) were added after entries without them existed. By the table above that is incompatible, and no version was bumped, for a reason that is worth stating: the limits are checked on write only, so every entry recorded before them stays readable, searchable and revisable, and a revision of one only has to come under them. Nothing that was accepted becomes unreadable; what is refused is a write, with the limit in the message. The largest field of a real knowledge base of 3,237 revisions was 2,766 characters and its largest `data` 5,098 (the query is `daemon/test/entry-sizes.sql`, which writes nothing and can be re-run), so the caps are about four times anything written by hand. They exist because a client renders what it is given: a `statement` of 60,000 `>` characters blanked the web UI in both engines.

**The one-person rule, and why it bumps nothing.** An instance belongs to one person, and a `hello` that says it is another local person, or that it works for one, is refused (concepts.md, "One instance, one person"). By the table above that is validation tightened on something already accepted, and no version was bumped, for the same kind of reason as the limits above: nothing recorded becomes unreadable, no op changes shape, and the old behaviour cannot be kept beside the new one — being able to be a second person is the thing being removed. What is refused is a `hello`, with the owner's name in the message and the command that renames them. A database that holds several people is not touched: knowd starts, every one of them still connects, and `know setup --check` and `know status` say that the owner has to be chosen (`know owner <name>`). `InstanceInfo` gains `owner` and `people`, and `owner.set` is a new op; both are compatible by the table.

**What a conversation delivers, and what an older client makes of it.** A `ChannelSummary` carries `delivered` — whether what is posted there reaches the caller — beside `joined`, which says only that they take part, and `observing` (`"on"`, `"off"`, absent), which says what they decided about a direct channel. Both are new optional fields on a result, which the table above calls compatible: an older client ignores them and goes on reading `joined` as delivery, which is what it meant and what it still sees — it is no party to its person's agents' conversations, so it lists them as ones nothing is delivered in, as this build does. A newer client against an older daemon is sent neither field; `delivers()` in the protocol module falls back to `joined` there, in the one place, so that no client works delivery out for itself. No version is bumped and no capability named: nothing that existed changed shape, and only a daemon that stores an explicit stop can answer for one.

**Attribution from a note bumps nothing.** `entry.put` takes an optional `from_note`, and an entry and each line of its history carry an optional `curated_by` and `note` (notes.md, "Whose the knowledge is"): a new optional field each way, which the table above calls compatible. An older curator CLI against a new knowd sends no `from_note` and is recorded as the writer of what it puts, exactly as before. A new CLI against an older knowd loses the field on the way in — an op's schema is a zod object and drops what it does not declare rather than refusing the request — so the pass runs and records as the curator; the answer then carries no `attributed_to`, which is how the CLI knows, and it says so once in the report instead of per entry, on either provider: where the pass runs a harness, that answer reaches it as the tool result of the session's `know_put`. Nothing is attributed to a note's writer by a knowd that does not take the field, and no entry already recorded changes at all — migration 044 adds the two columns and attributes nothing written before it (notes.md, "No back-fill").

**The desk answers a state, and what an older reporter makes of it.** The three ops a stranger may send a desk (`desk.report`, `desk.follow`, `desk.status`) keep their names and the shapes they take; the capability `desk` and the `d=` of the mDNS line are unchanged. What comes back lost its free text, which the table above calls incompatible, so the fields stay in the shape and are no longer sent: `desk.report` answers `state` and `ack` and sends neither `desk` (the agent's handle) nor `held`; `desk.status` answers `state` and sends no `result`. Two fields are still sent for one reason only — an older reporter cannot read an answer without them: `status`, which is `state` in the words it knows (`received` as `open`, `taken up` as `claimed`, `closed` as `done`, `declined` as `cancelled`), and `notes`, always empty. **So an older reporter shows what it always showed, minus the words**: a state, no notes, no result, and `open` rather than `held` for a report whose sender this desk has not admitted — which it reads as "the desk has it", the only thing that is now true for either. A newer reporter against an older desk reads that desk's `status` as a state and drops the notes and the result it sends. No version is bumped and no capability is named: an instance that cannot be told anything in words is not a feature a sender has to ask for, and every older party on either side keeps working.

**The limit to be honest about.** An instance at `5281be2` or earlier knows no `outdated` code and raises no notification for it: its owner sees the refusal's text on whatever they tried, which is why that text says in full what is wrong and what to do. Codes are compared where one is expected and never validated as a set, so an unknown code surfaces its message rather than failing.

**The enum audit** — where a receiver validates a closed set that a newer sender could widen:

| Set | Where it is read | Unknown value today |
| --- | --- | --- |
| `PeerCode` | the refusal of any peer request | tolerated: a string compared where expected, never parsed as a set |
| `Tier`, `write_mode`, `SessionStatus` in a peer's answer | `toGranted`, `askDirectory`, `pair` | tolerated: read leniently, anything unknown falls back |
| `DiscoveryMethod` (`peer.cards { via }`) | the answering instance, by zod | refused with `bad_request` — a new method is a capability, and the refusal names what was asked |
| `DeskKind` (`desk.report { kind }`) | the answering instance, by zod | refused with `bad_request` — a new kind is a capability |
| `PeerRequest`'s `op` | `answerPeer` | refused with `unsupported` and the list of ops it does answer |
| the mDNS line's letters (`q=`, `d=`) | `readLan` | tolerated: an unknown `q` reads as `ask`, unknown keys are ignored |
| `Notification.kind`, `NotifyAction.id` | clients | tolerated: a client shows `title` and `body` and the actions it knows |

The three that refuse are all on the instance-to-instance path and all refuse with a message naming what was asked, which is what a person on the other side needs; none of them fails on the value itself.

## The daemon

`daemon/src/main.ts` is the whole server: one `Bun.serve` with five routes.

| Path | What |
| --- | --- |
| `/ws` | The WebSocket protocol. |
| `/link` | The socket `know-link` attaches on (`link.ts`, `peering.ts`). |
| `/mcp` | The MCP endpoint (`mcp.ts`). |
| `/healthz` | Answers `ok`. |
| anything else | The built web UI (`web.ts`). |

At startup it connects to Postgres (`DATABASE_URL`), applies migrations, creates the hub and starts the embedding worker. It stops cleanly on `SIGINT` and `SIGTERM`.

### Modules

| File | Responsibility |
| --- | --- |
| `main.ts` | The server; `dispatch` (handles `hello`, assigns unique identities) and `execute` (one `switch` over every other op); presence announcements. |
| `db.ts` | Connecting, `migrate`, and the advisory lock keys. |
| `caller.ts` | `Caller`: the session and principal behind a request. |
| `store.ts` | Types, entry reads and queries, upvotes, assessments, entry scope and pointers, subscriptions, `identify`, `KnowError`. |
| `recording.ts` | The one write path for entries and revisions, single or batch. Nothing else inserts entries or revisions, except a retirement. |
| `refs.ts` | What a type's schema says about its key and its `x-know-ref` fields. Pure. |
| `vocabulary.ts` | Hints when a write introduces a topic or tag that resembles existing ones. |
| `embed.ts` | Embeddings through Ollama: the background worker and query embedding. |
| `scopes.ts` | Scope normalization, the scopes a search looks in, the directory of principals, groups, open scopes and grants. |
| `access.ts` | Access requests and their answers. |
| `channels.ts` | Topic and direct channels, messages, read positions, sharing entries. |
| `tasks.ts` | Tasks, their history, and the notices a change owes. |
| `branches.ts` | Branch marks: list, merge, abandon. |
| `activity.ts` | `activity.list`: entries, messages and tasks merged by time. |
| `feeds.ts` | The feeds a session can follow. |
| `hub.ts` | Connected sessions and live delivery of feeds. |
| `mcp.ts` | The MCP endpoint: one tool per op. |
| `web.ts` | Serving `web/dist`. |
| `notes.ts` | Notes: writing one, the state between written and resolved, what a resolution records. |
| `people.ts` | Person keys and the certificates that make an instance someone's; addresses. |
| `inbox.ts` | What arrives for a person: inbox items, blocks, notifications, hand-offs. |
| `peers.ts` | What this instance keeps about others: peers, tiers, grants, invites, requests, the log, discoverability. It talks to nobody. |
| `peering.ts` | What crosses to another instance in both directions, over `link.ts`. |
| `link.ts` | The socket to `know-link`. |
| `crossing.ts` | What every exchange with a peer shares: context, failures, a peer's principals, the outbox. |
| `federation.ts` | Knowledge across instances: remote reads and writes, the federated query, import, proposals. |
| `tasklink.ts` | Tasks across instances: the home and the assignee's copy. |
| `discovery.ts` | Being found, and what happens when a stranger asks to be linked. |

Type schemas are JSON Schema draft 2020-12, compiled and checked with Ajv.

### Identity

`hello` carries a self-declared identity. `store.identify` records the principal (and, for an agent, its owner) and returns the `Caller`. With `exclusive: true`, `freeIdentity` in `main.ts` picks the lowest free name in the same project if another connected session holds the declared one: a main agent's second session is `<project>/2`, another agent's is `<name>-2`. People are never given a suffix.

A principal's `id` is a UUID, which is what every table and every result refers to; its handle (`<project>` for a project's main agent, `<project>/<name>` for its others, `user/<name>` for people) is derived from its project and name and changes with `principal.rename`. Requests name a principal by its id, its handle or an address (`PrincipalRef`, `Address`), and the daemon resolves it. See [collaboration.md](collaboration.md), "Phase 1 as built" and "People, addresses and the inbox as built".

There is no authentication. Do not add features that assume the principal is proven.

### Scope rules live in SQL

The reading rules have exactly one definition each, as SQL functions created by migrations:

- `know_admits`: the reader is a person, the creator, named by a selector, or granted one.
- `know_can_read`: `know_admits`, or one of the selectors is open.

Every read path calls them. Entries and channels are read by `know_can_read`. Tasks are filtered before anything else is looked at, so a task outside the reader's scope does not exist for them. If you add a read path, use these functions; do not restate the rule.

## Migrations

`daemon/migrations/*.sql`, applied by `migrate` in `db.ts` when the daemon starts:

- in file name order;
- once each, recorded by file name in `schema_migrations`;
- all pending ones in a single transaction, under an advisory lock.

| File | What it introduced |
| --- | --- |
| `001_init.sql` | Types, entries, subscriptions. |
| `002_feedback.sql` | Upvotes and assessments. |
| `003_channels.sql` | Channels and messages. |
| `004_identity.sql` | Stable principals, separate from sessions. |
| `005_scopes.sql` | Scopes on entries; the read rule. |
| `006_direct_messages.sql` | Scopes on channels; direct messages. |
| `007_tasks.sql` | Tasks. |
| `008_embeddings.sql` | The 768-dimension embedding column (pgvector). |
| `009_revisions.sql` | Versioned entries: `entries` as identity, `entry_revisions` as the event log. |
| `010_session_titles.sql` | Session titles, kept after disconnect. |
| `011_search_scopes.sql` | Search by scope; `know_admits` and `know_can_read`. |
| `012_direct_channels.sql` | Direct messages become channels of kind `direct`; agents name their owner. |
| `013_channel_reads.sql` | Read positions per channel and principal. |
| `014_stated_confidence.sql` | Confidence starts from what the writer stated. |
| `015_shared_entries.sql` | Messages that share an entry. |
| `016_principal_uuids.sql` | Principals identified by UUID; the handle becomes renameable. |
| `017_peers.sql` | Linked instances: peers, tiers, grants, invites, requests, the log. |
| `018_notes.sql` | Notes as entries of a built-in type, left out of reads unless asked for. |
| `019_federation.sql` | Knowledge across instances: remote reads and writes, proposals, copies, remote task assignees. |
| `020_people.sql` | `/main` dropped from handles; person keys and certificates; the inbox and hand-offs. |
| `021_blocks.sql` | Blocking a person with the agents that work for them. |
| `022_discovery.sql` | How an instance is found, and how it takes requests to be linked. |
| `023_confirmation.sql` | The confirmation code, kept by the instance that is asked. |
| `024_code_closed.sql` | The asking side learns that its request's code was closed. |

To change the schema, add the next numbered file. Do not edit a migration that has been applied anywhere: it is tracked by name and will not run again. To start over locally, remove the `know_db` volume (see the README).

## Feeds and pushes

There are two logs with a commit-ordered sequence number: entry revisions (`seq` on a revision) and channel messages (`seq` on a message). Inserts into each are serialized by an advisory lock (`ENTRY_LOCK`, `MESSAGE_LOCK` in `db.ts`) so that `seq` order equals commit order. Sequences are strictly increasing and may have gaps.

A **feed** (`hub.ts`, `feeds.ts`) is a durable, ordered stream one session follows. It has a key, a cursor to start after, a cheap `wants` pre-check, and a `fetch(afterSeq, limit)` that reads from the database and is authoritative.

| Feed | Key | Carries | Cursor |
| --- | --- | --- | --- |
| Subscription | `sub:<id>` | Entries matching the filter that the receiver may read, not those its own session recorded. Pushed as `event`. | The subscription's `last_seq`, advanced by `ack`. |
| Channel membership | `channel:<name>` | Messages in a topic channel the session joined, not those it posted. Pushed as `message`. | The membership's `last_seq`, advanced by `channel.ack`. |
| Inbox | `inbox` | Messages others posted in the direct channels of the caller's principal that it has not read. Agents only. Pushed as `message` with `direct: true`. | None of its own: what is owed is decided per channel by the principal's read position. |
| Watch | `watch:entries`, `watch:messages` | Everything committed from now on, for a person who sent `watch`. Pushed as `activity`. | Starts at the current end; not durable. |

Delivery has one path. `Hub.#drain` reads a feed after the highest seq it has sent on this connection, in batches of 100. Connecting, following a feed and a new commit all just trigger a drain. So replay after a disconnect and live delivery cannot diverge or race.

What triggers what, in `main.ts`:

- After an entry or message commits, the handler calls `hub.publish(...)`. Every live feed whose `wants` matches is drained.
- Things that are not in a log cannot be replayed. They go through `hub.announce(...)` to every watching session: task changes, and presence (a principal connected, disconnected, or one of its sessions changed its title, state or queue).
- Task changes and access requests reach the other party because the daemon posts a notice message in a direct channel (`settleTask`, `access.ts`), which is published like any other message.

Delivery is **at-least-once**. A client that disconnects before acknowledging sees the item again when it reconnects, and must drop repeats (the extension keeps the highest delivered seq per feed).

Why the inbox has no cursor of its own: a direct channel belongs to principals, not sessions. Every running session of a participant is pushed a message; one sent while no session was running wakes the next to connect; and a channel opened after the session connected is covered without re-registering anything.

People are not sent `message` pushes. They `watch`, and see what is unread in `channel.list`.

MCP requests run through `executeDetached`: a session that is never registered with the hub. It receives no pushes, and whatever it follows is simply not delivered.

## Embeddings

`embed.ts` talks to Ollama at `EMBED_URL` with model `EMBED_MODEL` (default `nomic-embed-text`).

- A revision is stored without an embedding. A background worker fills it in for the current revision of every entry whose type has `embed` on, in batches, and retries with a growing delay while the service is down. Recording an entry nudges the worker.
- The worker downloads the model into the Ollama volume when it is missing.
- The column holds 768 dimensions (migration 008). A model with another dimension is rejected with a message.
- `nomic-embed-text` is trained with task prefixes: stored text is prefixed `search_document: `, queries `search_query: `.
- A query is embedded with an 8 second timeout, below the extension's 10 second request timeout, so an unreachable service is reported as such. When it cannot be embedded, a `semantic` query fails with "semantic search is unavailable right now: ..." and clients fall back to text search.
- `search.status` probes the model with a real embedding, at most every 5 seconds.

## The clients

All three WebSocket clients do the same handshake and differ in what they keep.

| Client | Acts as | Session id | Pushes |
| --- | --- | --- | --- |
| Extension (`extension/client.ts`) | An agent `<project>/<name>` with an owner | The omp session id; a subagent's is `<session id>/<agent id>` | `event` and `message`, injected into the session and acknowledged |
| CLI (`cli/src/client.ts`), the TUI included | The person `user/<user.name>` | A hash of the host name and the user, so memberships and cursors persist across runs | `activity`, for `know watch` and the TUI, which watches everything |
| Web (`web/src/connection.ts`) | The person whose name was entered | Generated once, kept in local storage | `activity`, always (`watch`) |

Client-side behaviour that the daemon knows nothing about, and that a new client would have to repeat: default scopes from the configuration, marking writes with the checked-out branch, `branches.mode: isolate`, adding `scope.search` to queries, and the default similarity floor of 0.55.

## How to add an operation

1. **Protocol.** In `protocol/index.ts`, add a `z.object({ op: z.literal("area.verb"), ... })` to the `Request` union, with a comment that says what it does and who may. Add its result to `Results`. Add any new result types as exported interfaces.
2. **Daemon.** Add a `case` to `execute` in `daemon/src/main.ts`. The `switch` is typed by `Results`, so a missing case or a wrong result type does not compile. Put the work in the module of its area, as a function that takes `(sql, caller, req)`. Throw `KnowError` with a message that tells the caller what to do instead. Check who may read and who may act; use `know_can_read` / `know_admits` in SQL.
3. **Pushes.** If it commits an entry revision or a message, call `hub.publish`. If it changes something watchers should see that is not in a log, call `hub.announce`.
4. **Schema.** If it needs a table or a column, add the next numbered migration.
5. **MCP.** In `daemon/src/mcp.ts`, add a description to `DESCRIPTIONS`, or add the op to `EXCLUDED` if it only makes sense on a connection that stays open. The table is typed by op, so an op with neither does not compile. The description is all an MCP agent has to go on: say what it does, the rules, and what to call next.
6. **Extension.** Add a tool (or an `op` of an existing tool) in `knowledge.ts`, `channels.ts` or `tasks.ts`, and a line for it in that toolset's guide. Add a `/know` subcommand in `commands.ts` if the person needs it too. Remember: no runtime imports from `@know/protocol`.
7. **CLI.** Add a command to the table of its area in `cli/src/commands/`. Help text is generated from the table.
8. **Web.** Add the request in `web/src/data.ts` and the control in the view.
9. **Check.** `bun run typecheck`, then `docker compose up -d --build knowd`, `bun run build:cli`, and try it. Update the docs in `docs/`.

Not every operation needs every client. The web UI, for example, does not record entries, and MCP has no subscriptions.

## Running and rebuilding

```sh
bun install
bun run typecheck                      # tsc over the root project, then web/
docker compose up -d --build knowd     # rebuild and restart the daemon image (includes the web UI)
docker compose logs -f knowd
bun run build:cli                      # dist/know
```

The daemon image (`daemon/Dockerfile`) builds the web UI in one stage and installs only production dependencies in the final one. It copies `protocol/`, `daemon/` and `web/dist`; the CLI, the extension and the configuration library are not in it.

See the README for resetting the database and running the daemon from source.
