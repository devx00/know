# Replication between linked instances

Basic one-way replication subscriptions are implemented: they copy selected entries from linked
instances and keep those copies updated. See the [CLI reference](cli.md) for available commands.
A subscription stops when you stop it, when its peer is removed or refuses the feed, or when the
certificate that made the peer one of your own instances is revoked or runs out. Its `on_revoke`
setting then decides what becomes of the copies: `keep` leaves them marked as no longer refreshed,
`retire` retires them, and `hide` retires them and leaves them readable by you alone. A stop the
daemon did not finish, because it went down first, is finished when it starts again, and resuming
brings back what the stop put away and carries on from where the subscription left off.

## What it is for

Federated search asks linked instances for results without copying their entries. A manual
`know import` makes a local copy and records its source in `entry_origins`. Replication
subscriptions keep selected local copies updated automatically.

Subscriptions address needs that federated search and one-shot imports do not:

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
peer.feed { subscription: <uuid>, since: <position or null>, scopes: [<selector>...] | omitted, limit: <n, capped> }
  -> { entries: [<entry with its current revision, content and all>...], withdrawn: [<id>...],
       cursor: <position>, more: <bool>, principals: [<principal>...] }
```

`subscription` is the receiver's id for it: the source keeps a record per subscription of what it
has served, and two subscriptions from one principal to one peer would otherwise share it. `limit`
is capped, as the other list ops cap theirs. `scopes` **omitted** means everything the asker may
read, which is what "all my own stuff from the workstation" asks for; `scopes: ["*"]` is not that —
`inScopes` is `en.scope && scopes` (`store.ts:923-924`), so `["*"]` selects the entries whose scope
contains `*`, the public ones.

`principals` describes every principal the entries name, each with its true home and its owner, as
`peer.entry` answers it: the receiver has to know who wrote what before it can keep that as
provenance beside `imported`.

The source answers through the same read filter as a federated query. What that filter does depends
on who asks, and it is worth being exact, because the first draft of this page was wrong about it:

- **An agent** is served under `readableOnly: true` with stubs dropped — an entry it may see only as
  a stub is left out entirely rather than sent as a stub. `filterFor`'s `mine` branch returns
  without `readableOnly` today (`federation.ts:148`), so the feed narrows the filter itself.
- **A person** reads everything they may read, and on an instance of their own that is everything:
  `know_reader_keys` returns `null` for a principal of kind `user` (`019_federation.sql:27-31`), so
  `know_admits`'s `coalesce(scope && know_reader_keys(reader), true)` is true for every entry
  (`016_principal_uuids.sql:177-180`). `readableOnly` is a **no-op** for a person, and no filter
  setting changes that. A restricted entry therefore *is* in a `mine` feed asked on a person's
  behalf — as it already is in `entry.get` and `know import` for that person today.

What keeps a restricted entry restricted is therefore not the filter but **the scope rule on the
receiver**: a `mine` copy keeps the source's selectors verbatim, so an entry scoped `api/*` on
the workstation is scoped `api/*` on the laptop, readable there by the person and by no agent
outside that scope. The danger the first draft carried was the opposite rule — inheriting
`entry.import`'s default of `["*"]` for a person (`federation.ts:680`) — which would have turned a
restricted entry into one every agent on the receiver can read.

Scope changes are part of the log too, which they are not today: `entry.scope` (`store.ts:1486`),
an access grant (`access.ts:297`) and the selector rename (`scopes.ts:538-540`) all
`update entries set scope = …` with no `entry_revisions` row, so an entry re-scoped *into* a
subscription after its last revision would sit behind the cursor for ever, and one re-scoped *out*
would leave a copy nobody withdraws. The build adds `entries.scope_seq`, taken from the same
sequence as `entry_revisions.seq` under `ENTRY_LOCK` (the lock every writer of `entry_revisions`
already takes: `recording.ts:255`, `store.ts:1361`, `branches.ts:95`, `notes.ts:209`), and the feed
is ordered by `greatest(seq, scope_seq)`. Two things that follow and are easy to get wrong:

- **One position per row, not per statement.** The rename touches every entry naming the old
  selector in a single `update`; if they shared one `scope_seq`, a page cut inside that group and a
  cursor of `since = position` would skip the rest of it for good. Each row takes its own `nextval`,
  and positions are unique across `entry_revisions.seq` and `entries.scope_seq` together.
- **Every writer bumps it**, including `setEntryScope`, which today is a bare `update` outside any
  transaction: it has to take `sql.begin` and the lock like the others.

Withdrawal is the other half of that. The feed answers `withdrawn: [<ids>]`: ids it served this
subscription before and that the asker may no longer read, or that have left the scopes it asked
for. That needs the per-subscription served record above, and it is what makes "an entry made
sensitive at the source disappears from the copy" true rather than hoped for. The served set is
weighed against what the asker may read now on **every** request, not when a grant changes:
access is lost in ways no write announces — a grant reaching its `expires_at` by the clock alone,
a group losing a member, a scope grant revoked, a curator standing down — and a flag set where
grants change catches the first of those and misses the rest. The bound is the subscription's own
served set, which is what the receiver already holds. The receiver gives up its holding of a
withdrawn copy and says so in `know replicas`. The copy itself is retired, keeping its history, only
when no other subscription that is still running holds it: by the holders rule, a copy is live
while any running holder keeps it in step, and that holder's own feed withdraws it if it leaves its
slice too. When the holders left have all stopped, the copy is retired and then put away under the
strongest promise among them, as a removal leaves it.

A page is `limit` entries the asker gets, not `limit` positions of which it gets some: the window
is filtered to what it may read and asked for **before** the limit, and the cursor moves only
over those. A page is empty only when nothing readable is left behind the cursor, and then `more`
is false; `more: true` says the next request carries at least one entry. A withdrawal is content
of a page like an entry is, so a page may carry nothing but `withdrawn` ids, and when nothing
readable changed the cursor stays where it was. Cutting the page over every change instead would
hand a narrow-grant asker an empty page for each change it may not read, at an exact position —
a count of what is outside its grant, which contradicts "out of its grant nothing exists for it".

A subscription id belongs to the principal that first used it. The id is the receiver's own and
the source cannot tell a new one from another principal's, so a second principal of that instance
naming it is refused rather than handed the first one's served record.

The receiver keeps one cursor per subscription. Catching up after a week asleep is `ceil(readable
changes / limit)` requests, not one per entry.

The receiver takes a page as the source's word, not its guarantee. Each item an honest source never
sends is refused on its own and listed with the subscription's skips (`know replicas`), under the id
it gave: an item past the `limit` that was asked for, one whose shape is not an entry's (an id that
is not a uuid, data that is not an object, a missing author), a note, a copy of a third instance's
entry, and an entry outside the scopes the subscription asks for — the same overlap the source's
own filter weighs. A subscription that names no scopes asked for everything its owner may read
there, which only the source can weigh, so for it no scope is outside. A withdrawn id that is not
one names no copy and is ignored. None of these fails the pass, so the cursor moves past them
rather than stalling for as long as the source keeps sending them.

`replica.replay` (`know replicas replay`) starts a subscription's feed again from position 0 and
asks for a pass, for any subscription, one that names no scopes included; a stopped one starts from
the beginning when it is resumed. What is here already and unchanged is written as unchanged. It is
what brings an entry the cursor has moved past: one skipped or refused before the source was put
right, and one that a grant to a whole scope made readable, since such a grant moves no feed
position at the source.

### What the receiver stores

A replicated entry is an imported entry: same id, `entry_origins` row naming the instance and the
source revision, `home`/`imported` as `entry.import` sets them today (`EntryHead.home` and `EntryHead.imported` in `protocol/index.ts`).
Replication adds the subscription it came from, so that the owner can see why a copy is here and
stop it in one place.

The revision of a copy, its `entry_origins` row and the subscription's holding of it are written in
one transaction, so a daemon that goes down in between leaves either a copy or nothing, never an
entry that looks like this instance's own. Every copy keeps the selectors the entry has at the
source in `entry_origins.source_scope`, refreshed on every pull, whichever scope it takes here: a
`peer` copy is scoped by `local_scope`, and the source's selectors are its provenance.

**What provenance holds, and what it does not.** The build records the source's author and reviser
on `entry_origins`, and **not the change line**: `peer.feed` serves entries, and an entry carries
who wrote it and who last revised it but not the line describing that revision, which lives in
`entry.history` at the source. Carrying it would mean adding a field to what the feed serves, which
is the source's build task, not the receiver's.

**Who the copy is recorded by.** The copy is written by the subscription, under the principal that
created it (`replicas.created_by`), exactly as `entry.import` records the importer: `record()`
takes `created_by`/`revised_by` from the caller (`recording.ts:303`, and import passes the caller,
`federation.ts:703`). The source's author, reviser and change line travel as **provenance beside
`imported`, never as `created_by`**: `entry_origins` has no columns for them today, so the build
adds them there, which puts that migration in the receiver's build task. Writing the remote
principal into `created_by` instead would give it the creator's rights over the copy (`know_admits`
and `know_can_read_entry` take the author), and it could not work at two hops anyway: an instance
may vouch only for its own principals (`peers.ts:404-412`).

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
and the cursor moves on**. A per-item failure never stalls a subscription. Two consequences to
build deliberately rather than discover:

- A target fetched that way is outside the subscription's scopes, so no later pass refreshes it: it
  is a **snapshot**, marked as one in `know replicas`, and it stays at the revision it arrived with
  until someone widens the subscription. A target that is itself a copy at the source — its
  `entry.get` answer carries `imported` — is **not** fetched: the item that needs it is skipped and
  listed, which keeps "a copy is never replicated onward" true without an exception.
- Two entries that reference **each other** cannot pass the missing-target check at all, whichever
  is written first. The receiver stores such a pair in one transaction and applies their links once
  both rows exist.

**Retirement and branches.** The feed asks with `include_retired`, since a retirement at the source
has to reach the copy, and import as it stands refuses a retired entry (`federation.ts:661`) — the
build lifts that for the replication path. A branch mark does not travel: import records
`origin: null` (`federation.ts:710`), so a branch-marked revision arrives as plain content, which is
how `entry.import` behaves today.

Migrations: each build task carries its own, append-only and numbered above whatever is on master
when it is written (master holds `030_principal_person.sql` today, and the other open pull requests
have to be checked for a clash). The source's task adds `entries.scope_seq` and the served record;
the receiver's adds the table below and the provenance columns on `entry_origins`:

```
replicas(id, peer, scopes[], types[] | null, mode, local_scope[], cursor, on_revoke,
         state, last_at, last_error, created_by, created_at)
```

`know replicas` (and a web page section) lists them: what each pulls, from whom, how far it has
got, when it last ran, how many entries it holds and how many of those are snapshots, what it
skipped and what went wrong if anything did. `know replicas add <peer>` starts one (`--scope`,
`--type`, `--local-scope`, `--every`, `--on-revoke`), `know replicas set <id>` changes it or runs
a pass now (`--run`), and `know replicas remove <id>` stops it; [cli.md](cli.md) has the flags.

### Writing to a copy

A copy is **read-only here** for content, in every mode the first build has, and that is enforced
in `store.ts` where the ops are, not in the replication path: `entry.put` with `update`,
`entry.retire` and `entry.relate` on a copy are refused and name the instance it came from, and
the check runs on **what the write resolved to**, not on the id the request carried — a keyed type
finds its entry by key and a batch names nothing, so a check on the request would let both through.
Only a copy a subscription still holds is refused: one made by hand with `entry.import`, or one
whose subscription has been removed, is this instance's to revise and to retire, since nothing is
coming to overwrite it. The subscription retires its own copies through the same function with the
check turned off, which is the only caller that may. `entry.put`,
`entry.retire` and `entry.relate` against a copy are refused with the entry's source named, and an
agent that wants to change it writes to the source instead — `entry.put { instance }` already does
that from here, so nothing is lost but a redirect in an error message.

`entry.scope` is the exception and must stay allowed, for a person: the `mine` rule above hands the
owner a copy carrying the source's selectors, and re-scoping it on the receiver is exactly how they
fix one that names a project this instance does not have. Import's update path already keeps the
local scope (`federation.ts:680`, where an update passes an empty scope), so a later pass does not undo it.

That removes conflicts rather than resolving them: with one writer, the feed revision is simply
applied. `contribute` — a local write carried upstream as the grant says, `direct` or as a proposal
(`federation.ts:488`) — is named here, not designed: this page carries no divergence rules, so it
is the one thing that could make a copy diverge and it would have to be designed before it is
built. It is a build task of its own (below).

### Scope on the receiving side

Scope follows content, but a scope selector is a *local* statement: `api/*` means the agents of
the api project **on the instance that holds the entry**. What that is worth differs by tier,
and the design treats the two differently:

- **`mine`** — the same person on both machines, the same namespaces. The copy keeps the source's
  selectors **verbatim**; that is what "scope follows content" means between one person's own
  instances. A restricted entry stays restricted on the copy, readable by the person, until someone
  re-scopes it with `entry.scope`. A project name the receiver does not have simply admits nobody
  but people, which is the safe reading — but an `@group` it does not have is not merely inert:
  `normalizeScope` calls `requireGroups`, which throws for a group that does not exist
  (`scopes.ts:40-48`), so the replication write stores the selectors as given rather than going
  through that check. A scope naming an unknown group then admits nobody but people, as the
  project case does.
- **`peer`** — another party's namespaces mean nothing here. `local_scope` is **required** at
  `replica.create`, with no default, and in particular never `*`. The source's selectors are kept
  beside the origin as what they are: the origin's statement about its own instance.

The import path's own default must not be inherited: `importEntry` gives a person's import the
scope `["*"]` (`federation.ts:680`), which for a replicated restricted entry would turn a sensitive
entry on the workstation into an entry every agent on the laptop can read. Replication passes the
scope explicitly on every write, by the rule above.

Stubs are a separate matter from sensitivity: an agent's feed drops them, and a person's feed does
not need them, since a person reads entries in full.

### When it stops

Build task 3 is built; two things it settled are worth having here rather than in a branch:

- **A refusal from the source stops the subscription, a failure does not.** The codes are the ones
  the daemon's own refusals carry, read off `PeerError` rather than guessed: `refused`,
  `unauthorized`, `unsupported`, `forbidden`, and — these are the ones a revoked or expired grant
  actually answers — `not_granted`, `expired`, `not_accepted`, `blocked`, `contact_pending`.
  Asking again every quarter of an hour changes nothing until a person over there does something.
  A `LinkFailure` is never final whatever it says: an instance that goes away closes the socket,
  and a closed socket is not an answer about the subscription, so the backoff keeps it. The
  `replication` capability is checked **before every feed request**, not only when the
  subscription was made.
- **A source closing the link says which of two things it means.** An endpoint whose knowd has
  listed its peers closes an instance that is not among them with `not_accepted`, which is that
  instance's answer about the subscription: it stops, says so, and deals with the copies. An
  endpoint that is up *without* its knowd has no list to answer from and closes with `not_ready`
  (`link/src/node.rs`, `close::NOT_READY`), which says nothing about the peering and is a hiccup
  like any other. Counting closes instead — three in a row were read as a revocation — made a
  source's own start-up hide every copy of a subscription nobody had revoked, since a count is a
  guess about time and the gate can simply say which case it is.
- **Stopping fences a pass that is already going, writes and all.** Reading the state and then
  writing is not a fence: between the two the pass fetches what the entry points at, over the
  network, and no condition on the subscription's row reaches an entry write. So everything one
  feed item needs is fetched first, and the writes are then taken under a per-subscription lock
  which the stop takes before it changes the state and lists the copies. A stop therefore either
  runs before the copy is written and finds it in its list, or after the pass has noticed that it
  no longer belongs to the subscription's current generation and written nothing.
- **A generation, raised by every stop and every resume, by a replay and by a change of
  `scopes`.** A pass claims the generation it read its subscription under, with `running`, and
  writes only while the row still says it. A state of `running` cannot tell a pass from before a
  stop from the one the resume started, and both could be walking at once; the generation can, and
  the old one ends itself. A pass that read its row before a replay and claims after it finds its
  claim refused, rather than walking the old cursor under the new generation and writing it back
  over the reset. Beside it, and independently of it, a page is refused outright when the
  revision it carries is older than the copy's — which is what stops a page one subscription was
  answered long ago from putting back what another subscription has since brought.
- **Which subscriptions hold a copy is a membership, `replica_holdings`.** A copy has one
  `entry_origins` row, because it has one source entry, so the subscription named there was
  whichever wrote it last and could never say that two hold it. The rule over that membership is
  written out once, with the table of its cases, above `PROMISE` in `daemon/src/replication.ts`:
  **a copy is live while any subscription holding it is running; it is put away when the last
  running one leaves — by stopping or by being removed — under the strongest promise among the
  holders that are stopped (`hide` over `retire` over `keep`), because each of them promised that
  of the copies it brought; and only a running holder brings it back, whichever holder's stop had
  put it away.** The promise travels with the copy's holders and not with whichever subscription
  acted last: otherwise the same two stops in the other order would leave the copy in a different
  state. Removing a subscription is not a stop — what it takes with it is its part in keeping the
  copies in step, not the copies.
  A database from before the table reconstructs the membership from what each subscription's slice
  covers — its scopes against the scope the entry had at the source (`entry_origins.source_scope`),
  its types against the copy's type — because the one column it has names the last writer, which
  is the defect the table exists to fix (migration 046).
- **What a put-away did is recorded against the copy, not against a holding.** A copy is either
  put away or not: two subscriptions stopping one after the other put it away once between them,
  and the record of what is in force has to outlive any one holding being removed. So
  `entry_origins` carries the scope the copy had, the scope it was hidden under and the revision
  its retirement wrote (migration 045), and a holding says only that a subscription holds the copy.
- **Resuming asks for a link and for the capability, and undoes what the stop did — keeping the
  place.** Both are weighed before anything is undone: a resume into a source that serves no feed
  brought every copy back only to put them away again on the next pass and tell the owner a second
  time. The bringing back undoes exactly what the record says: the retirement while the copy is
  still at the revision it wrote, the scope while the copy still carries the handle it was hidden
  under. A copy the owner re-scoped before the stop comes back under the owner's scope, not under
  the subscription's. Nothing is asked of the source and the cursor is untouched, which is the
  whole point of stopping rather than removing; what the source changed meanwhile arrives by
  position, and what left the slice arrives as `withdrawn`.
- **A stop that is interrupted is finished when the daemon starts again, with no endpoint to wait
  for.** The state and the mark on every copy the subscription holds (`entry_origins.unsettled`)
  are one transaction; bringing each copy into line then follows, and what a put-away does and the
  record of what it did are one transaction of their own. A daemon that goes down halfway through
  finds the marks at **startup** (`settleHeld` from `main.ts`, not only on attach) and carries them
  out: the point of a stop is that the copies are put away whether or not the source can be
  reached, so recovering one cannot wait for the transport. Writing the scope first and recording
  it afterwards left a copy caught between the two hidden with nothing saying what to put it back
  to.
- **A copy says, in itself, that nothing is coming.** `entry_origins.stopped_reason` is carried in
  `EntryHead.imported.stopped`, so a reader of the entry — not only a reader of `know replicas` —
  can see that its origin has gone. It is written only for a copy no running subscription holds,
  and the next write of the copy, or a resume, clears it.

A subscription is stopped by: the peer being removed, the grant behind it being revoked or
expiring at the source, the person certificate that made the peer `mine` being revoked, the peer
refusing the feed or no longer serving one, or a person stopping it. In every case it goes to
`state: "stopped"` with the reason in the owner's words, and the owner is told once — the telling
is claimed with `told_at` in the same statement that writes it, so two causes landing together
write one message, not two.

`Replica.state` gains `"stopped"`, which is **not** additive for a reader that switches on the
state: an older client shows an unknown state rather than a wrong one, and `know replicas` of an
older build prints the state it does not know without the reason, since `stopped_reason` is
absent there too (docs/architecture.md, "Compatibility").

What has already been copied is the question that matters. The default is **keep and mark**: the
copies stay, each shows that its origin is no longer reachable or no longer permitted, and new
revisions stop arriving. Deleting knowledge an agent has been relying on, because a certificate
expired, is the worse failure. `on_revoke` is per subscription for owners who need the other
behaviour:

| `on_revoke` | What happens to what was copied |
| --- | --- |
| `keep` (default) | Kept, marked "origin no longer reachable" |
| `retire` | Each copy is retired (a revision, reversible by reading the history, nothing destroyed) |
| `hide` | Each copy is retired *and* re-scoped to the handle of the person the subscription belongs to (`replicas.created_by`, e.g. `user/sam` — the form an access grant already writes into `entries.scope`), a selector that names no agent. That is what "out of sight" can mean with what exists: nothing in the daemon has a "hidden" flag, a retired entry is already out of queries unless `include_retired` is given, and a person still reads it |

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
  when an entry a live subscription wants moves in its log: a revision or a retirement written
  there or carried from a peer, an accepted proposal, a scope change, an access grant that widens
  an entry's scope, and a rename, which rewrites every scope naming the old handle. That makes the
  common case immediate without the receiver polling. A nudge missed while asleep costs nothing:
  the next attach catches up from the cursor.
- Nudges are gathered for two seconds and sent **once per subscription**, with the furthest
  position, however many entries moved; a subscriber that is away is owed one nudge in the outbox,
  which the next one replaces, not one per write.
- The receiver spaces the passes nudges ask for: one starts no sooner than that same two seconds
  after the last pass ended, since an honest source never nudges more often, and never inside the
  backoff of a failed pass. A nudge during a pass still gets one pass after it. A pass already due
  when another one ends is spaced from that end too: a run that started before a nudge and ended
  before the nudge's pass is the last pass. A run, an attach, a resume and a replay are asked for on
  the receiver and start at once.
- After a restart, a pass the daemon went down in is no longer shown as running, and `know
  replicas` says what each subscription waits for (`Replica.waiting`): the link endpoint to attach,
  the subscriptions to be reconciled, or the retry after a failure.
- A pass checks, before every request, that the source still reports `replication`; one held as
  not doing it stops the subscription without being asked, as its refusal would. The two instances
  tell each other what they speak each time they connect, so an updated source is known as such
  from then on.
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
  the op and the subscription says so in plain words rather than failing obscurely. It holds both
  ways: a feed is a standing arrangement, with a served record kept for it and a nudge sent to it,
  so the source serves one only to an instance that reports `replication` and names the capability
  in the refusal when it does not.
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
3. **The nudge.** *Proposed: yes, as its own task on top of the source's* — `peer.nudge { after: <position> }`
   through the outbox, coalesced per peer, sent only when a write matches scopes that subscriber may
   read, so it says nothing it could not already ask for. Sending it is the source's work and needs
   the served record task 1 keeps, which is why it is not the receiver's. Without it, up to one
   interval of lag while both machines are awake.
4. **Types.** *Proposed: bring the definition when the receiver does not have the type, as
   `adoptType` already does for import; never overwrite one that exists with a different schema.*
   Entries of a type whose schema differs are skipped, listed in `know replicas`, and wait for a
   person to reconcile.
5. **Whether a subscription may name everything.** *Proposed: `peer` no, `mine` yes* — "all my own
   stuff from the workstation" is the first use case, and under (2) those copies keep the source's
   scopes. In the op that is `scopes` **omitted**, not `scopes: ["*"]`, which selects only the
   entries scoped `*`. `know replicas` shows how many entries such a subscription would bring
   before it runs.

## Build, when it is approved

Four tasks, in order, each with its own checks. The first three are the first cut.

Build task 1 (the source) is merged. Build task 2 (the receiver) is built as described, with two
things that turned out differently from the page and are written here rather than left for the next
reader to discover:

- **A subscription writes under a session of its own** (`replica-<id>`), kept across passes.
  Every revision names the session that wrote it (`entry_revisions.session_id`), so a label is not
  enough, and one session per subscription is what makes a copy's history say which subscription
  brought it.
- **A pair that references each other is written in two steps, not fetched in a circle.** Writing
  the first one without the reference that is not here yet and writing it again once the other is
  costs one extra revision on the copy; fetching the other first instead is a loop neither entry
  ends, and a source can make that loop on purpose. A pass follows a chain of references four deep
  and fetches at most two hundred entries the feed did not carry; past either bound the item is
  skipped and listed. A field the type *requires* cannot be left out, so a circle through a
  required reference field is refused and listed rather than stored half-way.
- **A copy is never more readable than its source, by any path, at any moment.** That is the rule;
  the paths that broke it were an update passing an empty scope, a check that only looked at first
  arrival, a scope the receiver cannot parse, and a retirement that returned before the scope was
  followed. So: the scope is followed **before** the content is written, so that anything that
  fails in between leaves the copy narrower rather than wider; it is written **raw**, because a
  selector naming a project or an `@group` this instance does not have would otherwise throw and
  leave the copy wide, and such a selector admits nobody but people here; and what the source said
  is recorded from the first write, or the first restriction after a copy was taken reads as a
  local re-scoping and is never followed.
- **A `mine` copy follows the source's scope on every pull, not only the first.** The source's
  scope when a holder that follows it last weighed the copy is kept in
  `entry_origins.followed_scope`: when the copy still carries exactly that, the source's new scope
  is applied, and when it carries something else, a person re-scoped it here and that stands.
  Without the record a restriction made at the source after copying never reaches the copy, which
  is the one way this design could leak. It is kept apart from `source_scope`, the provenance every
  holder refreshes: a `local` holder of the same copy brings the source's new scope without applying
  it, and had it moved the baseline, the `source` holder would read the copy's unchanged scope as a
  person's re-scoping. A copy whose baseline a `local` holder had already moved before this was
  kept apart (migration 049) cannot be told from one a person re-scoped, so it is treated as one:
  its scope stays as it is, neither widened nor reinterpreted, until a person changes it.
- **A run asked for while a pass is going is kept, not dropped.** A nudge, or a person pressing
  run, usually arrives while the pass it belongs to is still finishing; dropping it would lose that
  write until the interval came round, which for a subscription set to a day is a day.

1. **The source.** `peer.feed` (with `subscription` and a capped `limit`) over `entry_revisions`
   ordered by `greatest(seq, scope_seq)`; `entries.scope_seq` under `ENTRY_LOCK`, one position per
   row, bumped by all three writers of `entries.scope` (`store.ts:1486`, which gains a transaction,
   `access.ts:297`, `scopes.ts:538-540`); the filter narrowed to `readableOnly` with stubs dropped
   for an agent and applied before the limit, so a page is `limit` entries the asker gets; copies
   (`entry_origins` rows) and notes not served on; the per-subscription served record bound to the
   principal that opened it, `withdrawn`, and the weigh of that record against what the asker may
   read now on every request; and the `replication`
   capability. The nudge is a task of its own, built on the record this one leaves (`peer_feeds`,
   which keeps per subscription who asked for what, how far it was served and when it last asked).
   Checked on two scratch daemons: a restricted entry reaches a `mine` feed
   asked on a person's behalf and arrives carrying its source scope, where an agent outside that
   scope cannot read it; a stub is not in an agent's feed; an entry re-scoped in afterwards appears;
   one re-scoped out comes back as `withdrawn`; a page cut inside a bulk re-scope skips nothing.
2. **The receiver.** `replicas` and its local ops, the columns on `entry_origins` for provenance,
   the cursor loop with its own schedule and backoff, writing copies through the import path with
   the scope rule of this page (including the group bypass), missing targets fetched as snapshots or
   skipped without stalling the cursor, mutually-referencing pairs stored together, types adopted
   but never overwritten, retirements and withdrawals applied, `know replicas`.
3. **Stopping.** Removal, revocation, expiry, `on_revoke` (`keep`, `retire`, `hide`), and what the
   owner is told.
4. **`contribute` and divergence** — only if the owner wants it (question 1). It is named here, not
   designed: this page carries no divergence rules, so answering question 1 "yes" means designing
   that first.
