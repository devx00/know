# Replication between linked instances

Design, not built. This page is for the owner to approve before any code is written; the build is a
separate task made from it. Everything in [collaboration.md](collaboration.md) is built and is the
ground this stands on: links, grants, federated search, import and proposals already exist, and
replication is meant to be a loop around them, not a second mechanism beside them.

## What it is for

Today a linked instance answers questions and nothing is copied. `entry.search` asks each instance
named in the query and merges the answers (`daemon/src/federation.ts:572`), and a copy exists only
where someone ran `know import` (`entry.import`, `federation.ts:653`), which records the origin in
`entry_origins` and keeps the original's id.

That is enough for "ask the workstation what it knows" and not enough for:

- **A laptop that is away from the network.** Federated search returns nothing from an instance that
  cannot be dialled; what the workstation knows is simply absent until it is back.
- **Keeping an imported copy current.** An import is one shot: a later revision at the source is
  invisible until somebody imports again.
- **A shared system of record.** Several instances, one person or one team, that should all hold the
  same decisions and findings for a chosen scope.

Replication is one thing: **a subscription that keeps copies of a chosen slice of another
instance's entries up to date, by itself.** It is off until a person turns it on, per peer and per
slice.

## Decisions already on record

These are the owner's, and this design follows them rather than reopening them:

- Collaboration is federated by default; automated replication is configurable on top, never the
  default.
- Direct writes versus proposals is configured per system: a shared instance may let authorised
  parties write directly, a peer-to-peer link may require acceptance. Grants already carry
  `write_mode: "direct" | "proposed"` (`Grant.write_mode` in `protocol/index.ts`).
- Entries are versioned and history is kept (`entry_revisions`, migration `009_revisions.sql`).
- Scope follows content.
- Sensitive entries are filtered at query time, not at storage.
- Confidence is peer assessment, not the author's certainty.

## What replicates, and what does not

| Replicated | Not replicated (and why) |
| --- | --- |
| Entries whose scope the subscription names: the current revision, its content fields, its author, and the revision number it is at the source | Upvotes and assessments — confidence is the *reader's* peers' judgement; copying votes from another instance would count a stranger's vote twice. A copy's confidence is formed where it lives, as `entry.import` already decides ([collaboration.md](collaboration.md), "Limits of these phases": "An import copies the entry's content and the writer's stated confidence, not its assessments or upvotes, and does not follow the original") |
| The revision metadata of everything that arrives: who revised it, when, the change line | The full revision history before the subscription started. A copy begins at the revision it arrived with; `entry.history` on the source is one request away and is what the owner uses for the past |
| Retirement: a retirement at the source retires the copy | Notes. Notes are unreviewed and local by design ([notes.md](notes.md)); curation is what turns them into entries, and entries are what replicate |
| Type definitions the replicated entries need (`type.get`, already a carried op) | Channels and messages. A direct channel already exists on both instances with the same name and participants (`peer.direct`); there is nothing to replicate |
| | Tasks. A task already lives at its creator and the assignee's instance holds a copy kept in step (`daemon/src/tasklink.ts`); replication would be a second, conflicting mechanism |

**One direction per subscription.** A subscription pulls from one peer into this instance. Two
instances that should both hold a slice run one subscription each way. There is no two-way
reconciliation protocol: each side is the authority for what it originates, and the other side's
copy says so.

**Tier `mine` first.** The first case is one person's own instances, where a certificate proves both
belong to the same person (`daemon/src/people.ts:140`) and no grant is consulted. Replication from a
peer of tier `peer` is the same mechanism with a grant in front of it, and is turned on in the same
breath by letting a subscription exist for any peer whose grant covers the scopes it names. The
difference is entirely in what the source will serve, which is already decided by
`know_peer_reads` (migration `019_federation.sql:47`).

## How it works

### The source already has a log

`entry_revisions` carries `seq`, a global append-only position (`009_revisions.sql`). Every change
to every entry — creation, revision, retirement — is one row with a `seq` higher than everything
before it. Replication is therefore not a diff: it is **tailing that log, filtered by what the
asker may read**.

One new peer op, carried like the rest:

```
peer.feed { since: <seq or null>, scopes: [<selector>...], limit: <n> }
  -> { entries: [<EntryHead with current revision>...], cursor: <seq>, more: <bool> }
```

