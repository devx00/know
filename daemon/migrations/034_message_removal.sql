-- A person can remove a message from a channel: the text goes, the row stays, so that readers see
-- that something was removed and by whom rather than a gap, and so that a linked instance that
-- holds the same message by id can be told to remove its own.
alter table messages add column removed_at timestamptz;
alter table messages add column removed_by uuid references principals (id);

-- The search vector is generated from the body, so a removed message leaves the index by itself.
