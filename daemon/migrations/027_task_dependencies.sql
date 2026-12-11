-- What a task waits for, and what it touches. Both say when work may start, and both belong to
-- the instance the task lives on: the copy a linked instance holds for a remote assignee carries
-- neither.
--
-- `task_dependencies`: the task waits for the blocker; it is ready only once every blocker is
-- done. `tasks.areas`: free labels for what the work touches, held exclusively while a task is
-- claimed, so two tasks that would collide are not worked on at the same time.
create table task_dependencies (
	task uuid not null references tasks (id),
	blocker uuid not null references tasks (id),
	-- Who made this task wait, and when: the history says why, this says what holds now.
	added_by uuid not null references principals (id),
	added_at timestamptz not null default now(),
	primary key (task, blocker),
	check (task <> blocker)
);

create index task_dependencies_blocker_idx on task_dependencies (blocker);

alter table tasks add column areas text[] not null default '{}';

create index tasks_areas_idx on tasks using gin (areas);

alter table task_events drop constraint task_events_kind_check;
alter table task_events add constraint task_events_kind_check
	check (kind in ('created', 'claimed', 'released', 'assigned', 'note', 'completed', 'cancelled', 'scope',
		'depends', 'area'));

-- Whether a task can be worked on now: it is open, nothing it waits for is still to be done (a
-- cancelled blocker never is, so it keeps the task waiting), and no claimed task holds an area of
-- it. A task without areas shares none, since `&&` on an empty array is false.
create function know_task_ready(task uuid) returns boolean
language sql stable as $$
	select k.status = 'open'
		and not exists (
			select 1 from task_dependencies d join tasks b on b.id = d.blocker
			where d.task = k.id and b.status <> 'done')
		and not exists (
			select 1 from tasks h
			where h.status = 'claimed' and h.id <> k.id and h.areas && k.areas)
	from tasks k where k.id = $1
$$;