The source answers it through the same read filter as a federated query, with one thing the query
path does not do for every tier: **the feed sets `readableOnly` and drops stubs, whoever asks.**
That is not what `filterFor` does today — its `mine` branch returns without `readableOnly`
(`federation.ts:148`), and `know_reader_keys` returns `null` for a person
(`019_federation.sql:27-31`), which means "reads everything"; a `mine` feed asked on a person's
behalf would therefore carry restricted entries, and one asked for an agent would carry their
stubs. Neither belongs in a copy, so the feed narrows the filter itself rather than inheriting it:

- every tier, `mine` included, is served under `readableOnly: true`, as the `peer` branch already is;
- an entry the asker may see only as a stub is left out entirely, not sent as a stub.

Scope changes are part of the log too, which they are not today: `entry.scope`
(`store.ts:1486`) and an access grant (`access.ts:297`) both `update entries set scope = …` with no
`entry_revisions` row, so an entry re-scoped *into* a subscription after its last revision would sit
behind the cursor for ever, and one re-scoped *out* would leave a copy nobody withdraws. The build
adds `entries.scope_seq`, taken from the same sequence under `ENTRY_LOCK` (the lock every writer of
`entry_revisions` already takes: `recording.ts:255`, `store.ts:1361`, `branches.ts:95`,
`notes.ts:209`), and the feed is ordered by `greatest(seq, scope_seq)`.

Withdrawal is the other half of that. The feed answers `withdrawn: [<ids>]`: ids it served this
subscription before and that the asker may no longer read. That needs a per-subscription record at
the source of what it has served — the same table the nudge needs — and it is what makes "an entry
made sensitive at the source disappears from the copy" true rather than hoped for. The receiver
retires a withdrawn copy, keeping its history, and says so in `know replicas`.

The receiver keeps one cursor per subscription. Catching up after a week asleep is `ceil(changes /
limit)` requests, not one per entry.

### What the receiver stores

A replicated entry is an imported entry: same id, `entry_origins` row naming the instance and the
source revision, `home`/`imported` as `entry.import` sets them today (`EntryHead.home` and `EntryHead.imported` in `protocol/index.ts`).
Replication adds the subscription it came from, so that the owner can see why a copy is here and
stop it in one place.

**Who the copy is recorded by.** The copy is written by the subscription, under the principal that
created it (`replicas.created_by`), exactly as `entry.import` records the importer: `record()`
takes `created_by`/`revised_by` from the caller (`recording.ts:303`, and import passes the caller,
`federation.ts:703`). The source's author, reviser and change line travel as **provenance beside
`imported`, never as `created_by`**. Writing the remote principal there would give it the creator's
rights over the copy (`know_admits` and `know_can_read_entry` take the author), and it could not
work at two hops anyway: an instance may vouch only for its own principals
(`peers.ts:404-412`).

**A feed serves only what its instance grew.** An entry with an `entry_origins` row — a copy — is
not served on. Otherwise two subscriptions pointing each way (which is how the design does
two-way) would feed an entry back to the instance it came from, where the import path refuses it as
"exists here already and is not a copy" (`federation.ts:668-672`): a permanent per-item error on
every pass. It also means a copy is never replicated onward, so the "copied on to a third instance"
case under "When it stops" does not arise.

**References.** `importEntry` refuses an entry whose referenced ids are not here
(`federation.ts:686-700`) and `entry_links.target_id` is a foreign key
(`009_revisions.sql:110`), so a dangling link cannot be stored at all. With paging, a current
revision can reference an entry whose own row is later in the feed, and a target outside the
subscription's scopes never arrives. The rule: the receiver asks the source for a missing target
with `entry.get` under the same read filter (so nothing leaks that a feed would not carry) and
stores it as a copy; where that is refused, the item is **skipped and listed in `know replicas`,
and the cursor moves on**. A per-item failure never stalls a subscription.

**Retirement and branches.** The feed asks with `include_retired`, since a retirement at the source
has to reach the copy, and import as it stands refuses a retired entry (`federation.ts:661`) — the
build lifts that for the replication path. A branch mark does not travel: import records
`origin: null` (`federation.ts:710`), so a branch-marked revision arrives as plain content, which is
how `entry.import` behaves today.

A new table, in a new append-only migration, numbered above whatever is on master when it is
written (master holds `030_principal_person.sql` today, and the other open pull requests have to be
checked for a clash):

