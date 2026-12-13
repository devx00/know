-- knowd's own agent, the author of the instance's own notices. The handle is reserved: no
-- session connects as it and no principal is renamed to it, so a message by this principal is
-- knowd speaking and the clients may show it as such.
--
-- It is made here rather than at the first notice, so that it exists before anything can claim
-- the handle, and it has no owner: a notice is nobody's message, and an owner would put a person
-- in the channels it writes in. An instance that already made it lazily (and anything that got
-- the handle before it was reserved) loses that owner here.
--
-- Numbered 032 because an open pull request takes 031.
insert into principals (kind, project, name, owner)
values ('agent', 'know', 'knowd', null)
on conflict (handle) do update set owner = null;
