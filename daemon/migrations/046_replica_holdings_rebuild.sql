-- Replication: the membership of a copy that was made before `replica_holdings` existed.
--
-- 043 back-filled the holdings from `entry_origins.replica`, which named whichever subscription
-- wrote the copy last and never the set of them holding it — the very thing the holdings exist to
-- say. A copy two subscriptions covered therefore came out of that upgrade held by one of them,
-- and stopping that one put away a copy the other was still keeping in step.
--
-- What a subscription holds is what its source serves it, and a source weighs that by the scopes
-- asked for and by the types: `entry_origins.source_scope` is the scope the entry had at the
-- source when it was last pulled, recorded for every copy since 035, so the test below is the
-- source's own. A copy with no recorded source scope is left to the subscription's next pass to
-- claim, which is what claims it for every copy written since 043.
--
-- Only subscriptions that have not stopped: a stopped one keeps nothing in step, and what its own
-- stop did to a copy is recorded against that copy. Nothing here undoes anything; a holding that
-- is already there is left as it is, so this can be run again without effect.
insert into replica_holdings (replica, entry_id, snapshot)
select r.id, o.entry_id, false
from replicas r
	join entry_origins o on o.instance = r.peer
	join entries en on en.id = o.entry_id
where r.state <> 'stopped'
	and (r.types is null or en.type_name = any (r.types))
	and (r.scopes is null or (o.source_scope is not null and o.source_scope && r.scopes))
	-- A copy some subscription of that source brought, and not an entry a person imported by
	-- hand: those have an origin row too, and no subscription ever held them.
	and exists (
		select 1 from replica_holdings h join replicas held on held.id = h.replica
		where h.entry_id = o.entry_id and held.peer = r.peer)
on conflict (replica, entry_id) do nothing;
