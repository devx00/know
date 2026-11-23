-- What a session says it is working on (its title in the client). Kept after it disconnects, so
-- the directory can say what an offline principal was last doing.
alter table sessions add column title text;
