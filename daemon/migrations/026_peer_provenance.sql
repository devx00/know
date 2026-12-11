-- How a link came about, and what the other instance speaks.
--
-- `pairing.requests: auto` may now be set with nothing granted, so an instance can become a peer
-- without a person ever seeing it. Which of the ways it was is then worth keeping: a person
-- reading `know peers` has to be able to tell a peer somebody accepted from one that walked in.
--
-- `speaks` is what the peer last reported of its peer protocol and its capabilities
-- (`peer.identity`, `peer.pair`): null for one that has not said, which is every instance built
-- before this and is taken to have what that build had.
alter table peers add column accepted_by text check (accepted_by in ('person', 'invite', 'code', 'auto', 'auto_accept'));
alter table peers add column speaks jsonb;
-- Set while the two instances are outside each other's range: which side is below the other's
-- minimum ('them': this instance refuses it; 'us': it refuses this instance), when that was last
-- seen, and the version pair its people were told about, so that one notification is raised and
-- not one per request. A successful exchange clears all three.
alter table peers add column outdated_side text check (outdated_side in ('us', 'them'));
alter table peers add column outdated_at timestamptz;
alter table peers add column outdated_told text;

-- Existing links: the peer log says how each came about where it still reaches back that far.
-- A pairing without a log entry stays null, which clients read as "not recorded".
update peers p set accepted_by = 'invite'
where p.accepted_by is null
	and exists (select 1 from peer_log l where l.peer = p.id and l.op = 'peer.pair' and l.allowed and l.detail like 'redeemed invite%');
update peers p set accepted_by = 'auto'
where p.accepted_by is null
	and exists (select 1 from peer_log l where l.peer = p.id and l.op = 'peer.pair' and l.allowed and l.detail = 'accepted without being asked (pairing.configure)');
update peers p set accepted_by = 'auto_accept'
where p.accepted_by is null
	and exists (select 1 from peer_log l where l.peer = p.id and l.op = 'peer.pair' and l.allowed and l.detail = 'accepted for an agent that takes contact unasked');
-- A request a person answered, or an invite this instance issued and that peer redeemed: a person was there.
update peers p set accepted_by = 'person'
where p.accepted_by is null and p.status = 'accepted'
	and exists (select 1 from contact_requests r where r.peer = p.id and r.status = 'accepted' and r.resolved_by is not null);
