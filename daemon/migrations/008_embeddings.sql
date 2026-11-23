create extension if not exists vector;

-- Filled in after the insert by the daemon's embedding worker (src/embed.ts); null until then, and
-- for as long as the embedding service is down. 768 is the dimension of nomic-embed-text.
alter table entries add column embedding vector(768);

create index entries_embedding_idx on entries using hnsw (embedding vector_cosine_ops);

-- The worker's backlog, so finding it does not scan the table.
create index entries_unembedded_idx on entries (seq) where embedding is null;
