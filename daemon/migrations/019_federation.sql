-- Knowledge across instances. Until now a peer's grant could say `read`, `write` and `tasks`, and
-- nothing asked: a peer's principals could talk to local ones and no more. From here on a remote
-- principal reads and writes entries as far as its instance's tier and grants let it, writes can
-- wait as proposals, entries can be copies of another instance's, and a task can have an assignee
-- on another instance.

-- What `reader` is to this instance: `local`; `mine` or `peer` for a principal of a linked
-- instance of that tier; `none` for one of an instance that is not (or no longer) linked. An id
-- that is no principal's counts as local, where it is admitted by `*` alone.
create function know_standing(reader uuid) returns text
language sql stable as $$
	select coalesce((
		select case
			when p.home is null then 'local'
			when pe.status = 'accepted' then pe.tier
			else 'none'
		end
		from principals p left join peers pe on pe.id = p.home
		where p.id = reader
	), 'local')
$$;

-- As 017, with one change: a principal of a `mine` instance is admitted as a local principal of
-- the same project and name would be, and a person of one reads everything, since the owner's
-- instances are meant to work as one. A principal of any other instance is admitted by no
-- selector; what it reads is decided by grants (`know_peer_reads`).
create or replace function know_reader_keys(reader uuid) returns text[]
language sql stable as $$
	select case
		when know_standing(reader) in ('peer', 'none') then '{}'::text[]
		when exists (select 1 from principals p where p.id = reader and p.kind = 'user') then null
		else array['*']
			|| coalesce((
				select array[p.project || '/' || p.name, p.project || '/*']
					|| coalesce(
						(select array_agg('@' || g.name) from groups g
							where g.members && array[p.project || '/' || p.name, p.project || '/*']),
						'{}')
				from principals p where p.id = reader), '{}')
			|| coalesce((select array_agg(t.selector) from scope_grants t where t.principal_id = reader), '{}')
	end
$$;

-- Whether a live grant lets the remote principal `reader` read content with this scope: one of
-- its selectors is among the scopes the grant lets it read, or write, since writing a scope
-- includes reading it. The grant is its instance's or its own.
create function know_peer_reads(scope text[], reader uuid) returns boolean
language sql stable as $$
	select exists (
		select 1
		from principals p join peer_grants g on g.peer = p.home
		where p.id = reader and (g.principal_id is null or g.principal_id = reader)
			and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())
			and (g.read_all or g.write_all or g.read_scopes && scope or g.write_scopes && scope)
	)
$$;

-- Whether `reader` may read an entry; still the only definition of the rule for entries (018).
-- A principal of a `peer` instance reads by grant alone, plus what it recorded here itself: for
-- it nothing is public and no scope is open. Everyone else reads by scope, or as a curator.
create or replace function know_can_read_entry(scope text[], author uuid, entry uuid, type_name text, reader uuid)
returns boolean
language sql stable as $$
	select case know_standing(reader)
		when 'peer' then author is not distinct from reader or know_peer_reads(scope, reader)
		when 'none' then false
		else know_can_read(scope, author, reader) or know_curates(entry, type_name, reader)
	end
$$;

-- The same rule for an entry named by id; false for an id that is no entry's.
create function know_can_read_entry_id(entry uuid, reader uuid) returns boolean
language sql stable as $$
	select coalesce((
		select know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, reader)
		from entries en where en.id = entry
	), false)
$$;

-- An entry that is a copy of another instance's (`entry.import`): which instance, and which of
-- its revisions was copied last. The copy has the original's id.
create table entry_origins (
	entry_id uuid primary key references entries (id),
	instance text not null references peers (id),
	revision int not null,
	imported_by uuid not null references principals (id),
	imported_at timestamptz not null default now()
);

-- A write that waits for acceptance. `incoming`: a principal of `peer` asked to record here and
-- its grant says `proposed`. Otherwise: a principal of this instance asked the same of `peer`,
-- kept so that the proposer can see what became of it and so that only an answer to a proposal
-- that was made is believed.
create table proposals (
	id uuid primary key,
	peer text not null references peers (id),
	incoming boolean not null,
	proposer uuid not null references principals (id),
	-- The entry it would revise, or the id the entry it would create gets. Not a foreign key: the
	-- entry may not exist yet, and for an outgoing proposal never exists here.
	entry_id uuid not null,
	-- The revision it was made against; null when it would create the entry.
	base_revision int,
	-- The `entry.put` it was, as validated.
	put jsonb not null,
	-- Incoming: the scope of the entry it would revise, as it was, or of the one it would create.
	-- Who can read that may see the proposal.
	scope text[] not null default '{}',
	status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
	reason text,
	created_at timestamptz not null default now(),
	resolved_by uuid references principals (id),
	resolved_at timestamptz,
	-- The revision it became when accepted.
	revision int,
	check ((status = 'pending') = (resolved_at is null))
);
create index proposals_pending_idx on proposals (incoming, created_at desc) where status = 'pending';
create index proposals_entry_idx on proposals (entry_id);

-- What a principal of this instance asked of a peer and a person there has to decide: to be
-- linked (`target` null), or to contact that instance's principal `target`. Kept so that the
-- answer, when it comes, is believed only if there was a question, and told to who asked.
create table peer_asks (
	peer text not null references peers (id),
	principal_id uuid not null references principals (id),
	target uuid,
	asked_at timestamptz not null default now()
);
create unique index peer_asks_key
	on peer_asks (peer, principal_id, coalesce(target, '00000000-0000-0000-0000-000000000000'));

-- A task assigned to a principal of another instance lives where it was created; the assignee's
-- instance keeps a copy under the same id, marked with the instance the task lives on.
alter table tasks add column home text references peers (id);

-- Events travel between the two instances and may arrive twice: each has an id of its own.
alter table task_events add column id uuid not null default gen_random_uuid();
alter table task_events add constraint task_events_id_key unique (id);

-- `create or replace` can only append columns, so `home` goes last.
create or replace view task_details as
select k.id, k.title, k.description, k.scope, k.status, k.created_at, k.updated_at, k.search,
	c.id as creator_id, c.handle as creator_handle, c.kind as creator_kind, c.project as creator_project,
	c.name as creator_name, c.owner as creator_owner, c.home as creator_home,
	a.id as assignee_id, a.handle as assignee_handle, a.kind as assignee_kind, a.project as assignee_project,
	a.name as assignee_name, a.owner as assignee_owner, a.home as assignee_home,
	k.home
from tasks k
	join principals c on c.id = k.created_by
	left join principals a on a.id = k.assignee;
