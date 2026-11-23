-- Scoping. Entries (here) and channels (006) carry a scope: the selectors naming who may read their
-- content. `know_can_read` below is the only definition of the rule; every read path calls it.

alter table entries
	add column scope text[] not null default '{*}',
	-- The creator's public description, shown to readers outside the scope in place of title and data.
	add column summary text;
create index entries_scope_idx on entries using gin (scope);

-- Named sets of readers, addressed in a scope as `@<name>`. Members are `<project>/*` or
-- `<project>/<name>`; groups do not nest. Scopes are not rewritten when a group goes away: a
-- selector naming a missing group admits nobody.
create table groups (
	name text primary key,
	description text not null,
	members text[] not null default '{}',
	updated_at timestamptz not null default now()
);
create index groups_members_idx on groups using gin (members);

create table access_requests (
	id uuid primary key default gen_random_uuid(),
	entry_id uuid not null references entries (id),
	requester text not null references principals (id),
	reason text not null,
	status text not null default 'pending' check (status in ('pending', 'granted', 'denied')),
	created_at timestamptz not null default now(),
	resolved_by text references principals (id),
	resolved_at timestamptz,
	check ((status = 'pending') = (resolved_by is null) and (status = 'pending') = (resolved_at is null))
);
create unique index access_requests_pending_idx on access_requests (entry_id, requester) where status = 'pending';
create index access_requests_entry_idx on access_requests (entry_id);
create index access_requests_requester_idx on access_requests (requester);

-- The selectors that admit `reader`: `*`, its own id, `<project>/*`, and `@<group>` for every group
-- listing either of the latter two. Null for a person, who is in every scope.
--
-- Evaluated once per restricted row a query returns (public and own rows never reach it, see
-- `know_can_read`). Queries page at 100 rows or fewer, so two index lookups per row are cheap
-- enough not to cache.
create function know_reader_keys(reader text) returns text[]
language sql stable as $$
	select case
		when exists (select 1 from principals p where p.id = reader and p.kind = 'user') then null
		else array['*', reader, split_part(reader, '/', 1) || '/*'] || coalesce(
			(select array_agg('@' || g.name) from groups g
				where g.members && array[reader, split_part(reader, '/', 1) || '/*']),
			'{}')
	end
$$;

-- Whether the principal `reader` may read content with this scope, created by the principal
-- `author`: the reader is a person, or the author, or admitted by one of the selectors.
-- A single expression, so the planner inlines it and public and own rows cost no function call.
create function know_can_read(scope text[], author text, reader text) returns boolean
language sql stable as $$
	select '*' = any (scope) or author = reader or coalesce(scope && know_reader_keys(reader), true)
$$;
