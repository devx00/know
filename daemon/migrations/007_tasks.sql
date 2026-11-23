-- Task tracking. A task carries a scope like an entry or a channel, but with a stricter reading:
-- outside its scope a task does not exist at all (no stub, no listing), so every read path filters
-- on `know_can_read(scope, created_by, reader)` before it looks at anything else.
create table tasks (
	id uuid primary key default gen_random_uuid(),
	title text not null,
	description text not null,
	scope text[] not null,
	status text not null default 'open' check (status in ('open', 'claimed', 'done', 'cancelled')),
	created_by text not null references principals (id),
	-- Who is doing it. Kept when the task is finished; a task cancelled while open never had one.
	assignee text references principals (id),
	created_at timestamptz not null default now(),
	-- When its status, assignee, scope or notes last changed.
	updated_at timestamptz not null default now(),
	search tsvector generated always as (to_tsvector('english', title || ' ' || description)) stored,
	check (status <> 'open' or assignee is null),
	check (status not in ('claimed', 'done') or assignee is not null)
);

create index tasks_search_idx on tasks using gin (search);
create index tasks_scope_idx on tasks using gin (scope);
create index tasks_updated_idx on tasks (updated_at desc);
create index tasks_assignee_idx on tasks (assignee) where assignee is not null;

-- Append-only history of a task. `seq` orders events of one transaction, which share `at`.
create table task_events (
	seq bigint generated always as identity primary key,
	task uuid not null references tasks (id),
	kind text not null
		check (kind in ('created', 'claimed', 'released', 'assigned', 'note', 'completed', 'cancelled', 'scope')),
	by_principal text not null references principals (id),
	-- The note, result or reason; the new assignee's id for `assigned`; null otherwise.
	body text,
	at timestamptz not null default now()
);

create index task_events_task_idx on task_events (task, seq);

-- A task with its creator and assignee spelled out, as the daemon returns it.
create view task_details as
select k.id, k.title, k.description, k.scope, k.status, k.created_at, k.updated_at, k.search,
	c.id as creator_id, c.kind as creator_kind, c.project as creator_project, c.name as creator_name,
	a.id as assignee_id, a.kind as assignee_kind, a.project as assignee_project, a.name as assignee_name
from tasks k
	join principals c on c.id = k.created_by
	left join principals a on a.id = k.assignee;

-- The task a direct message is about (the daemon announces task changes to the other party by
-- direct message); null for an ordinary message. Not a foreign key, like `request`.
alter table direct_messages add column task uuid;

-- `create or replace` can only append columns, so `task` goes last.
create or replace view direct_message_details as
select d.id, d.seq, d.thread, d.body, d.request, d.session_id, d.created_at, d.search,
	f.id as from_id, f.kind as from_kind, f.project as from_project, f.name as from_name,
	t.id as to_id, t.kind as to_kind, t.project as to_project, t.name as to_name,
	d.task
from direct_messages d
	join principals f on f.id = d.from_principal
	join principals t on t.id = d.to_principal;
