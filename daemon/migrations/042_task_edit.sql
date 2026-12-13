-- Rewriting what a task asks for (`task.edit`).
--
-- A title and a description could not be changed once the task existed, so amending a task meant
-- cancelling it and creating another: its history and its id were lost with it. An `edited` event
-- records the change and keeps the title and description as they stood in `body`, so a rewrite
-- can be read against the text the assignee took on.
--
-- The constraint of 029 (`task_events_kind_check`) listed the kinds before this one.
alter table task_events drop constraint task_events_kind_check;
alter table task_events add constraint task_events_kind_check
	check (kind in ('created', 'claimed', 'released', 'assigned', 'handed', 'note', 'completed',
		'cancelled', 'edited', 'scope', 'depends', 'area'));
