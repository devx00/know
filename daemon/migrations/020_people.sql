-- Addressing and people across instances.
--
-- 1. A project's main agent is addressed by the project alone: its handle is `<project>`, no
--    longer `<project>/main`. Its name stays `main`; only the handle leaves it out, so nothing
--    that refers to a principal changes. Selectors that named the old handle are rewritten.
-- 2. A person can hold a key, and each of their instances a certificate signed by it: one person
--    on several instances is then a checked fact, for this instance's own people and for others'.
-- 3. What arrives for a person waits in an inbox; senders can be blocked; a conversation can be
--    handed to a new agent session, which a component on the host starts.

-- ─── Handles ────────────────────────────────────────────────────────────────────────────────

-- A second session of a main agent was given `main-2`, `main-3`; it is `2`, `3` from now on, so
-- that its handle reads `<project>/2`. Where that name is taken in the project the old one stays.
create temporary table renumbered on commit drop as
select p.id, p.project, p.name as was, substring(p.name from 6) as now
from principals p
where p.home is null and p.kind = 'agent' and p.name ~ '^main-[0-9]+$'
	and not exists (
		select 1 from principals o
		where o.home is null and o.project = p.project and o.name = substring(p.name from 6));
update principals p set name = r.now from renumbered r where r.id = p.id;

-- A selector as it reads now: `<project>/main` is `<project>`, and a renumbered agent's follows it.
create function pg_temp.selector_now(selector text) returns text
language sql stable as $$
	select coalesce(
		(select r.project || '/' || r.now from renumbered r where r.project || '/' || r.was = selector),
		regexp_replace(selector, '^([^/@*]+)/main$', '\1'))
$$;

-- A scope as it reads now, in its order, each selector once.
create function pg_temp.scope_now(scope text[]) returns text[]
language sql stable as $$
	select coalesce(array_agg(s.now order by s.first), '{}')
	from (
		select pg_temp.selector_now(u.selector) as now, min(u.at) as first
		from unnest(scope) with ordinality as u (selector, at)
		group by 1
	) s
$$;

update entries set scope = pg_temp.scope_now(scope) where scope <> pg_temp.scope_now(scope);
update entries set related_scopes = pg_temp.scope_now(related_scopes) where related_scopes <> pg_temp.scope_now(related_scopes);
update channels set scope = pg_temp.scope_now(scope) where scope <> pg_temp.scope_now(scope);
update tasks set scope = pg_temp.scope_now(scope) where scope <> pg_temp.scope_now(scope);
update groups set members = pg_temp.scope_now(members) where members <> pg_temp.scope_now(members);
update proposals set scope = pg_temp.scope_now(scope) where scope <> pg_temp.scope_now(scope);
update peer_grants set read_scopes = pg_temp.scope_now(read_scopes) where read_scopes <> pg_temp.scope_now(read_scopes);
update peer_grants set write_scopes = pg_temp.scope_now(write_scopes) where write_scopes <> pg_temp.scope_now(write_scopes);
update invites set read_scopes = pg_temp.scope_now(read_scopes) where read_scopes <> pg_temp.scope_now(read_scopes);
update invites set write_scopes = pg_temp.scope_now(write_scopes) where write_scopes <> pg_temp.scope_now(write_scopes);
-- No selector could be a bare project until now, so none of these meets one that exists.
update scope_settings set selector = pg_temp.selector_now(selector) where selector <> pg_temp.selector_now(selector);
update scope_grants set selector = pg_temp.selector_now(selector) where selector <> pg_temp.selector_now(selector);
update access_requests set scope = pg_temp.selector_now(scope) where scope is not null and scope <> pg_temp.selector_now(scope);

-- The handle is generated, and a generated column's expression cannot be changed in place.
drop view task_details;
alter table principals drop column handle;
alter table principals
	add column handle text not null generated always as (
		case
			when project is null then 'user/' || name
			when name = 'main' then project
			else project || '/' || name
		end || coalesce('@' || home_name, '')) stored,
	add constraint principals_handle_key unique (handle);

create view task_details as
select k.id, k.title, k.description, k.scope, k.status, k.created_at, k.updated_at, k.search,
	c.id as creator_id, c.handle as creator_handle, c.kind as creator_kind, c.project as creator_project,
	c.name as creator_name, c.owner as creator_owner, c.home as creator_home,
	a.id as assignee_id, a.handle as assignee_handle, a.kind as assignee_kind, a.project as assignee_project,
	a.name as assignee_name, a.owner as assignee_owner, a.home as assignee_home,
	k.home
from tasks k
	join principals c on c.id = k.created_by
	left join principals a on a.id = k.assignee;

-- As 019, with the selector of a principal of a `mine` instance written as a local handle is now.
create or replace function know_reader_keys(reader uuid) returns text[]
language sql stable as $$
	select case
		when know_standing(reader) in ('peer', 'none') then '{}'::text[]
		when exists (select 1 from principals p where p.id = reader and p.kind = 'user') then null
		else array['*']
			|| coalesce((
				select array[k.own, p.project || '/*']
					|| coalesce(
						(select array_agg('@' || g.name) from groups g where g.members && array[k.own, p.project || '/*']),
						'{}')
				from principals p,
					lateral (select case when p.name = 'main' then p.project else p.project || '/' || p.name end as own) k
				where p.id = reader), '{}')
			|| coalesce((select array_agg(t.selector) from scope_grants t where t.principal_id = reader), '{}')
	end
