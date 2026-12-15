-- Replication: what the scope of a copy follows, kept apart from what the source last said of it.
-- `source_scope` is provenance, refreshed by every holder on every pull. It was also the baseline a
-- `source` holder compared the copy's scope with, to tell a restriction at the source from a
-- re-scoping here. A copy can be held by a `source` subscription and a `local` one at once, and the
-- `local` one refreshes `source_scope` without applying it: the copy's unchanged scope then no
-- longer matched the baseline, read as a person's re-scoping, and the restriction never reached it.
-- `followed_scope` is the baseline alone, moved only where a holder that follows the source weighs
-- the copy.
alter table entry_origins add column followed_scope text[];
-- A copy from before this has nothing better than what it last recorded. One a `local` holder had
-- already moved past its baseline is read as re-scoped here, as it was before this migration.
update entry_origins set followed_scope = source_scope;
