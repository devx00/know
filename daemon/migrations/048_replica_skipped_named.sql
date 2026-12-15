-- Replication: what a pass could not bring is named as the source named it. A malformed entry in a
-- page is listed and passed over rather than failing the pass, and its id may be the very thing
-- that is malformed: a `uuid` column would refuse to list it, and the listing would fail the pass
-- it was meant to spare.
alter table replica_skipped alter column entry_id type text;
