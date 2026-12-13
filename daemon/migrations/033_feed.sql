-- Replication, the source's half: scope changes join the entry log, and the source remembers what
-- it has served each subscription.
--
-- `entry_revisions.seq` has been the log every cursor reads since 009, and a change of
-- `entries.scope` writes no revision: an entry re-scoped into a subscription after its last
-- revision would sit behind the cursor for ever, and one re-scoped out would leave a copy nobody
-- withdraws. `entries.scope_seq` is the position of the entry's last scope change, taken from the
-- same sequence as `entry_revisions.seq` (`entry_revisions_seq_seq`) under ENTRY_LOCK and one
-- position per row, never one per statement: a bulk re-scope that shared one position would lose
-- the rest of its group to a page cut. Positions are therefore unique across the two columns
-- together, and a feed ordered by `greatest(seq, scope_seq)` sees both kinds of change in one
-- order. Null means the scope has not changed since the entry was recorded, so the revision's own
-- seq is its position.
alter table entries add column scope_seq bigint;
create unique index entries_scope_seq_idx on entries (scope_seq) where scope_seq is not null;

-- What a peer's principal asked a feed for, one row per subscription: the receiver's id for it,
-- since two subscriptions of one principal to one peer would otherwise share a served record. It
-- is what withdrawal reads and what the nudge will read to know who wants what.
create table peer_feeds (
	id uuid primary key default gen_random_uuid(),
	peer text not null references peers (id) on delete cascade,
	-- The remote principal the feed is served to: what it may read decides what it gets.
	principal_id uuid not null references principals (id) on delete cascade,
	-- The receiver's id for the subscription.
	subscription uuid not null,
	-- The scopes last asked for; null is everything the asker may read.
	scopes text[],
	-- How far it has been served, as a feed position.
	cursor bigint not null default 0,
	-- A grant of this peer changed: narrowing one moves no position, so the next request checks
	-- what was served against what the asker may read now instead of waiting for a pass to find it.
	recheck boolean not null default false,
	asked_at timestamptz,
	created_at timestamptz not null default now()
);
create unique index peer_feeds_key on peer_feeds (peer, subscription);
create index peer_feeds_peer_idx on peer_feeds (peer);

-- The entries each subscription has been served, so that one the asker may no longer read can be
-- named in `withdrawn` and the copy retired there.
create table peer_feed_served (
	feed uuid not null references peer_feeds (id) on delete cascade,
	entry_id uuid not null references entries (id) on delete cascade,
	served_at timestamptz not null default now(),
	primary key (feed, entry_id)
);
