-- The desk: one agent of this instance that takes a report from an instance that is not linked
-- with it, and the reports this instance filed at the desks of others. See docs/desk.md.
--
-- Nothing here makes a stranger a peer: no row in `peers`, no grant. What is kept of an instance
-- that reported is its reports, when it was heard from, and whether it is blocked.

-- This instance's desk. One row; off until a person turns it on, and never on without an agent.
create table desk (
	one boolean primary key default true check (one),
	enabled boolean not null default false,
	-- The local agent that gets the reports.
	agent uuid references principals (id),
	kinds text[] not null default '{issue,help}' check (kinds <@ '{issue,help}'::text[] and cardinality(kinds) > 0),
	-- One line on the desk's card: what it is for.
	description text,
	-- Reports one instance may file in an hour, all instances together, and how many may be open.
	per_instance_hour int not null default 6 check (per_instance_hour between 1 and 1000),
	total_hour int not null default 30 check (total_hour between 1 and 10000),
	open_max int not null default 50 check (open_max between 1 and 10000),
	-- Said by a person who turned the desk on although the endpoint is reached beyond the local network.
	beyond_local boolean not null default false,
	-- On the reporting side: agents here may report to any desk that is found. A person turns it
	-- off to hold them to the desks in `desk_trust`.
	trust_any boolean not null default true,
	updated_by uuid references principals (id),
	updated_at timestamptz not null default now(),
	check (not enabled or agent is not null)
);
insert into desk default values;

-- An instance that filed a report here, or was blocked before it could. `instance` is its id as
-- the link endpoint authenticated it; `name` is what it called itself. `person_key` is the key
-- of the person its last report showed a valid certificate of, and `person_name` what that
-- certificate calls them.
create table desk_reporters (
	instance text primary key check (instance ~ '^[0-9a-f]{64}$'),
	name text,
	person_key text check (person_key ~ '^[0-9a-f]{64}$'),
	person_name text,
	first_seen timestamptz not null default now(),
	last_seen timestamptz not null default now(),
	blocked_at timestamptz,
	-- Null with `blocked_at` set: until lifted.
	blocked_until timestamptz,
	block_reason text,
	blocked_by uuid references principals (id)
);

-- Whose reports reach the desk's agent: an instance, by id, or every instance that shows a valid
-- certificate of a person's key. A report from anyone else is held until a person here admits
-- its instance or its person. The instances of this instance's own person need no row.
create table desk_admitted (
	kind text not null check (kind in ('instance', 'person')),
	-- The instance's id, or the person's key: 64 hex characters either way.
	value text not null check (value ~ '^[0-9a-f]{64}$'),
	-- What it was called when it was admitted; a label, nothing is decided by it.
	name text,
	added_by uuid references principals (id),
	added_at timestamptz not null default now(),
	primary key (kind, value)
);

-- A report taken here. From an admitted reporter it is a task of this instance, assigned to the
-- desk agent. From anyone else it is held: no task, and its text is kept here (`body`) until a
-- person admits the reporter, when it becomes a task and the text is dropped from this row. A
-- held report nobody let through in seven days is deleted. `ticket` is what the reporter calls
-- it, and `token_hash` the SHA-256 of what it has to show to ask after it.
create table desk_reports (
	ticket uuid primary key,
	instance text not null references desk_reporters (instance),
	-- What the reporting instance called itself, and who it said filed the report there.
	name text not null,
	filed_as text,
	kind text not null check (kind in ('issue', 'help')),
	subject text not null,
	task uuid references tasks (id),
	body text,
	-- The agent the report was given to, which is whose notes its reporter may read; null while held.
	agent uuid references principals (id),
	-- The key of the person the reporting instance showed a valid certificate of with this report.
	person_key text check (person_key ~ '^[0-9a-f]{64}$'),
	check ((task is null) = (body is not null)),
	token_hash text not null,
	-- How often the reporter added to it; a report takes a few additions and no more.
	follows int not null default 0,
	created_at timestamptz not null default now()
);
create index desk_reports_instance_idx on desk_reports (instance, created_at desc);
create index desk_reports_task_idx on desk_reports (task);
create index desk_reports_held_idx on desk_reports (created_at) where task is null;

-- The limits count what the peer log already records of the desk.
create index peer_log_desk_idx on peer_log (at) where allowed and op in ('desk.report', 'desk.follow');

-- On the reporting side: the desks agents of this instance may report to, by instance id.
create table desk_trust (
	instance text primary key check (instance ~ '^[0-9a-f]{64}$'),
	-- What it was called when it was trusted; a label, nothing is decided by it.
	name text,
	added_by uuid references principals (id),
	added_at timestamptz not null default now()
);

-- A report this instance filed at another instance's desk. The token is kept as it is: it has to
-- be shown again each time the state is asked for.
create table desk_sent (
	ticket uuid primary key,
	desk text not null check (desk ~ '^[0-9a-f]{64}$'),
	desk_name text not null,
	-- Where the desk's instance was dialled.
	hints text[] not null default '{}',
	relays text[] not null default '{}',
	token text not null,
	kind text not null check (kind in ('issue', 'help')),
	subject text not null,
	body text not null,
	filed_by uuid not null references principals (id),
	-- `held`: the desk has it, and its agent does not until the desk's owner admits this instance.
	status text not null default 'open' check (status in ('held', 'open', 'claimed', 'done', 'cancelled')),
	-- What the desk agent wrote, oldest first: [{ at, body }].
	notes jsonb not null default '[]'::jsonb,
	result text,
	created_at timestamptz not null default now(),
	-- When the desk was last asked, and when its answer last differed from what is kept here.
	asked_at timestamptz,
	changed_at timestamptz,
	-- How often in a row the desk did not answer; it is asked after less often the longer that lasts.
	failures int not null default 0,
	-- Notices this report caused here; a desk can cause only so many before the report ends.
	told int not null default 0
);
create index desk_sent_open_idx on desk_sent (asked_at nulls first) where status in ('held', 'open', 'claimed');