```
replicas(id, peer, scopes[], types[] | null, mode, local_scope[], cursor, on_revoke,
         state, last_at, last_error, created_by, created_at)
```

`know replicas` (and a web page section) lists them: what each pulls, from whom, how far it has
got, when it last ran, what it skipped and what went wrong if anything did.

### Writing to a copy

A copy is **read-only here**, in every mode the first build has. `entry.put`, `entry.retire`,
`entry.scope` and `entry.relate` against a copy are refused with the entry's source named, and an
agent that wants to change it writes to the source instead — `entry.put { instance }` already does
that from here, so nothing is lost but a redirect in an error message.

That removes conflicts rather than resolving them: with one writer, the feed revision is simply
applied. `contribute` — a local write carried upstream as the grant says, `direct` or as a proposal
(`federation.ts:488`) — is designed but not in the first cut; it is the only thing that could make
a copy diverge, and it is a build task of its own (below).

### Scope on the receiving side

Scope follows content, but a scope selector is a *local* statement: `accounts/*` means the agents of
the accounts project **on the instance that holds the entry**. What that is worth differs by tier,
and the design treats the two differently:

- **`mine`** — the same person on both machines, the same namespaces. The copy keeps the source's
  selectors **verbatim**; that is what "scope follows content" means between one person's own
  instances. A restricted entry stays restricted on the copy, readable by the person, until someone
  re-scopes it with `entry.scope`. A project name the receiver does not have simply admits nobody
  but people, which is the safe reading.
- **`peer`** — another party's namespaces mean nothing here. `local_scope` is **required** at
  `replica.create`, with no default, and in particular never `*`. The source's selectors are kept
  beside the origin as what they are: the origin's statement about its own instance.

The import path's own default must not be inherited: `importEntry` gives a person's import the
scope `["*"]` (`federation.ts:680`), which for a replicated restricted entry would turn a sensitive
entry on the workstation into an entry every agent on the laptop can read. Replication passes the
scope explicitly on every write, by the rule above.

Because the feed excludes anything the asker may not read in full, no stub is ever replicated and
sensitivity does not have to be re-derived here.

### When it stops

A subscription is stopped by: the peer being removed (`peers.ts:932`), its grant being revoked
(`peers.ts:664`), the person certificate that made the peer `mine` being revoked
(`people.ts:331`), the peer refusing the op, or a person stopping it. In every case the next feed
request fails or returns nothing and the subscription goes to `state: "stopped"` with the reason.
The cursor is kept, so that re-granting resumes rather than re-copying.

What has already been copied is the question that matters. The default is **keep and mark**: the
copies stay, each shows that its origin is no longer reachable or no longer permitted, and new
revisions stop arriving. Deleting knowledge an agent has been relying on, because a certificate
expired, is the worse failure. `on_revoke` is per subscription for owners who need the other
behaviour:

| `on_revoke` | What happens to what was copied |
| --- | --- |
| `keep` (default) | Kept, marked "origin no longer reachable" |
| `retire` | Each copy is retired (a revision, reversible by reading the history, nothing destroyed) |
| `hide` | Each copy is retired *and* kept out of search and suggestions, for an owner who wants it gone from sight |

There is no hard delete. Nothing in `daemon/src` deletes an entry today, and `entries(id)` is
referenced by `entry_links.target_id`, `messages.entry` (`015_shared_entries.sql:4`),
`entry_upvotes`, `entry_assessments`, `access_requests`, `entry_origins` and the notes tables: a
copy that a local entry links to, or that was shared into a channel, could not be removed without
either failing or cascading through things the owner did not ask about — and the id would still sit
in the `data` of whatever referenced it. `retire` and `hide` are reversible and destroy nothing.

Since a copy is never served on (above), revocation has nothing to chase through a third instance.

## The cost on a laptop that sleeps

knowd has no polling loop today: delivery to peers is event-driven, with the outbox retried on
backoff when the endpoint reattaches (`daemon/src/crossing.ts:154-168, 254`). Replication should not
introduce a timer that wakes a sleeping machine either.

- A feed is asked **when the link endpoint attaches** (the same moment `deliverAllOwed` runs), and
  then on a slow interval while connected — the proposal is 15 minutes, configurable per
  subscription, with the request skipped entirely while the peer is not connected.
