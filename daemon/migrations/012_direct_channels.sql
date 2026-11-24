-- Direct messages stop being a concept of their own: a conversation between principals is a
-- channel of kind `direct`, and its messages are channel messages in the one message log. Every
-- agent also names the person it works for, who takes part in the direct channels made with it.

-- The person an agent works for, as its sessions declare (the latest declaration stands). Null for
-- people, and for agents that have not connected since this was introduced.
alter table principals
	add column owner text references principals (id),
	add check (owner is null or (kind = 'agent' and starts_with(owner, 'user/')));

-- `topic`: a named subject that sessions join. `direct`: no purpose beyond its participants
-- messaging each other; found by who it is between, never joined or left, and without a scope.
alter table channels add column kind text not null default 'topic' check (kind in ('topic', 'direct'));

-- Who takes part in a direct channel: the principals it is between and, as of its creation, the
-- person each agent among them works for. Topic channels have no rows here (see `channel_members`).
create table channel_participants (
	channel text not null references channels (name),
	principal_id text not null references principals (id),
	primary key (channel, principal_id)
);
create index channel_participants_principal_idx on channel_participants (principal_id);

-- The name of the direct channel between exactly these principals, whatever their order: what
-- makes "the channel between A and B" one channel. Byte order, so that it does not depend on the
-- database's collation.
create function know_direct_name(ids text[]) returns text
language sql immutable as $$
	select 'direct-' || md5(string_agg(named.id, ' ' order by named.id collate "C"))
	from (select distinct u.id from unnest(ids) as u (id)) named
$$;

-- Whether `reader` may read the channel `c`; the only definition of the rule, like `know_can_read`
-- for scopes. A topic channel is read by its scope, a direct channel by taking part in it; a
-- person reads every channel.
create function know_can_read_channel(c channels, reader text) returns boolean
language sql stable as $$
	select case c.kind
		when 'direct' then
			exists (select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = reader)
			or exists (select 1 from principals p where p.id = reader and p.kind = 'user')
		else know_can_read(c.scope, c.created_by, reader)
	end
$$;

-- What a message announces or answers, as direct messages had it: an access request or a task.
-- Null for an ordinary message. Not foreign keys, as before.
alter table messages
	add column request uuid,
	add column task uuid;

-- Every thread becomes the direct channel between its two principals. A thread has no creator;
-- whoever wrote first stands in. Agents had no owner when these were made, so nobody else takes part.
insert into channels (name, kind, description, created_by, created_at, scope)
select know_direct_name(array[t.a, t.b]), 'direct', 'Direct channel between ' || t.a || ' and ' || t.b || '.',
	coalesce((select d.from_principal from direct_messages d where d.thread = t.id order by d.seq limit 1), t.a),
	t.created_at, '{}'
from dm_threads t;

insert into channel_participants (channel, principal_id)
select know_direct_name(array[t.a, t.b]), party.id
from dm_threads t cross join lateral (values (t.a), (t.b)) as party (id);

-- The messages keep their ids and move to the end of the message log in the order they had, so
-- each conversation reads as before. `messages.seq` of earlier channel messages does not change,
-- so membership cursors keep their meaning.
insert into messages (id, channel, body, created_by, session_id, created_at, request, task)
select d.id, know_direct_name(array[t.a, t.b]), d.body, d.from_principal, d.session_id, d.created_at, d.request, d.task
from direct_messages d join dm_threads t on t.id = d.thread
order by d.seq;

-- `principals.inbox_seq` is from now on a position in the message log: the highest acknowledged
-- `messages.seq` over all direct channels the principal takes part in. The move kept the order,
-- so each cursor maps to the new position of the last message it had passed: what was acknowledged
-- is not delivered again, and what was not is still owed.
update principals p set inbox_seq = coalesce(
	(select max(m.seq) from direct_messages d join messages m on m.id = d.id where d.seq <= p.inbox_seq),
	(select min(m.seq) - 1 from direct_messages d join messages m on m.id = d.id),
	0);

drop view direct_message_details;
drop table direct_messages;
drop table dm_threads;

-- `create or replace` can only append columns, so the owners go last.
create or replace view task_details as
select k.id, k.title, k.description, k.scope, k.status, k.created_at, k.updated_at, k.search,
	c.id as creator_id, c.kind as creator_kind, c.project as creator_project, c.name as creator_name,
	a.id as assignee_id, a.kind as assignee_kind, a.project as assignee_project, a.name as assignee_name,
	c.owner as creator_owner, a.owner as assignee_owner
from tasks k
	join principals c on c.id = k.created_by
	left join principals a on a.id = k.assignee;
