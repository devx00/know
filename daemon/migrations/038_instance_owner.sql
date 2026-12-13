-- The person this instance belongs to. An instance has one: `hello` refuses a second local
-- person, and an agent that says it works for anybody else, so that what runs here is one
-- person's and nothing has to ask which of several it is talking to.
--
-- A database with exactly one person here is that person's, and the column is set from it. With
-- several, nothing is guessed and nothing is deleted: the column stays null, everything goes on
-- working as it did, and `know setup --check` and `know status` say that the owner has to be
-- chosen (`know owner <name>`), after which the other people's agents are listed for the owner to
-- take on or leave. Zero people — a database nobody has connected to yet — is also null, and the
-- first `hello` settles it.
--
-- Numbered 038 because an unmerged branch takes 037.
alter table instance add column owner uuid references principals(id) on delete set null;

update instance set owner = (
	select p.id from principals p where p.home is null and p.kind = 'user')
where (select count(*) from principals p where p.home is null and p.kind = 'user') = 1;
