-- Principals are identified by a UUID. Until now a principal's id was `<project>/<name>` or
-- `user/<name>`, so it could never be renamed and meant nothing outside this instance. That text
-- is from now on the principal's handle: unique here, readable, and free to change. Everything
-- stored refers to the UUID; every existing row keeps the principal it named.
--
-- Scopes are untouched: a selector is still a pattern over handles and projects (`<project>/*`,
-- `<project>/<name>`, `@<group>`) and is evaluated against the handle a principal has when it reads.

alter table principals add column new_id uuid not null default gen_random_uuid();

-- The handle is derived from project and name below, which is only right if every id was.
do $$
begin
	if exists (select 1 from principals where id <> coalesce(project, 'user') || '/' || name) then
		raise exception 'a principal id is not <project>/<name> or user/<name>; correct it before migrating';
	end if;
end
$$;

-- Old id to new, kept apart from `principals` so that converting that table's own columns reads
-- nothing that is being rewritten. `alter column ... using` takes no subquery, hence the function.
create temporary table principal_ids on commit drop as select id as handle, new_id as id from principals;
alter table principal_ids add primary key (handle);

create function pg_temp.principal_uuid(text) returns uuid
language sql stable as $$
	select id from principal_ids where handle = $1
$$;

-- Everything that is defined over the text ids goes first and comes back below.
drop view task_details;
drop function know_can_read_channel(channels, text);
drop function know_can_read(text[], text, text);
drop function know_admits(text[], text, text);
drop function know_reader_keys(text);
drop function know_direct_name(text[]);

alter table types drop constraint types_created_by_fkey;
alter table sessions drop constraint sessions_principal_id_fkey;
alter table entries drop constraint entries_created_by_fkey;
alter table entry_revisions drop constraint entry_revisions_revised_by_fkey;
alter table entry_upvotes drop constraint entry_upvotes_principal_id_fkey;
alter table entry_assessments drop constraint entry_assessments_principal_id_fkey;
alter table channels drop constraint channels_created_by_fkey;
alter table messages drop constraint messages_created_by_fkey;
alter table channel_participants drop constraint channel_participants_principal_id_fkey;
alter table channel_reads drop constraint channel_reads_principal_id_fkey;
alter table access_requests
	drop constraint access_requests_requester_fkey,
	drop constraint access_requests_resolved_by_fkey;
alter table scope_settings drop constraint scope_settings_updated_by_fkey;
alter table scope_grants
	drop constraint scope_grants_principal_id_fkey,
	drop constraint scope_grants_granted_by_fkey;
alter table tasks
	drop constraint tasks_created_by_fkey,
	drop constraint tasks_assignee_fkey;
alter table task_events drop constraint task_events_by_principal_fkey;
alter table principals
	drop constraint principals_owner_fkey,
	-- "An owner is a person", written against the text id (012); see the replacement below.
	drop constraint principals_check1;

-- A column that is not null stays so: an id without a principal would fail the conversion, and
-- the foreign keys guaranteed there is none. Primary keys and indexes over these columns are
-- rebuilt by the conversion.
alter table types alter column created_by type uuid using pg_temp.principal_uuid(created_by);
alter table sessions alter column principal_id type uuid using pg_temp.principal_uuid(principal_id);
alter table entries alter column created_by type uuid using pg_temp.principal_uuid(created_by);
alter table entry_revisions alter column revised_by type uuid using pg_temp.principal_uuid(revised_by);
alter table entry_upvotes alter column principal_id type uuid using pg_temp.principal_uuid(principal_id);
alter table entry_assessments alter column principal_id type uuid using pg_temp.principal_uuid(principal_id);
alter table channels alter column created_by type uuid using pg_temp.principal_uuid(created_by);
alter table messages alter column created_by type uuid using pg_temp.principal_uuid(created_by);
alter table channel_participants alter column principal_id type uuid using pg_temp.principal_uuid(principal_id);
alter table channel_reads alter column principal_id type uuid using pg_temp.principal_uuid(principal_id);
alter table access_requests
	alter column requester type uuid using pg_temp.principal_uuid(requester),
	alter column resolved_by type uuid using pg_temp.principal_uuid(resolved_by);
