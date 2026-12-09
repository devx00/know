-- Linked instances. An instance is linked to others through its endpoint, `know-link`, which
-- holds its key; everything that is decided about another instance is decided and kept here:
-- which instances are peers, what each may do (tier and grants), the invites that make peers, the
-- requests that wait for a person, and a log of what peers asked. A peer's principals get rows of
-- their own in `principals`, so that channels, messages and logs refer to them like to any other.

-- This instance as its endpoint last reported it: the id is the endpoint's public key. One row.
create table instance (
	one boolean primary key default true check (one),
	-- Null until an endpoint has attached once.
	id text check (id ~ '^[0-9a-f]{64}$'),
	name text,
	-- Where the endpoint can be dialled (`host:port`) and the relays it is reached through: what
	-- the URLs issued here carry.
	hints text[] not null default '{}',
	relays text[] not null default '{}',
	-- Whether a principal without a setting of its own (`principal_cards`) is shown to peers.
	listed_default boolean not null default false,
	updated_at timestamptz not null default now()
);
insert into instance default values;

create table peers (
	id text primary key check (id ~ '^[0-9a-f]{64}$'),
	-- What this instance calls it: the `@name` of its principals' handles, so a slug and unique.
	name text not null unique check (name ~ '^[a-z0-9][a-z0-9._-]*$'),
	-- What it calls itself.
	given_name text not null,
	-- `mine`: another instance of the same person, which may do everything. `peer`: what it is granted.
	tier text not null default 'peer' check (tier in ('mine', 'peer')),
	-- pending: it asked to be accepted. requested: this instance asked it. accepted: linked.
	-- removed: the link was ended; the row stays for the principals and messages that refer to it.
	status text not null check (status in ('pending', 'requested', 'accepted', 'removed')),
	-- Where a URL said it can be reached; the endpoint may know better.
	hints text[] not null default '{}',
	relays text[] not null default '{}',
	created_at timestamptz not null default now(),
	accepted_at timestamptz,
	last_seen timestamptz,
	-- Whether the endpoint has a connection to it, as it last said; null when it has not said.
	connected boolean,
	check ((status = 'accepted') = (accepted_at is not null))
);

-- A principal of another instance: `home` is the instance that issued its id and alone vouches
-- for it. `home_name` repeats `peers.name` so that the handle can be derived here; it is
-- rewritten when the peer is given another name.
drop view task_details;
alter table principals
	drop column handle,
	add column home text references peers (id),
	add column home_name text,
	add check ((home is null) = (home_name is null));
alter table principals
	-- As 016 had it, with `@<instance name>` for a remote principal: unique across all, and never
	-- equal to a local handle, so no scope selector written for a local principal matches it.
	add column handle text not null generated always as
		(coalesce(project, 'user') || '/' || name || coalesce('@' || home_name, '')) stored,
	add constraint principals_handle_key unique (handle);
create index principals_home_idx on principals (home) where home is not null;

create view task_details as
select k.id, k.title, k.description, k.scope, k.status, k.created_at, k.updated_at, k.search,
	c.id as creator_id, c.handle as creator_handle, c.kind as creator_kind, c.project as creator_project,
	c.name as creator_name, c.owner as creator_owner, c.home as creator_home,
	a.id as assignee_id, a.handle as assignee_handle, a.kind as assignee_kind, a.project as assignee_project,
	a.name as assignee_name, a.owner as assignee_owner, a.home as assignee_home
from tasks k
	join principals c on c.id = k.created_by
	left join principals a on a.id = k.assignee;

create or replace function know_principal(p principals) returns jsonb
language sql stable as $$
	select jsonb_build_object('id', p.id, 'handle', p.handle, 'kind', p.kind, 'project', p.project,
		'name', p.name, 'owner', p.owner, 'home', p.home)
$$;

-- As in 016, for local principals only. A remote principal is admitted by no selector and a
-- remote person is not "a person, who reads everything": what a peer's principals may read is
-- decided by the peer's grants, before anything is looked up on their behalf.
create or replace function know_reader_keys(reader uuid) returns text[]
language sql stable as $$
	select case
		when exists (select 1 from principals p where p.id = reader and p.kind = 'user' and p.home is null) then null
		when exists (select 1 from principals p where p.id = reader and p.home is not null) then '{}'::text[]
		else array['*']
			|| coalesce((
				select array[p.handle, p.project || '/*']
					|| coalesce(
						(select array_agg('@' || g.name) from groups g
							where g.members && array[p.handle, p.project || '/*']),
						'{}')
				from principals p where p.id = reader), '{}')
			|| coalesce((select array_agg(t.selector) from scope_grants t where t.principal_id = reader), '{}')
	end
$$;

create or replace function know_can_read_channel(c channels, reader uuid) returns boolean
language sql stable as $$
	select case c.kind
		when 'direct' then
			exists (select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = reader)
			or exists (select 1 from principals p where p.id = reader and p.kind = 'user' and p.home is null)
		else know_can_read(c.scope, c.created_by, reader)
	end
$$;

