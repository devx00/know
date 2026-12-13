-- Replication, the fourth build: which subscriptions hold a copy, which generation of a
-- subscription a pass belongs to, and what a stop did to each copy.
--
-- `entry_origins` keeps one row per copy, because a copy has one source entry. The subscription
-- named on that row is therefore whichever wrote it last and never the set of subscriptions that
-- hold it: two can cover the same entry, and stopping one of them must leave what the other is
-- still keeping in step. That is a membership, and a membership needs a row per subscription and
-- copy.
create table replica_holdings (
	replica uuid not null references replicas (id) on delete cascade,
	entry_id uuid not null references entries (id) on delete cascade,
	-- Fetched because something referenced it, so outside the scopes this subscription asks for:
	-- no pass of it refreshes the copy. Per subscription, because what one fetched on its own
	-- another may have in its slice.
	snapshot boolean not null default false,
	held_since timestamptz not null default now(),
	-- What this subscription's stop did to this copy, so that the resume can undo that and nothing
	-- else. All null while it runs.
	--
	-- `stopped_pending` is set in the same statement as the stop itself and cleared when the copy
	-- has been put away, so that a daemon that stops midway through finishes the rest when it
	-- starts again rather than leaving copies live under a stopped `hide` subscription.
	stopped_reason text,
	stopped_pending boolean not null default false,
	-- The scope the copy had before `hide` wrote the owner's handle over it, and the revision this
	-- stop's own retirement wrote. Either is undone only while the copy still carries exactly what
	-- the stop left; anything else is the owner's doing, and what a person did is not a
	-- subscription's to undo.
	stopped_scope text[],
	stopped_revision int,
	primary key (replica, entry_id)
);
-- Asked the other way round on every stop: who else holds this copy.
create index replica_holdings_entry on replica_holdings (entry_id);

insert into replica_holdings (replica, entry_id, snapshot, stopped_reason)
	select replica, entry_id, snapshot, stopped_reason from entry_origins where replica is not null;

-- What the holdings now say, and say for every subscription holding the copy rather than for the
-- last one to write it.
alter table entry_origins drop column replica;
alter table entry_origins drop column snapshot;

-- Stop and resume are two lives of the same subscription. A pass claims the generation it belongs
-- to and writes only while the row still says it, so a pass from before a stop cannot write over
-- what the pass after the resume copied: a state of `running` cannot tell the two apart.
alter table replicas add column generation bigint not null default 1;

-- Passes in a row that the source refused at the link, so that an instance which has dropped this
-- one can be told from a restart or a flaky minute. Reset by any pass that reaches the source.
alter table replicas add column refused_link int not null default 0;
