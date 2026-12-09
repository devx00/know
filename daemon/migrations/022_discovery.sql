-- Phases 4 and 5: being found (by URL, by linked instances, on the local network, through a
-- hub), and what happens when a stranger asks to be linked. Discovery is not access: a method
-- only decides what can be FOUND; whoever finds something still has to pair and be granted.

-- ─── What this instance is found by ─────────────────────────────────────────────────────────

-- One row per way of being found. `url` and `linked` are on from the start: an address someone
-- was handed, and the instances already linked with this one, could always see this much.
create table discovery_methods (
	method text primary key check (method in ('url', 'linked', 'mdns', 'hub')),
	enabled boolean not null default false,
	-- Whether the instance's own card is shown, its people, and which agents.
	shows_instance boolean not null default true,
	shows_people boolean not null default false,
	agents text not null default 'listed' check (agents in ('none', 'listed', 'all')),
	updated_by uuid references principals (id),
	updated_at timestamptz not null default now()
);
insert into discovery_methods (method, enabled, shows_instance, shows_people, agents) values
	('url', true, true, false, 'listed'),
	('linked', true, true, true, 'listed'),
	('mdns', false, true, false, 'listed'),
	('hub', false, true, false, 'listed');

alter table instance
	-- What the instance says of itself on its card.
	add column description text,
	-- It listens on the local network without announcing itself there.
	add column browse_mdns boolean not null default false,
	-- It is a directory for the instances linked with it.
	add column serves_hub boolean not null default false,
	-- How a request to be linked without an invite is taken, and whether accepting one asks for
	-- the confirmation code. `auto` grants `pairing_auto_grant` to whoever asks: off by default.
	add column pairing_requests text not null default 'ask' check (pairing_requests in ('invite', 'ask', 'auto')),
	add column pairing_confirm boolean not null default false,
	add column pairing_auto_grant jsonb;

-- An agent that takes a contact request without a person being asked.
alter table principal_cards add column auto_accept boolean not null default false;

-- ─── Hubs ───────────────────────────────────────────────────────────────────────────────────

-- A linked instance this one uses as a directory: it publishes its cards there, asks it for
-- others, or both. A row with neither is removed.
create table hubs (
	peer text primary key references peers (id) on delete cascade,
	publish boolean not null default false,
	query boolean not null default false,
	published_at timestamptz,
	created_by uuid not null references principals (id),
	created_at timestamptz not null default now(),
	check (publish or query)
);

-- What this instance, serving as a hub, lists for each instance that publishes to it. Kept as
-- published, for the time that instance asked for; nothing here is vouched for but who published it.
create table hub_listings (
	instance text primary key references peers (id) on delete cascade,
	instance_card jsonb not null,
	people jsonb not null default '[]'::jsonb,
	agents jsonb not null default '[]'::jsonb,
	published_at timestamptz not null default now(),
	expires_at timestamptz not null
);
create index hub_listings_live_idx on hub_listings (expires_at);

-- ─── What this instance found ───────────────────────────────────────────────────────────────

-- An instance heard of: on the local network (the endpoint reports it) or through a hub. The
-- cards are what it says of itself, read when it was asked (`peer.cards`); `addrs` is where it
-- was heard. Nothing here is proven: the id is a claim until the instance is dialled.
create table found_instances (
	id text not null check (id ~ '^[0-9a-f]{64}$'),
	via text not null check (via in ('url', 'linked', 'mdns', 'hub')),
	-- `via = 'hub'`: which hub said so.
	hub text references peers (id) on delete cascade,
	addrs text[] not null default '{}',
	-- What it announces on the local network (`LanCard`), unread except for the name it carries.
	data text,
	instance_card jsonb,
	people jsonb not null default '[]'::jsonb,
	agents jsonb not null default '[]'::jsonb,
	-- When its cards were last read from it, as opposed to merely hearing of it.
	asked_at timestamptz,
	seen_at timestamptz not null default now(),
	primary key (id, via)
);

-- ─── Pairing codes ──────────────────────────────────────────────────────────────────────────

-- An invite can also carry a short code for entering by hand, good for minutes. Only its hash is
-- kept. Wrong codes are counted so that guessing ends the invite rather than the code's life.
alter table invites
	add column code_hash text,
	add column code_until timestamptz,
	add column code_wrong int not null default 0;
create index invites_code_idx on invites (code_hash) where code_hash is not null;

-- Wrong codes by the instance that sent them: five from one instance end the invite, as do
-- twenty in all.
create table invite_tries (
	invite uuid not null references invites (id) on delete cascade,
	instance text not null,
	wrong int not null default 0,
	last_at timestamptz not null default now(),
	primary key (invite, instance)
);