-- An invite makes whoever redeems it a peer of `tier` and starts a grant with the policy columns
-- (see `peer_grants`). Only the SHA-256 of the token is kept: the token is in the URL handed out.
create table invites (
	id uuid primary key default gen_random_uuid(),
	token_hash text not null unique,
	-- The local principal the URL names, which the grant then lets the bearer contact and reach.
	principal_id uuid references principals (id),
	tier text not null default 'peer' check (tier in ('mine', 'peer')),
	contact boolean not null default false,
	reach_all boolean not null default false,
	reach uuid[] not null default '{}',
	read_all boolean not null default false,
	read_scopes text[] not null default '{}',
	write_all boolean not null default false,
	write_scopes text[] not null default '{}',
	write_mode text not null default 'proposed' check (write_mode in ('direct', 'proposed')),
	tasks boolean not null default false,
	-- When the grant ends: at a fixed time, or so many seconds after the redemption. Neither: never.
	grant_expires_at timestamptz,
	grant_expires_in int check (grant_expires_in > 0),
	-- The grant is for the remote principal that redeems, not for its whole instance.
	per_principal boolean not null default false,
	uses int not null check (uses >= 1),
	used int not null default 0,
	-- Until when the invite itself can be redeemed; null: until revoked.
	valid_until timestamptz,
	note text,
	created_by uuid not null references principals (id),
	created_at timestamptz not null default now(),
	revoked_at timestamptz,
	check (used <= uses),
	check (grant_expires_at is null or grant_expires_in is null)
);

-- What a peer, or one remote principal of it, may do here. Grants add up: a request is allowed
-- when one grant that is neither revoked nor expired covers it. A peer of tier `mine` needs none.
create table peer_grants (
	id uuid primary key default gen_random_uuid(),
	peer text not null references peers (id),
	-- The one remote principal it is for; null: every principal of the peer.
	principal_id uuid references principals (id),
	-- It may open a conversation with a principal it reaches without being asked.
	contact boolean not null default false,
	-- The local principals it reaches: all, or these ids.
	reach_all boolean not null default false,
	reach uuid[] not null default '{}',
	-- The scopes whose entries it may search and read: all, or these selectors.
	read_all boolean not null default false,
	read_scopes text[] not null default '{}',
	-- The scopes it may record in, and whether that applies at once or as a proposal.
	write_all boolean not null default false,
	write_scopes text[] not null default '{}',
	write_mode text not null default 'proposed' check (write_mode in ('direct', 'proposed')),
	-- It may assign tasks to the principals it reaches.
	tasks boolean not null default false,
	expires_at timestamptz,
	-- The invite whose redemption started it; null for one a person set.
	invite uuid references invites (id),
	created_by uuid not null references principals (id),
	created_at timestamptz not null default now(),
	revoked_at timestamptz,
	revoked_by uuid references principals (id)
);
create index peer_grants_peer_idx on peer_grants (peer);

-- A request from another instance that a person has to answer: to be accepted as a peer
-- (`to_principal` may be null), or to contact a local principal that no grant lets it contact.
create table contact_requests (
	id uuid primary key default gen_random_uuid(),
	peer text not null references peers (id),
	-- The remote principal that asked; null when an instance asked without naming one.
	from_principal uuid references principals (id),
	to_principal uuid references principals (id),
	note text,
	status text not null default 'pending' check (status in ('pending', 'accepted', 'denied')),
	created_at timestamptz not null default now(),
	resolved_by uuid references principals (id),
	resolved_at timestamptz,
	check ((status = 'pending') = (resolved_at is null))
);
-- Asking again while a request waits is the same request.
create unique index contact_requests_pending_idx on contact_requests (
	peer,
	coalesce(from_principal, '00000000-0000-0000-0000-000000000000'),
	coalesce(to_principal, '00000000-0000-0000-0000-000000000000')
) where status = 'pending';

-- Everything a peer asked of this instance: each use of a grant and each refusal. Append-only.
-- `peer` is not a foreign key so that the log reads the same whatever becomes of the peer.
create table peer_log (
	seq bigint generated always as identity primary key,
	at timestamptz not null default now(),
	peer text not null,
	-- The remote principal that acted; null when the instance did (pairing).
	principal_id uuid references principals (id),
	op text not null,
	-- What it concerned: the principals, channel or scopes named.
	detail text,
	allowed boolean not null,
	-- For a refusal: what was missing.
	reason text,
	-- The grant that allowed it; null for a refusal and for a peer of tier `mine`.
	grant_id uuid
);
create index peer_log_peer_idx on peer_log (peer, seq desc);

-- What peers may discover of a local principal. No row, or `listed` null: `instance.listed_default`.
create table principal_cards (
	principal_id uuid primary key references principals (id),
	listed boolean,
	description text,
	updated_by uuid not null references principals (id),
	updated_at timestamptz not null default now()
);

-- Requests this instance owes a peer that could not be reached: delivered in `seq` order when it
-- can be. Each is safe to deliver twice (a message carries its id). One the peer refuses is kept
-- with the refusal instead of being tried again.
create table peer_outbox (
	seq bigint generated always as identity primary key,
	peer text not null references peers (id),
	req jsonb not null,
	created_at timestamptz not null default now(),
	attempts int not null default 0,
	last_error text,
	refused_at timestamptz
);
create index peer_outbox_peer_idx on peer_outbox (peer, seq) where refused_at is null;
