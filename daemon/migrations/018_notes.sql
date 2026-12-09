-- Notes: the cheap way to contribute. A note is an entry of the built-in type `note` (free text,
-- optionally the entries it is about), so scopes, links, history and search by meaning work as
-- for any entry; what sets it apart is decided by the daemon from the type name: notes are left
-- out of reads unless asked for, and only `note.add` and `note.resolve` write them.

-- A built-in type has no creator.
alter table types alter column created_by drop not null;

do $$
begin
	if exists (select 1 from types where name = 'note') then
		raise exception 'a type named `note` exists already, and that name is now the built-in type of notes: move its entries to a type of another name before migrating';
	end if;
end
$$;

-- `notify` false: no subscription, no `watch` and no `activity.list` carries a note. Whoever waits
-- for notes asks for them (`note.watch`). `embed` true: notes are found by meaning like entries.
insert into types (name, version, description, schema, key, refs, embed, notify, created_by)
values (
	'note', 1,
	'A note: something worth knowing, left in passing and not yet reviewed. Built in; written with note.add and ended with note.resolve.',
	'{
		"type": "object",
		"properties": {
			"text": { "type": "string", "minLength": 1 },
			"about": { "type": "array", "items": { "type": "string", "format": "uuid", "x-know-ref": "*" } },
			"context": { "type": "string" }
		},
		"required": ["text"],
		"additionalProperties": false
	}'::jsonb,
	null,
	'[{ "field": "about", "type": "*", "many": true }]'::jsonb,
	true, false, null
);

-- What became of a note. A note without a row here is pending; resolving one retires its entry in
-- the same transaction, so "pending" is also "current revision not retired".
create table note_resolutions (
	note_id uuid primary key references entries (id),
	-- promoted: proper entries were recorded from it. merged: it was added to existing ones.
	-- discarded: neither.
	outcome text not null check (outcome in ('promoted', 'merged', 'discarded')),
	reason text not null,
	resolved_by uuid not null references principals (id),
	resolved_at timestamptz not null default now()
);

-- The entries a note was promoted to or merged into: what lets an entry be asked for its sources.
create table note_entries (
	note_id uuid not null references note_resolutions (note_id),
	entry_id uuid not null references entries (id),
	primary key (note_id, entry_id)
);
create index note_entries_entry_idx on note_entries (entry_id);

-- Pending notes are counted for every watcher whenever one is added or resolved.
create index entry_revisions_pending_notes_idx on entry_revisions (entry_id)
	where type_name = 'note' and current and not retired;

-- A curator is an agent a person trusts with notes: it reads and resolves every note, whatever
-- its scope, because notes stay within their writer's project and curation is done for everyone.
alter table principals
	add column curator boolean not null default false,
	add check (not curator or (kind = 'agent' and home is null));

create function know_curator(reader uuid) returns boolean
language sql stable as $$
	select exists (select 1 from principals p where p.id = reader and p.curator)
$$;

-- What being a curator lets `reader` read beyond its scopes: every note, and every entry that a
-- pending note is about, for as long as that note is pending. Nothing else.
create function know_curates(entry uuid, type_name text, reader uuid) returns boolean
language sql stable as $$
	select know_curator(reader) and (
		type_name = 'note'
		or exists (
			select 1
			from entry_links l
				join entry_revisions r on r.entry_id = l.entry_id and r.revision = l.revision
			where l.target_id = entry and l.current and l.field = 'about'
				and r.type_name = 'note' and not r.retired
		)
	)
$$;

-- Whether `reader` may read an entry: by its scope (`know_can_read`), or as a curator. The only
-- definition of the rule for entries; every read path of entries calls it. A single expression
-- like `know_can_read`, so that it is inlined and the curator's part is only looked at for rows
-- the scope does not already let through.
create function know_can_read_entry(scope text[], author uuid, entry uuid, type_name text, reader uuid)
returns boolean
language sql stable as $$
	select know_can_read(scope, author, reader) or know_curates(entry, type_name, reader)
$$;
