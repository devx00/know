-- Polling for search readiness should not scan the documents. The pending subset already
-- has entry_revisions_unembedded_idx; this low-cardinality key covers enabled and excluded.
create index entry_revisions_live_embed_idx on entry_revisions (embed) where current and not retired;
