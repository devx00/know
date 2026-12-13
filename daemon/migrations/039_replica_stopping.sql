-- Replication, the third build: a subscription that has stopped, and what became of its copies.
--
-- `stopped` joins the states a subscription can be in. It is not an error state: a link ended, a
-- grant was revoked, a certificate expired or a person asked for it, and the cursor is kept so
-- that re-granting resumes where it left off rather than copying the slice again.
alter table replicas drop constraint replicas_state_check;
alter table replicas add constraint replicas_state_check check (state in ('idle', 'running', 'failed', 'stopped'));
-- Why it stopped, in the words the owner is shown, and when.
alter table replicas add column stopped_reason text;
alter table replicas add column stopped_at timestamptz;
-- The owner is told once per subscription, not once per entry: a link ending can take hundreds of
-- copies with it and that is one thing to say, not hundreds.
alter table replicas add column told_at timestamptz;

-- What became of a copy when its subscription stopped, in the words the reader is shown ("the
-- instance it came from is no longer linked"). Null while the subscription is running: a copy
-- carries this only once nothing is coming to refresh it, which is exactly what a reader of the
-- copy has no other way of knowing.
alter table entry_origins add column stopped_reason text;
