-- Replication, the receiver's half: what this instance pulls from a peer, how far it has got, and
-- where each copy's content really came from.
--
-- A subscription is one direction: it pulls a slice of one peer into this instance. Two instances
-- that both want a slice of the other run one subscription each way; there is no two-way
-- reconciliation, and `docs/replication.md` says why.
create table replicas (
	id uuid primary key default gen_random_uuid(),
	peer text not null references peers (id) on delete cascade,
	-- The scopes asked for, as the source reads them. Null is everything the asker may read, which
	-- `mine` may ask for and `peer` may not.
	scopes text[],
	-- Only entries of these types; null is every type.
	types text[],
	-- `mirror`: copies are read-only here. `contribute` is designed in docs/replication.md and not
	-- built, so the column carries one value today and the check says so rather than the column
	-- being added later to a table with rows in it.
	mode text not null default 'mirror' check (mode in ('mirror')),
	-- What a copy is scoped as here. Empty for tier `mine`, where the source's own selectors are
	-- kept verbatim; required and never `*` for tier `peer`, whose selectors mean nothing here.
	local_scope text[] not null default '{}',
	-- How far this subscription has been served, as a feed position of the source.
	cursor bigint not null default 0,
	-- What becomes of the copies when the grant behind the subscription goes: build task 3.
	on_revoke text not null default 'keep' check (on_revoke in ('keep', 'retire', 'hide')),
	-- `idle`: nothing wrong, waiting for the next pass. `running`: a pass is going. `failed`: the
	-- last pass stopped on `last_error`, and the loop is backing off.
	state text not null default 'idle' check (state in ('idle', 'running', 'failed')),
	-- Seconds between passes while the peer is connected.
	every_seconds int not null default 900 check (every_seconds between 60 and 86400),
	-- Passes that have finished, which is what says a request for one was not dropped: two asked
	-- for while one was going must leave one more run behind them, not none.
	runs int not null default 0,
	last_at timestamptz,
	last_error text,
	-- Whom the copies are written by, and whose read filter the source answers under.
	created_by uuid not null references principals (id),
	created_at timestamptz not null default now()
);
create index replicas_peer_idx on replicas (peer);

-- What a pass could not bring: an entry whose reference is not here and cannot be fetched, or one
-- of a type whose schema differs here. The cursor moves past them, so this is the only record that
-- they were left behind, and `know replicas` is what shows it to the owner.
create table replica_skipped (
	replica uuid not null references replicas (id) on delete cascade,
	entry_id uuid not null,
	reason text not null,
	title text,
	at timestamptz not null default now(),
	primary key (replica, entry_id)
);

-- Where a copy's content came from. `imported_by` has always been the local principal that wrote
-- the copy, and stays that: writing the source's author there would hand a remote principal the
-- creator's rights over the copy (know_admits and know_can_read_entry take the author), and an
-- instance may vouch only for its own principals anyway. The source's author, reviser and change
-- line are provenance, kept beside `imported` and shown as that. The change line is not among
-- them: `peer.feed` serves entries, and an entry carries its author and its reviser but not the
-- line that describes the revision, which lives in `entry.history` at the source.
alter table entry_origins add column replica uuid references replicas (id) on delete set null;
alter table entry_origins add column source_author text;
alter table entry_origins add column source_reviser text;
-- A target fetched on its own because an entry referenced it: outside the subscription's scopes,
-- so no later pass refreshes it. It stays at the revision it arrived with.
alter table entry_origins add column snapshot boolean not null default false;
-- The scope the entry had at the source when it was last pulled. It is what tells "the source
-- changed the scope" from "someone here re-scoped the copy": without it a restriction made at the
-- source after copying never reaches the copy, and an entry that was public when it was first
-- pulled stays readable here after it has been locked down there.
alter table entry_origins add column source_scope text[];
