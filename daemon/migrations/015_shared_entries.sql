-- The knowledge entry a message shares; null for an ordinary message. Entries are never deleted
-- (they are retired), so unlike `request` and `task` this can be a foreign key. Sharing grants
-- nothing: whether a reader sees the entry or its stub is decided when the entry is read.
alter table messages add column entry uuid references entries (id);

-- Message search also matches the title of a shared entry; this keeps that side of it from
-- visiting the ordinary messages.
create index messages_entry_idx on messages (entry) where entry is not null;
