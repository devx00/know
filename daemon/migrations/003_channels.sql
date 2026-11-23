create table channels (
	name text primary key,
	description text not null,
	created_by text not null references agents (id),
	created_at timestamptz not null default now()
);

-- Append-only. `seq` is global across channels and doubles as the delivery log
-- position: writers take pg_advisory_xact_lock before inserting, so seq order
-- equals commit order and a membership cursor can never skip a later-committing
-- lower seq.
create table messages (
	id uuid primary key default gen_random_uuid(),
	seq bigint generated always as identity unique,
	channel text not null references channels (name),
	body text not null,
	created_by text not null references agents (id),
	created_at timestamptz not null default now(),
	search tsvector generated always as (to_tsvector('english', body)) stored
);

create index messages_search_idx on messages using gin (search);
create index messages_channel_idx on messages (channel, seq);

create table channel_members (
	channel text not null references channels (name),
	agent_id text not null references agents (id),
	deliver text not null,
	-- Highest acknowledged messages.seq; delivery resumes after it.
	last_seq bigint not null,
	joined_at timestamptz not null default now(),
	primary key (channel, agent_id)
);

create index channel_members_agent_idx on channel_members (agent_id);
