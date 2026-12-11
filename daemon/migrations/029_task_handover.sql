-- Handing a claimed task over (`task.hand`).
--
-- A worker whose branch is not merged yet must not complete its task: a task that waits for it
-- would become ready while the work is only on a branch. It hands the task to the agent that
-- integrates instead: the task stays claimed, so its areas stay held and nothing that waits for
-- it moves, and the assignee changes.
--
-- `handed` carries the new assignee in `assignee`, as `assigned` does, and what was handed over
-- in `body`. The constraint of 016 (`task_events_check`) allowed `assignee` on `assigned` alone.
alter table task_events drop constraint task_events_kind_check;
alter table task_events add constraint task_events_kind_check
	check (kind in ('created', 'claimed', 'released', 'assigned', 'handed', 'note', 'completed',
		'cancelled', 'scope', 'depends', 'area'));

alter table task_events drop constraint task_events_check;
alter table task_events add constraint task_events_assignee_check
	check ((kind in ('assigned', 'handed')) = (assignee is not null));
