create table agents (
	id text primary key,
	name text not null,
	cwd text not null,
	first_seen timestamptz not null default now(),
	last_seen timestamptz not null default now()
);

create table types (
	name text not null,
	version int not null,
	description text not null,
	schema jsonb not null,
	created_by text not null references agents (id),
	created_at timestamptz not null default now(),
	primary key (name, version)
);

-- Append-only. `seq` doubles as the event log position: writers take
-- pg_advisory_xact_lock before inserting, so seq order equals commit order and
-- a subscription cursor can never skip a later-committing lower seq.
create table entries (
	id uuid primary key default gen_random_uuid(),
	seq bigint generated always as identity unique,
	type_name text not null,
	type_version int not null,
	topic text not null,
	tags text[] not null default '{}',
	title text not null,
	data jsonb not null,
	created_by text not null references agents (id),
	created_at timestamptz not null default now(),
	search tsvector generated always as (
		to_tsvector('english', title) || jsonb_to_tsvector('english', data, '["string", "numeric"]')
	) stored,
	foreign key (type_name, type_version) references types (name, version)
);

create index entries_search_idx on entries using gin (search);
create index entries_tags_idx on entries using gin (tags);
create index entries_data_idx on entries using gin (data jsonb_path_ops);
create index entries_topic_idx on entries (topic text_pattern_ops);
create index entries_type_idx on entries (type_name, seq desc);

create table subscriptions (
	id uuid primary key default gen_random_uuid(),
	agent_id text not null references agents (id),
	topic text,
	tags text[],
	type_name text,
	deliver text not null,
	-- Highest acknowledged entries.seq; delivery resumes after it.
	last_seq bigint not null,
	created_at timestamptz not null default now(),
	check (topic is not null or tags is not null or type_name is not null)
);

create index subscriptions_agent_idx on subscriptions (agent_id);
