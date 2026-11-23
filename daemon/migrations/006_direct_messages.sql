-- Who may join, read and search a channel; everyone can see that it exists.
alter table channels add column scope text[] not null default '{*}';

-- One row per unordered pair of principals: the pair is stored sorted, so the thread between A and
-- B is the same row whoever writes first.
create table dm_threads (
	id uuid primary key default gen_random_uuid(),
	a text not null references principals (id),
	b text not null references principals (id),
	created_at timestamptz not null default now(),
	check (a < b),
	unique (a, b)
);

create index dm_threads_b_idx on dm_threads (b);

-- Append-only. `seq` is global across threads and doubles as the delivery log position: writers
-- take pg_advisory_xact_lock before inserting, so seq order equals commit order and an inbox
-- cursor can never skip a later-committing lower seq.
create table direct_messages (
	id uuid primary key default gen_random_uuid(),
	seq bigint generated always as identity unique,
	thread uuid not null references dm_threads (id),
	from_principal text not null references principals (id),
	to_principal text not null references principals (id),
	session_id text not null references sessions (id),
	body text not null,
	-- The access request this message announces or answers; null for an ordinary message.
	request uuid,
	created_at timestamptz not null default now(),
	search tsvector generated always as (to_tsvector('english', body)) stored
);

create index direct_messages_search_idx on direct_messages using gin (search);
create index direct_messages_thread_idx on direct_messages (thread, seq);
create index direct_messages_inbox_idx on direct_messages (to_principal, seq);

-- Highest acknowledged direct_messages.seq addressed to the principal; delivery resumes after it.
-- It belongs to the principal, not a session, so a message sent while no session was running
-- reaches the next one.
alter table principals add column inbox_seq bigint not null default 0;

-- A direct message with both of its principals spelled out, as the daemon returns it.
create view direct_message_details as
select d.id, d.seq, d.thread, d.body, d.request, d.session_id, d.created_at, d.search,
	f.id as from_id, f.kind as from_kind, f.project as from_project, f.name as from_name,
	t.id as to_id, t.kind as to_kind, t.project as to_project, t.name as to_name
from direct_messages d
	join principals f on f.id = d.from_principal
	join principals t on t.id = d.to_principal;
