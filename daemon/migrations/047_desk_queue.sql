-- The desk becomes an inbox: a report is queued and acknowledged, and reaches an agent only at a
-- drain its owner ran or scheduled. See docs/desk.md.
--
-- Three things change here. The desk no longer needs an agent: `enabled` without one means it
-- takes reports and queues them, and nothing else. The queue has a schedule of its own, which
-- knowd runs with a timer. And a report keeps its text until a drain makes a task of it, whether
-- or not its sender was admitted, because nothing is given to anybody at the door any more.

-- An agent is no longer what makes a desk: queue only is a desk.
alter table desk drop constraint desk_check;

alter table desk
	-- The schedule: every so many seconds, or at a time of day on this machine's clock, or — both
	-- null, which is how every desk starts — not at all, and a person drains it by hand.
	add column drain_every_s int,
	add column drain_at text,
	-- What a drain makes of what it takes: a task each for the desk's agent, or nothing.
	add column drain_into text not null default 'tasks',
	-- When the queue was last drained, by hand or by the schedule; what the timer counts from.
	add column drained_at timestamptz;
alter table desk
	add constraint desk_drain_every_s_check check (drain_every_s is null or drain_every_s between 60 and 2678400),
	add constraint desk_drain_at_check check (drain_at is null or drain_at ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	-- One or the other says when, never both: two answers to "when" is one too many to read.
	add constraint desk_drain_when_check check (drain_every_s is null or drain_at is null),
	add constraint desk_drain_into_check check (drain_into in ('tasks', 'nothing'));

-- A queued report keeps its text until a drain takes it, and a declined one keeps none: it was
-- never read to anybody, and its sender is told the state and nothing else.
alter table desk_reports drop constraint desk_reports_check;
alter table desk_reports
	add column drained_at timestamptz,
	add column declined_at timestamptz;
-- What is on record was given to the agent as it arrived, which is what a drain does now.
update desk_reports set drained_at = created_at where task is not null;
alter table desk_reports
	add constraint desk_reports_text_check check (task is null or body is null),
	add constraint desk_reports_declined_check check (declined_at is null or (task is null and body is null)),
	add constraint desk_reports_drained_check check ((task is null) = (drained_at is null));

-- The queue is what a drain reads and what the owner's inbox lists.
drop index desk_reports_held_idx;
create index desk_reports_queued_idx on desk_reports (created_at) where task is null and declined_at is null;

-- On the reporting side: a desk now answers a state, and never text. The notes and the result a
-- desk used to send are dropped; what was kept of them is another instance's word about work this
-- instance cannot see, and no reader is shown it any more.
alter table desk_sent rename column status to state;
alter table desk_sent drop constraint desk_sent_status_check;
alter table desk_sent drop column notes, drop column result;
update desk_sent set state = case state when 'claimed' then 'taken up' when 'done' then 'closed' when 'cancelled' then 'closed' else 'received' end;
alter table desk_sent alter column state set default 'received';
alter table desk_sent add constraint desk_sent_state_check check (state in ('received', 'taken up', 'closed', 'declined'));

drop index desk_sent_open_idx;
create index desk_sent_open_idx on desk_sent (asked_at nulls first) where state in ('received', 'taken up');