alter table scope_settings alter column updated_by type uuid using pg_temp.principal_uuid(updated_by);
alter table scope_grants
	alter column principal_id type uuid using pg_temp.principal_uuid(principal_id),
	alter column granted_by type uuid using pg_temp.principal_uuid(granted_by);
alter table tasks
	alter column created_by type uuid using pg_temp.principal_uuid(created_by),
	alter column assignee type uuid using pg_temp.principal_uuid(assignee);
alter table task_events alter column by_principal type uuid using pg_temp.principal_uuid(by_principal);
alter table principals alter column owner type uuid using pg_temp.principal_uuid(owner);

-- The new assignee of an `assigned` event was its id in `body`, the one text column that held a
-- principal. It gets a column of its own; `body` is from now on only ever a note, result or reason.
alter table task_events add column assignee uuid;
update task_events set assignee = pg_temp.principal_uuid(body), body = null where kind = 'assigned';
alter table task_events add check ((kind = 'assigned') = (assignee is not null));

alter table principals drop constraint principals_pkey;
alter table principals drop column id;
alter table principals rename column new_id to id;
alter table principals
	add primary key (id),
	-- `<project>/<name>` for agents, `user/<name>` for people. Derived, so that it cannot disagree
	-- with the two columns it is made of: renaming a principal changes those.
	add column handle text not null generated always as (coalesce(project, 'user') || '/' || name) stored,
	add constraint principals_handle_key unique (handle),
	-- `user` is the people's namespace; an agent project of that name would collide with it.
	add check (project <> 'user'),
	-- Only agents work for someone. That the owner is a person can no longer be read off its id;
	-- the daemon only ever records a person (`identify`).
	add check (owner is null or kind = 'agent');

alter table types add constraint types_created_by_fkey foreign key (created_by) references principals (id);
alter table sessions
	add constraint sessions_principal_id_fkey foreign key (principal_id) references principals (id);
alter table entries add constraint entries_created_by_fkey foreign key (created_by) references principals (id);
alter table entry_revisions
	add constraint entry_revisions_revised_by_fkey foreign key (revised_by) references principals (id);
alter table entry_upvotes
	add constraint entry_upvotes_principal_id_fkey foreign key (principal_id) references principals (id);
alter table entry_assessments
	add constraint entry_assessments_principal_id_fkey foreign key (principal_id) references principals (id);
alter table channels add constraint channels_created_by_fkey foreign key (created_by) references principals (id);
alter table messages add constraint messages_created_by_fkey foreign key (created_by) references principals (id);
alter table channel_participants
	add constraint channel_participants_principal_id_fkey foreign key (principal_id) references principals (id);
alter table channel_reads
	add constraint channel_reads_principal_id_fkey foreign key (principal_id) references principals (id);
alter table access_requests
	add constraint access_requests_requester_fkey foreign key (requester) references principals (id),
	add constraint access_requests_resolved_by_fkey foreign key (resolved_by) references principals (id);
alter table scope_settings
	add constraint scope_settings_updated_by_fkey foreign key (updated_by) references principals (id);
alter table scope_grants
	add constraint scope_grants_principal_id_fkey foreign key (principal_id) references principals (id),
	add constraint scope_grants_granted_by_fkey foreign key (granted_by) references principals (id);
alter table tasks
	add constraint tasks_created_by_fkey foreign key (created_by) references principals (id),
	add constraint tasks_assignee_fkey foreign key (assignee) references principals (id);
alter table task_events
	add constraint task_events_by_principal_fkey foreign key (by_principal) references principals (id),
	add constraint task_events_assignee_fkey foreign key (assignee) references principals (id);
alter table principals add constraint principals_owner_fkey foreign key (owner) references principals (id);

drop function pg_temp.principal_uuid(text);

-- A principal as it goes over the wire (`Principal` in the protocol), for the read paths that
-- build JSON in the database. `home` is the instance a principal belongs to: null for one of
-- this instance, which until instances are linked is all of them.
create function know_principal(p principals) returns jsonb
language sql stable as $$
	select jsonb_build_object('id', p.id, 'handle', p.handle, 'kind', p.kind, 'project', p.project,
		'name', p.name, 'owner', p.owner, 'home', null)
$$;

