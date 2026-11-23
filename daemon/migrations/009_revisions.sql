-- Versioned entries. Until now an `entries` row was both the thing known and its only content.
-- An entry is now a stable identity (`entries`: id, type, key, scope, who first recorded it) with
-- one immutable row per revision in `entry_revisions`, which is the old table and stays the event
-- log: `seq` is still assigned under ENTRY_LOCK and subscription cursors keep their meaning. Every
-- existing row becomes revision 1 of an entry with its old id.
--
-- What refers to an entry from outside (upvotes, access requests, link targets, the scope) refers
-- to `entries.id`; an assessment belongs to the revision it checked.

drop view entry_scores;

alter table entry_upvotes drop constraint entry_upvotes_entry_id_fkey;
alter table entry_assessments drop constraint entry_assessments_entry_id_fkey;
alter table access_requests drop constraint access_requests_entry_id_fkey;

-- Per type version, like the schema. `key` names the top-level data fields that identify what an
-- entry describes; `refs` is what `x-know-ref` in the schema declares, as [{field, type, many}].
alter table types
	add column key text[],
	add column refs jsonb not null default '[]',
	add column embed boolean not null default true,
	add column notify boolean not null default true;

alter table entries rename to entry_revisions;
alter table entry_revisions drop constraint entries_pkey;
alter table entry_revisions rename column id to entry_id;
alter table entry_revisions alter column entry_id drop default;
alter table entry_revisions rename column created_by to revised_by;
alter table entry_revisions rename column created_at to revised_at;
alter table entry_revisions rename constraint entries_seq_key to entry_revisions_seq_key;
alter table entry_revisions rename constraint entries_created_by_fkey to entry_revisions_revised_by_fkey;
alter table entry_revisions rename constraint entries_session_id_fkey to entry_revisions_session_id_fkey;
alter table entry_revisions
	rename constraint entries_type_name_type_version_fkey to entry_revisions_type_name_type_version_fkey;
alter sequence entries_seq_seq rename to entry_revisions_seq_seq;
alter index entries_topic_idx rename to entry_revisions_topic_idx;
alter index entries_type_idx rename to entry_revisions_type_idx;
alter index entries_embedding_idx rename to entry_revisions_embedding_idx;
-- Rebuilt below over current revisions only.
drop index entries_search_idx, entries_tags_idx, entries_data_idx, entries_unembedded_idx;

create table entries (
	id uuid primary key default gen_random_uuid(),
	-- Fixed for life; a revision may only move to another version of it.
	type_name text not null,
	-- The values of the type's key fields, in the order the type lists them; null for a type without key.
	key jsonb,
	scope text[] not null default '{*}',
	created_by text not null references principals (id),
	created_at timestamptz not null default now(),
	-- Target of the foreign key that holds every revision to its entry's type.
	unique (id, type_name)
);

-- At most one entry per (type, key), retired ones included: a thing that comes back is the same
-- thing. The hash only keeps the index tuple small for long keys such as file paths; lookups
-- compare `key` as well.
create unique index entries_key_idx on entries (type_name, md5(key::text)) where key is not null;

insert into entries (id, type_name, scope, created_by, created_at)
select entry_id, type_name, scope, revised_by, revised_at from entry_revisions;

-- No read path filters by scope (it only decides what is returned), so `entries_scope_idx` goes
-- with the column and is not rebuilt.
alter table entry_revisions
	drop column scope,
	add column revision int not null default 1 check (revision >= 1),
	-- The newest revision of its entry; the only one queries and searches see.
	add column current boolean not null default true,
	add column retired boolean not null default false,
	-- Why the revision was made (for a retirement, the reason).
	add column change text,
	-- The type version's settings when the revision was recorded. Copied here so that the embedding
	-- worker's backlog index and the log replay leave quiet types out without visiting `types`.
	add column embed boolean not null default true,
	add column notify boolean not null default true,
	add primary key (entry_id, revision),
	add foreign key (entry_id, type_name) references entries (id, type_name),
	add check ((revision = 1) = (change is null));
alter table entry_revisions alter column revision drop default;

create unique index entry_revisions_current_idx on entry_revisions (entry_id) where current;
create index entry_revisions_search_idx on entry_revisions using gin (search) where current;
create index entry_revisions_tags_idx on entry_revisions using gin (tags) where current;
create index entry_revisions_data_idx on entry_revisions using gin (data jsonb_path_ops) where current;
-- The embedding worker's backlog: only current revisions of embedded types are ever embedded.
create index entry_revisions_unembedded_idx on entry_revisions (seq) where embedding is null and embed and current;

alter table entry_upvotes
	add constraint entry_upvotes_entry_id_fkey foreign key (entry_id) references entries (id);
alter table access_requests
	add constraint access_requests_entry_id_fkey foreign key (entry_id) references entries (id);

-- One assessment per principal per revision. Those made so far checked what is now revision 1.
alter table entry_assessments add column revision int not null default 1;
alter table entry_assessments alter column revision drop default;
alter table entry_assessments drop constraint entry_assessments_pkey;
alter table entry_assessments add primary key (entry_id, revision, principal_id);
alter table entry_assessments
	add constraint entry_assessments_revision_fkey
		foreign key (entry_id, revision) references entry_revisions (entry_id, revision);

-- References between entries: `field` of the source revision's data holds the id of `target_id`
-- (see `types.refs`). `current` mirrors the source revision's flag, so following references in
-- either direction never visits superseded revisions.
create table entry_links (
	entry_id uuid not null,
	revision int not null,
	field text not null,
	target_id uuid not null references entries (id),
	current boolean not null default true,
	primary key (entry_id, revision, field, target_id),
	foreign key (entry_id, revision) references entry_revisions (entry_id, revision)
);
create index entry_links_out_idx on entry_links (entry_id, field, target_id) where current;
create index entry_links_in_idx on entry_links (target_id, field, entry_id) where current;

-- The only definition of a score; every read path joins it on (entry_id, revision). One row per
-- revision, including those without feedback (0, 0, 0, 0.5, weight 1). Upvotes are the entry's and
-- the same on each of its revisions; assessments count only for the revision they checked.
--   confidence = (0.5 + V) / (1 + V + R), V / R = summed confidence of verified / refuted assessments
--   weight     = (1 + ln(1 + upvotes)) * (0.5 + confidence)
-- The aggregates are lateral so that a lookup of a few revisions costs a few index probes
-- instead of aggregating both feedback tables.
create view entry_scores as
select entry_id, revision, upvotes, verified, refuted, confidence,
	(1 + ln(1 + upvotes::float8)) * (0.5 + confidence) as weight
from (
	select r.entry_id, r.revision, u.upvotes, a.verified, a.refuted,
		(0.5 + a.v) / (1 + a.v + a.r) as confidence
	from entry_revisions r
	cross join lateral (
		select count(*)::int as upvotes from entry_upvotes where entry_id = r.entry_id
	) u
	cross join lateral (
		select count(*) filter (where verdict = 'verified')::int as verified,
			count(*) filter (where verdict = 'refuted')::int as refuted,
			coalesce(sum(confidence) filter (where verdict = 'verified'), 0) as v,
			coalesce(sum(confidence) filter (where verdict = 'refuted'), 0) as r
		from entry_assessments where entry_id = r.entry_id and revision = r.revision
	) a
) scored;
