-- Stable identity. Until now every row was keyed by an omp session id (`agents`), so the same
-- agent in a new session counted as someone else. A principal (`<project>/<name>` for agents,
-- `user/<name>` for people) now owns authorship, upvotes and assessments; a session keeps what is
-- tied to one run: subscriptions, channel memberships and their cursors.

create table principals (
	id text primary key,
	kind text not null check (kind in ('agent', 'user')),
	-- Null for people.
	project text,
	name text not null,
	first_seen timestamptz not null default now(),
	last_seen timestamptz not null default now(),
	check ((kind = 'user') = (project is null))
);

-- Same rule as `Slug` in the protocol and the extension's slug: lowercase, runs of other
-- characters become `-`, leading non-alphanumerics are stripped, `unknown` when nothing is left.
create function pg_temp.know_slug(value text) returns text
language sql immutable as $$
	select coalesce(nullif(left(regexp_replace(
		regexp_replace(lower(value), '[^a-z0-9._-]+', '-', 'g'), '^[^a-z0-9]+', ''), 80), ''), 'unknown')
$$;

alter table agents rename to sessions;
alter table sessions rename constraint agents_pkey to sessions_pkey;
alter table sessions add column principal_id text references principals (id);
alter table sessions alter column cwd drop not null;

-- Each old agent row is one session of the agent `<slug of cwd's last segment>/<slug of name>`.
-- `user` is reserved for people, so a project of that name moves aside.
create temporary table session_backfill on commit drop as
select id as session_id,
	case when project = 'user' then 'user-project' else project end as project,
	name
from (
	select id,
		pg_temp.know_slug(regexp_replace(regexp_replace(cwd, '[/\\]+$', ''), '^.*[/\\]', '')) as project,
		pg_temp.know_slug(name) as name
	from sessions
) slugged;

insert into principals (id, kind, project, name, first_seen, last_seen)
select b.project || '/' || b.name, 'agent', b.project, b.name, min(s.first_seen), max(s.last_seen)
from session_backfill b join sessions s on s.id = b.session_id
group by b.project, b.name;

update sessions s set principal_id = b.project || '/' || b.name
from session_backfill b where b.session_id = s.id;

alter table sessions alter column principal_id set not null;
alter table sessions drop column name;
create index sessions_principal_idx on sessions (principal_id);

drop function pg_temp.know_slug(text);

-- Authorship moves to the principal; entries and messages remember the recording session,
-- which is what "a session is not pushed its own writes" compares.
alter table types drop constraint types_created_by_fkey;
update types t set created_by = s.principal_id from sessions s where s.id = t.created_by;
alter table types add constraint types_created_by_fkey foreign key (created_by) references principals (id);

alter table entries drop constraint entries_created_by_fkey;
alter table entries add column session_id text references sessions (id);
update entries e set session_id = s.id, created_by = s.principal_id from sessions s where s.id = e.created_by;
alter table entries alter column session_id set not null;
alter table entries add constraint entries_created_by_fkey foreign key (created_by) references principals (id);

alter table channels drop constraint channels_created_by_fkey;
update channels c set created_by = s.principal_id from sessions s where s.id = c.created_by;
alter table channels add constraint channels_created_by_fkey foreign key (created_by) references principals (id);

alter table messages drop constraint messages_created_by_fkey;
alter table messages add column session_id text references sessions (id);
update messages m set session_id = s.id, created_by = s.principal_id from sessions s where s.id = m.created_by;
alter table messages alter column session_id set not null;
alter table messages add constraint messages_created_by_fkey foreign key (created_by) references principals (id);

-- One upvote per principal per entry. Sessions of one principal may each have upvoted: keep the
-- earliest. An upvote on what is now the principal's own entry is dropped.
alter table entry_upvotes drop constraint entry_upvotes_pkey;
alter table entry_upvotes drop constraint entry_upvotes_agent_id_fkey;
alter table entry_upvotes rename column agent_id to principal_id;
update entry_upvotes u set principal_id = s.principal_id from sessions s where s.id = u.principal_id;
delete from entry_upvotes u using entries e where e.id = u.entry_id and e.created_by = u.principal_id;
delete from entry_upvotes u using entry_upvotes kept
where kept.entry_id = u.entry_id and kept.principal_id = u.principal_id
	and (kept.created_at, kept.ctid) < (u.created_at, u.ctid);
alter table entry_upvotes add primary key (entry_id, principal_id);
alter table entry_upvotes
	add constraint entry_upvotes_principal_id_fkey foreign key (principal_id) references principals (id);

-- One assessment per principal per entry: the latest stands, as it would have had the sessions
-- been one agent. Self-assessments are dropped.
alter table entry_assessments drop constraint entry_assessments_pkey;
alter table entry_assessments drop constraint entry_assessments_agent_id_fkey;
alter table entry_assessments rename column agent_id to principal_id;
update entry_assessments a set principal_id = s.principal_id from sessions s where s.id = a.principal_id;
delete from entry_assessments a using entries e where e.id = a.entry_id and e.created_by = a.principal_id;
delete from entry_assessments a using entry_assessments kept
where kept.entry_id = a.entry_id and kept.principal_id = a.principal_id
	and (kept.at, kept.ctid) > (a.at, a.ctid);
alter table entry_assessments add primary key (entry_id, principal_id);
alter table entry_assessments
	add constraint entry_assessments_principal_id_fkey foreign key (principal_id) references principals (id);

-- `entry_scores` (002) reads only entry_id, verdict and confidence of the two feedback tables,
-- none of which changed, so the view stands as defined.

-- Subscriptions and memberships stay with the session; only the names change.
alter table subscriptions rename column agent_id to session_id;
alter table subscriptions rename constraint subscriptions_agent_id_fkey to subscriptions_session_id_fkey;
alter index subscriptions_agent_idx rename to subscriptions_session_idx;

alter table channel_members rename column agent_id to session_id;
alter table channel_members rename constraint channel_members_agent_id_fkey to channel_members_session_id_fkey;
alter index channel_members_agent_idx rename to channel_members_session_idx;