$$;

-- ─── People ─────────────────────────────────────────────────────────────────────────────────

-- A person with a person key. `id` is derived from the key, so every instance gives the same
-- person the same id. `secret` is the key's secret half, on the instances the person keeps it on:
-- there their instances can be certified and revoked.
create table persons (
	id uuid primary key,
	key text not null unique,
	name text not null,
	secret text,
	created_at timestamptz not null default now()
);

-- The person a principal is, once that is proven: for a local person by creating a key or
-- adopting a certificate for this instance, for a person of another instance by the certificate
-- that instance showed.
alter table principals add column person uuid references persons (id);
create index principals_person_idx on principals (person) where person is not null;

-- An instance that a certificate of the person's key names as theirs. This instance's own is
-- among them. `certificate` is kept as it was given, to be shown to others.
create table person_instances (
	person uuid not null references persons (id),
	instance text not null,
	certificate text not null,
	issued_at timestamptz not null,
	expires_at timestamptz,
	hints text[] not null default '{}',
	relays text[] not null default '{}',
	primary key (person, instance)
);
create index person_instances_instance_idx on person_instances (instance);

-- The person said that an instance is no longer theirs, signed with their key. A certificate
-- issued before `at` counts for nothing; one issued later certifies the instance anew.
create table person_revocations (
	person uuid not null references persons (id),
	instance text not null,
	statement text not null,
	at timestamptz not null,
	primary key (person, instance)
);

-- A certificate for this instance that a linked instance sent, for a person here to adopt.
create table certificate_offers (
	certificate text primary key,
	from_peer text not null references peers (id),
	person_key text not null,
	person_name text not null,
	at timestamptz not null default now()
);

-- Whether tier `mine` rests on a certificate of a key that a person of this instance holds too,
-- rather than on a person's word.
alter table peers add column proven boolean not null default false;

-- The parties of a direct channel: a person with a key counts once, whichever of their
-- instances' principals takes part, so that every instance derives the same channel name.
create function know_parties(ids uuid[]) returns uuid[]
language sql stable as $$
	select coalesce(array_agg(distinct coalesce(p.person, u.id)), '{}')
	from unnest(ids) as u (id) left join principals p on p.id = u.id
$$;

-- A direct channel is renamed when one of its participants proves to be a person with a key.
alter table messages drop constraint messages_channel_fkey,
	add constraint messages_channel_fkey foreign key (channel) references channels (name) on update cascade;
alter table channel_members drop constraint channel_members_channel_fkey,
	add constraint channel_members_channel_fkey foreign key (channel) references channels (name) on update cascade;
alter table channel_participants drop constraint channel_participants_channel_fkey,
	add constraint channel_participants_channel_fkey foreign key (channel) references channels (name) on update cascade;
alter table channel_reads drop constraint channel_reads_channel_fkey,
	add constraint channel_reads_channel_fkey foreign key (channel) references channels (name) on update cascade;

-- ─── Blocks ─────────────────────────────────────────────────────────────────────────────────

-- A sender this instance refuses: one principal, a person (with their instances and the agents
-- that work for them), or a whole instance. In force until it expires or is lifted.
create table blocks (
	id uuid primary key default gen_random_uuid(),
	principal_id uuid references principals (id),
	person uuid references persons (id),
	instance text references peers (id),
	reason text,
	created_by uuid not null references principals (id),
	created_at timestamptz not null default now(),
	expires_at timestamptz,
	lifted_at timestamptz,
	check (num_nonnulls(principal_id, person, instance) = 1)
);
create index blocks_live_idx on blocks (principal_id, person, instance) where lifted_at is null;

-- ─── The inbox ──────────────────────────────────────────────────────────────────────────────

-- A conversation in which someone wrote to a person of this instance, until they deal with it.
-- At most one is `new` per person and channel; what arrives meanwhile is gathered by it.
create table inbox_items (
	id uuid primary key default gen_random_uuid(),
	principal_id uuid not null references principals (id),
	channel text not null references channels (name) on update cascade,
	from_principal uuid not null references principals (id),
	first_seq bigint not null,
	last_seq bigint not null,
	messages int not null default 1,
	state text not null default 'new' check (state in ('new', 'answered', 'dismissed', 'handed')),
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	handed_to uuid references principals (id),
	handoff uuid,
	prompt text
);
create unique index inbox_items_open_key on inbox_items (principal_id, channel) where state = 'new';
create index inbox_items_recent_idx on inbox_items (principal_id, updated_at desc);

-- A request to start an agent session for an inbox item. knowd cannot start one: a component on
-- the person's machine takes the request, starts the session and says what became of it.
create table handoffs (
	id uuid primary key default gen_random_uuid(),
	item uuid not null references inbox_items (id),
	principal_id uuid not null references principals (id),
	from_principal uuid not null references principals (id),
	channel text not null references channels (name) on update cascade,
	brief text not null,
	prompt text,
	project text,
	cwd text,
	status text not null default 'pending' check (status in ('pending', 'claimed', 'started', 'failed')),
	host text,
	session_principal uuid references principals (id),
	error text,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);
create index handoffs_pending_idx on handoffs (principal_id, created_at) where status = 'pending';
