-- Search by scope. A scope's selectors now also say where an item belongs: a query looks only in
-- the scopes it names (by default `*` and those that admit the caller). Two rules follow from one
-- set of reader keys, and each has exactly one definition below:
--   know_admits    the reader is a person, the creator, named by a selector or granted one
--   know_can_read  know_admits, or one of the selectors is open
-- Entries and channels are read by `know_can_read`; tasks, which exist only for those who can act
-- on them, by `know_admits`.

-- What a person decided about a selector. Without a row a selector is restricted and undescribed.
-- An open selector lets anyone who names it read what is there; it is still not searched by default.
create table scope_settings (
	selector text primary key check (selector <> '*'),
	open boolean not null default false,
	-- What belongs in the scope, for those deciding whether to look there or ask for access.
	description text,
	updated_by text not null references principals (id),
	updated_at timestamptz not null default now()
);

-- A person admitted `principal_id` to a selector that does not name it. Like scopes, grants are
-- not rewritten when a group goes away: a grant of a missing group's selector matches nothing.
create table scope_grants (
	selector text not null check (selector <> '*'),
	principal_id text not null references principals (id),
	granted_by text not null references principals (id),
	granted_at timestamptz not null default now(),
	primary key (selector, principal_id)
);
create index scope_grants_principal_idx on scope_grants (principal_id);

-- The selectors that admit `reader`: `*`, its own id, `<project>/*`, `@<group>` for every group
-- listing either of the latter two, and every selector it was granted. Null for a person, who is
-- admitted everywhere. For an agent this is also its default search scope.
create or replace function know_reader_keys(reader text) returns text[]
language sql stable as $$
	select case
		when exists (select 1 from principals p where p.id = reader and p.kind = 'user') then null
		else array['*', reader, split_part(reader, '/', 1) || '/*']
			|| coalesce(
				(select array_agg('@' || g.name) from groups g
					where g.members && array[reader, split_part(reader, '/', 1) || '/*']),
				'{}')
			|| coalesce((select array_agg(t.selector) from scope_grants t where t.principal_id = reader), '{}')
	end
$$;

-- Whether `scope`, on an item created by `author`, admits `reader`. A single expression, so the
-- planner inlines it and public and own rows cost no function call.
create function know_admits(scope text[], author text, reader text) returns boolean
language sql stable as $$
	select '*' = any (scope) or author = reader or coalesce(scope && know_reader_keys(reader), true)
$$;

-- Whether one of the selectors is open. Kept apart from `know_can_read` because a subquery would
-- stop that from being inlined.
create function know_open(scope text[]) returns boolean
language sql stable as $$
	select exists (select 1 from scope_settings s where s.open and s.selector = any (scope))
$$;

-- Whether `reader` may read content with this scope, created by `author`. Same signature as
-- before (005); what is new is the open selector, looked up only for rows that do not admit the
-- reader.
create or replace function know_can_read(scope text[], author text, reader text) returns boolean
language sql stable as $$
	select know_admits(scope, author, reader) or know_open(scope)
$$;

-- Pointers: other scopes that hold knowledge related to the entry. The entry's, like its scope,
-- not a revision's.
alter table entries add column related_scopes text[] not null default '{}';

-- Branch origin: set while a revision's content was written on a branch of `branch_project` that
-- is not merged yet. Merging or abandoning the branch clears all three, so "marked" is simply
-- "not null" and a branch name can be used again afterwards.
alter table entry_revisions
	add column branch_project text,
	add column branch_name text,
	add column branch_commit text,
	add check ((branch_project is null) = (branch_name is null)),
	add check (branch_commit is null or branch_name is not null);
create index entry_revisions_branch_idx on entry_revisions (branch_project, branch_name)
	where branch_name is not null;

-- A request is now for one entry or for one restricted scope. Every request so far is for an entry.
alter table access_requests
	alter column entry_id drop not null,
	add column scope text check (scope <> '*'),
	add check ((entry_id is null) <> (scope is null));
create unique index access_requests_pending_scope_idx on access_requests (scope, requester) where status = 'pending';
