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
  `write_mode: "direct" | "proposed"` (`protocol/index.ts:2577`).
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

The source answers it through the same filter as a federated query: `filterFor`
(`federation.ts:127`) and `know_can_read_entry` (`019_federation.sql:61`) decide what a given remote
principal sees, so **a restricted or out-of-scope entry is never in a feed**, exactly as it is never
in a search result. Nothing new has to be written to keep sensitive material from leaving: the same
path that already refuses it refuses it here.

The receiver keeps one cursor per subscription. Catching up after a week asleep is `ceil(changes /
limit)` requests, not one per entry.

### What the receiver stores

A replicated entry is an imported entry: same id, `entry_origins` row naming the instance and the
source revision, `home`/`imported` as `entry.import` sets them today (`protocol/index.ts:2110`).
Replication adds the subscription it came from, so that the owner can see why a copy is here and
stop it in one place.

A new table, in a new append-only migration:

```
replicas(id, peer, scopes[], types[] | null, mode, local_scope[], cursor, on_revoke,
         state, last_at, last_error, created_by, created_at)
```

`know replicas` (and a web page section) lists them: what each pulls, from whom, how far it has
got, when it last ran and what went wrong if anything did.

### Writing to a copy

- **`mode: "mirror"` (default).** The copy is read-only here. `entry.put` against it is refused with
  the reason and the source to write to. There is no conflict to resolve because there is no second
  writer.
- **`mode: "contribute"`.** A local write to a copy goes upstream as the source's grant says:
  applied there (`direct`) or held as a proposal (`proposed`), which is built
  (`federation.ts:488`). The copy does not change until the change comes back down the feed. An
  accepted proposal therefore arrives as an ordinary feed item; a rejected one leaves the copy
  untouched and the proposer is told, as today.

That is the whole conflict story for entries that have one home. The only genuine conflict is
**divergence**: the copy was changed here (through `contribute`, or because the subscription was
added over entries that had been imported and edited) and the source has since moved past the
revision the copy was based on. The rule:

- The source wins for the copy's content: the feed revision is applied.
- The local revision is never lost — it is already a row in `entry_revisions` here, and it stays in
  the history.
- A conflict is recorded and the subscription's owner is told, as a direct message naming the entry,
  the two revisions and what to do: re-apply the local change upstream, or drop it.

No silent merge, no field-level merge, no vector clocks. Entries are documents written by agents;
the useful answer to "both sides changed it" is to show a person both.

### Scope on the receiving side

Scope follows content, but a scope selector is a *local* statement: `accounts/*` means the agents of
the accounts project **on the instance that holds the entry**. Copying a selector verbatim would
quietly grant whoever happens to hold that project name here.

- The source scope is kept as what it is: the origin's statement, stored with the origin and shown
  on the copy.
- What governs the copy here is `local_scope` of the subscription, chosen when it is created, and
  applied to every entry it brings in. The default is the subscriber's own project, which is the
  narrowest honest answer. It cannot be widened to `*` without a person doing it.
- An entry that is restricted at the source never arrives, so no stub is replicated and sensitivity
  does not have to be re-derived here.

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
| `purge` | The copies are deleted, people only, with a count shown before it runs |

Revocation does not reach backwards through other instances: a copy that was itself replicated on
to a third instance is that instance's to decide, which is why `purge` is honest about being local.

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
- Backoff, refusal handling and the "peer is away" path are the existing outbox machinery
  (`crossing.ts:208-250`); replication adds no new failure handling.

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

1. **Is `contribute` wanted in the first build, or is `mirror` enough?** Mirror alone removes the
   divergence case entirely and is maybe a third of the work.
2. **The default `local_scope`.** The proposal is the subscriber's own project. The alternative is
   "the same selectors as the source, where they name something that exists here", which is more
   convenient and gives away more.
3. **The nudge.** It makes replication feel immediate and adds a push the source sends to peers that
   are subscribed. Without it, 15 minutes of lag while both machines are awake.
4. **Types.** A replicated entry needs its type definition. Bringing the definition along means the
   source can introduce types here. The alternative is to refuse entries of a type this instance
   does not have and tell the owner to define it.
5. **Whether a subscription may name `*`.** The proposal is no: a subscription names scopes
   explicitly, so that "replicate everything" is a list someone wrote.

## Build, when it is approved

Four tasks, in order, each with its own checks:

1. `peer.feed` at the source: the cursor query over `entry_revisions` under the existing read
   filter, the `replication` capability, and the refusals. Checked against two scratch daemons:
   what a grant does not cover is not in the feed, and a restricted entry is not either.
2. The receiver: `replicas` table and local ops, the cursor loop on attach and on interval, writing
   copies through the existing import path, `know replicas`.
3. Stopping: revocation, removal, expiry, `on_revoke`, and what the owner is told.
4. `contribute` and divergence, if (1) above says yes.