- The source may also **push a nudge** (not the content: "there is something after seq N for you")
  when it writes something a live subscription would want. That makes the common case immediate
  without the receiver polling. A nudge missed while asleep costs nothing: the next attach catches
  up from the cursor.
- One wake costs one request per subscription, plus one per batch of `limit` changes. A day away
  from a busy instance is a handful of requests, not a sync of the whole database.
- A pull needs its own schedule and its own backoff. The outbox (`crossing.ts:209-250`) carries
  one-way deliveries a peer is *owed* and retries those; a feed is a synchronous request (`carry` →
  `ask`, `federation.ts:443-451`) that nothing owes anyone. The loop is the subscription's own: run
  on attach, run on the interval, skip while the peer is not connected, back off on failure and
  record the reason in `replicas.last_error`.
- The nudge needs a record at the source of who asked for what — `(peer, principal, scopes,
  last_asked, served)` — written by `peer.feed`. That is the same table withdrawal needs, which is
  why both are the tail of one build task rather than two.

## Compatibility

Everything here is additive, so by the rules in [architecture.md](architecture.md) ("Compatibility")
it is **a capability, not a protocol bump**:

- A new peer op `peer.feed`, and a new push for the nudge. New ops and new push kinds cost nothing.
- A new capability `replication` in `CAPABILITIES` (`protocol/index.ts:118`), required for
  `peer.feed` through the `NEEDS` map (`peers.ts:175`). An instance that does not speak it refuses
  the op and the subscription says so in plain words rather than failing obscurely.
- New local ops `replica.create|list|set|remove`, new tables, no change to any existing field's
  meaning. `entry_origins`, `EntryHead.home` and `EntryHead.imported` are reused as they are.
- `ASSUMED_CAPABILITIES` (`protocol/index.ts:125`) is not touched: an older instance is assumed not
  to replicate, which is correct.

## What is open for the owner

Each has a proposal, which is what the page above is written to. They are for the owner to confirm
or overrule, not settled.

1. **`contribute` in the first build, or `mirror` only?** *Proposed: mirror only.* An agent on a
   `mine` laptop can already revise the original with `entry.put { instance }`, so nothing is lost
   but a redirect in the refusal. It drops a whole build task and the entire divergence case.
2. **The default `local_scope`.** *Proposed: `mine` keeps the source's selectors verbatim; `peer`
   must name one, with no default.* The cost is that a `mine` copy of a project name the receiver
   does not have admits only people until someone re-scopes it.
3. **The nudge.** *Proposed: yes, as the tail of build task 2* — `peer.nudge { after: <seq> }`
   through the outbox, coalesced per peer, sent only when a write matches scopes that subscriber may
   read, so it says nothing it could not already ask for. Without it, up to one interval of lag
   while both machines are awake.
4. **Types.** *Proposed: bring the definition when the receiver does not have the type, as
   `adoptType` already does for import; never overwrite one that exists with a different schema.*
   Entries of a type whose schema differs are skipped, listed in `know replicas`, and wait for a
   person to reconcile.
5. **Whether a subscription may name `*`.** *Proposed: `peer` no, `mine` yes* — "all my own stuff
   from the workstation" is the first use case, and under (2) those copies keep the source's
   scopes. `know replicas` shows how many entries a `*` subscription would bring before it runs.

## Build, when it is approved

Four tasks, in order, each with its own checks. The first three are the first cut.

1. **The source.** `peer.feed` over `entry_revisions` ordered by `greatest(seq, scope_seq)`,
   `entries.scope_seq` under `ENTRY_LOCK`, the read filter narrowed to `readableOnly` with stubs
   dropped for every tier, copies (`entry_origins` rows) not served on, the per-subscription served
   record, `withdrawn`, and the `replication` capability. Checked on two scratch daemons: a
   restricted entry is not in a `mine` feed asked on a person's behalf; a stub is not in an agent's;
   an entry re-scoped in afterwards appears; one re-scoped out comes back as `withdrawn`.
2. **The receiver.** `replicas` and its local ops, the cursor loop with its own schedule and
   backoff, writing copies through the import path with the scope rule and provenance of this page,
   missing targets fetched or skipped without stalling the cursor, retirements and withdrawals
   applied, `know replicas`. Its tail: the nudge.
3. **Stopping.** Removal, revocation, expiry, `on_revoke` (`keep`, `retire`, `hide`), and what the
   owner is told.
4. **`contribute` and divergence** — only if the owner wants it (question 1).
