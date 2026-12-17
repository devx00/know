-- Open tasks across instances. Until now a task reached a principal of a linked instance only by
-- being assigned to it: a task's scope admits no remote principal, and a grant's `tasks` says who
-- may assign here, not who may take from here. From here on a grant can name the task scopes a
-- linked instance takes open work from: its principals list the open tasks of those scopes, claim
-- one, and give it back.

-- The scopes whose open tasks it may list and claim: all, or these selectors. On invites as on
-- grants, since an invite carries the grant it starts.
alter table peer_grants
	add column claim_all boolean not null default false,
	add column claim_scopes text[] not null default '{}';
alter table invites
	add column claim_all boolean not null default false,
	add column claim_scopes text[] not null default '{}';

-- Whether a live grant lets the remote principal `reader` take open tasks with this scope: one of
-- the scope's selectors is among those the grant names. The grant is its instance's or its own.
create function know_peer_claims(scope text[], reader uuid) returns boolean
language sql stable as $$
	select exists (
		select 1
		from principals p join peer_grants g on g.peer = p.home
		where p.id = reader and (g.principal_id is null or g.principal_id = reader)
			and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())
			and (g.claim_all or g.claim_scopes && scope)
	)
$$;

-- Whether the open tasks of a scope are on the board for `reader`. A principal of a `peer`
-- instance is admitted by grant alone: for it no scope is open and `*` admits nobody. One of a
-- `mine` instance is admitted as a local principal of the same project and name would be
-- (`know_reader_keys`, 019), and so is a local one.
create function know_board_admits(scope text[], author uuid, reader uuid) returns boolean
language sql stable as $$
	select case know_standing(reader)
		when 'peer' then know_peer_claims(scope, reader)
		when 'none' then false
		else know_admits(scope, author, reader)
	end
$$;

-- Which local principals have asked the board of which linked instance. That instance says when
-- a task there becomes ready, and what it says is passed on only to those whose asking it
-- answered before: a linked instance cannot write into a session that never asked it for anything.
create table board_askers (
	peer text not null references peers (id),
	principal_id uuid not null references principals (id),
	asked_at timestamptz not null default now(),
	primary key (peer, principal_id)
);