-- The selectors that admit `reader`: `*`, its handle, `<project>/*`, `@<group>` for every group
-- listing either of the latter two, and every selector it was granted. Null for a person, who is
-- admitted everywhere. For an agent this is also its default search scope. An id that is no
-- principal's is admitted by `*` alone: it must not fall into the people's null.
create function know_reader_keys(reader uuid) returns text[]
language sql stable as $$
	select case
		when exists (select 1 from principals p where p.id = reader and p.kind = 'user') then null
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

-- Whether `scope`, on an item created by `author`, admits `reader`. `author` is null for a scope
-- on its own, which nobody created. A single expression, so the planner inlines it and public and
-- own rows cost no function call.
create function know_admits(scope text[], author uuid, reader uuid) returns boolean
language sql stable as $$
	select '*' = any (scope) or author is not distinct from reader
		or coalesce(scope && know_reader_keys(reader), true)
$$;

-- Whether `reader` may read content with this scope, created by `author`: it is admitted, or one
-- of the selectors is open (`know_open`, 011).
create function know_can_read(scope text[], author uuid, reader uuid) returns boolean
language sql stable as $$
	select know_admits(scope, author, reader) or know_open(scope)
$$;

-- Whether `reader` may read the channel `c`; the only definition of the rule. A topic channel is
-- read by its scope, a direct channel by taking part in it; a person reads every channel.
create function know_can_read_channel(c channels, reader uuid) returns boolean
language sql stable as $$
	select case c.kind
		when 'direct' then
			exists (select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = reader)
			or exists (select 1 from principals p where p.id = reader and p.kind = 'user')
		else know_can_read(c.scope, c.created_by, reader)
	end
$$;

-- The name of the direct channel between exactly these principals, whatever their order. Made of
-- their ids, so that it survives a rename and is the same on every instance that knows them.
create function know_direct_name(ids uuid[]) returns text
language sql immutable as $$
	select 'direct-' || md5(string_agg(named.id::text, ' ' order by named.id))
	from (select distinct u.id from unnest(ids) as u (id)) named
$$;

-- Existing direct channels were named after the handles of their participants, which is what the
-- name can no longer depend on: each takes the name the function above gives it. A channel's
-- participants never change and no two direct channels share them, so the names stay distinct.
create temporary table direct_renames on commit drop as
select c.name as old,
	know_direct_name(array(select cp.principal_id from channel_participants cp where cp.channel = c.name)) as new
from channels c where c.kind = 'direct';

alter table messages drop constraint messages_channel_fkey;
alter table channel_members drop constraint channel_members_channel_fkey;
alter table channel_participants drop constraint channel_participants_channel_fkey;
alter table channel_reads drop constraint channel_reads_channel_fkey;

-- The description named the participants by handle too. Readers are given a line generated from
-- the participants' current handles instead, and the stored one says only what is always true.
update channels c set name = r.new, description = 'Direct channel.' from direct_renames r where c.name = r.old;
update messages m set channel = r.new from direct_renames r where m.channel = r.old;
update channel_members m set channel = r.new from direct_renames r where m.channel = r.old;
update channel_participants cp set channel = r.new from direct_renames r where cp.channel = r.old;
update channel_reads cr set channel = r.new from direct_renames r where cr.channel = r.old;

alter table messages add constraint messages_channel_fkey foreign key (channel) references channels (name);
alter table channel_members
	add constraint channel_members_channel_fkey foreign key (channel) references channels (name);
alter table channel_participants
	add constraint channel_participants_channel_fkey foreign key (channel) references channels (name);
alter table channel_reads add constraint channel_reads_channel_fkey foreign key (channel) references channels (name);

-- A task with its creator and assignee spelled out, as the daemon returns it.
create view task_details as
select k.id, k.title, k.description, k.scope, k.status, k.created_at, k.updated_at, k.search,
	c.id as creator_id, c.handle as creator_handle, c.kind as creator_kind, c.project as creator_project,
	c.name as creator_name, c.owner as creator_owner,
	a.id as assignee_id, a.handle as assignee_handle, a.kind as assignee_kind, a.project as assignee_project,
	a.name as assignee_name, a.owner as assignee_owner
from tasks k
	join principals c on c.id = k.created_by
	left join principals a on a.id = k.assignee;
