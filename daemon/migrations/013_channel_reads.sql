-- Read tracking per channel. Until now a principal had one position over all its direct channels
-- (`principals.inbox_seq`), so acknowledging a message in one of them acknowledged every earlier
-- message in the others, read or not; topic channels had no read position at all, only each
-- session's delivery cursor.

-- How far a principal has read a channel: the highest `messages.seq` of that channel it has
-- acknowledged or posted itself. No row: nothing read yet. Never moves backwards. It is what
-- `unread` counts from in both kinds of channel, and what an agent is redelivered a direct
-- channel's messages after.
create table channel_reads (
	channel text not null references channels (name),
	principal_id text not null references principals (id),
	read_seq bigint not null,
	primary key (channel, principal_id)
);

-- Direct channels: the one position becomes the same position in each channel the principal takes
-- part in, as the last of that channel's messages at or before it. So what was acknowledged stays
-- acknowledged and what was not is still unread, channel by channel.
insert into channel_reads (channel, principal_id, read_seq)
select cp.channel, cp.principal_id, r.seq
from channel_participants cp
	join principals p on p.id = cp.principal_id
	cross join lateral (
		select max(m.seq) as seq from messages m where m.channel = cp.channel and m.seq <= p.inbox_seq
	) r
where r.seq is not null;

-- Topic channels: the only record of reading is the delivery cursor of each session that joined,
-- so a principal has read as far as the furthest of its sessions was sent. Those cursors stay as
-- they are and keep deciding what a session is redelivered. A principal that never joined a
-- channel has read none of it.
insert into channel_reads (channel, principal_id, read_seq)
select cm.channel, s.principal_id, max(r.seq)
from channel_members cm
	join sessions s on s.id = cm.session_id
	cross join lateral (
		select max(m.seq) as seq from messages m where m.channel = cm.channel and m.seq <= cm.last_seq
	) r
where r.seq is not null
group by cm.channel, s.principal_id;

alter table principals drop column inbox_seq;

-- What happened lately, newest first, is read by time across entries, messages and tasks
-- (`activity.list`); tasks have `tasks_updated_idx` already. `seq` breaks ties in commit order.
create index entry_revisions_revised_idx on entry_revisions (revised_at, seq);
create index messages_created_idx on messages (created_at, seq);
