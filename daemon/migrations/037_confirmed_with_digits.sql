-- Confirmation digits are not a pairing code.
--
-- A pairing code (`code`) stands on its own: whoever has it links without anyone being asked. The
-- six digits of a confirmation are the second half of an answer a person already gave, so a link
-- made that way came about by a person and by digits, and is recorded as its own thing rather
-- than read on the page as "it redeemed a pairing code".
alter table peers drop constraint peers_accepted_by_check;
alter table peers add constraint peers_accepted_by_check
	check (accepted_by in ('person', 'person_digits', 'invite', 'code', 'auto', 'auto_accept'));

-- Links already made that way: the peer log says which, since the confirmation that put one into
-- effect is logged as such. One without that entry stays as it is, pairing code and all.
update peers p set accepted_by = 'person_digits'
where p.accepted_by = 'code'
	and exists (select 1 from peer_log l where l.peer = p.id and l.op = 'peer.confirm' and l.allowed and l.detail = 'confirmed and linked');
