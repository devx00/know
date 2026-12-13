-- knowd's own agent, the author of the instance's own notices, and the mark its messages carry.
-- The handle is reserved: no session connects as it, no principal is renamed to it and knowd
-- itself is never renamed away from it, so a message by this principal is knowd speaking and the
-- clients may show it as such.
--
-- The agent is made here rather than at the first notice, so that it exists before anything can
-- claim the handle, and it has no owner: a notice is nobody's message, and an owner would put a
-- person in the channels it writes in.
--
-- An agent that got the handle before it was reserved is moved aside rather than taken over: its
-- messages are its own, and adopting it would let everything it ever wrote be read as the
-- instance's own words. It keeps its id, its channels and its history under the handle it is
-- given here, and connects again by saying that name.
--
-- Numbered 032 because an open pull request takes 031.
update principals set name = 'knowd-moved-' || left(id::text, 8) where handle = 'know/knowd';

insert into principals (kind, project, name, owner) values ('agent', 'know', 'knowd', null);

-- Whether knowd wrote the message, recorded as it is committed: read off the author's handle, it
-- would change with that handle, and a message said once to be the instance's own stays so.
alter table messages add column system boolean not null default false;
