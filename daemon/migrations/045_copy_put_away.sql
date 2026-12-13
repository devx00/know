-- Replication, the fifth build: what a copy is while the subscriptions holding it stop, resume
-- and are removed around it, recorded against the copy rather than against whichever of them
-- acted last.
--
-- A copy is one entry and is either put away or not, so what putting it away did is one record
-- and belongs with the copy. 043 kept that record per holding, which cannot say what two
-- subscriptions stopping one after the other did between them: the second wrote its own record
-- beside the first's, a resume of either undid half of what was in force, and removing a holding
-- took the record of a put-away that is still in force away with it.
--
-- The scope the copy had before it was hidden, and the one it was hidden under. The scope goes
-- back only while the copy still carries exactly what the put-away wrote: anything else is the
-- owner having acted since, and what a person did to an entry is not a subscription's to undo.
alter table entry_origins add column stopped_scope text[];
alter table entry_origins add column stopped_under text[];
-- The revision the put-away's own retirement wrote, so that a retirement it did not write — one
-- made at the source, or by a withdrawal — is not undone when the copy is brought back.
alter table entry_origins add column stopped_revision int;
-- The set of subscriptions holding this copy has changed and what that means for the copy has not
-- been carried out yet. Written in the same transaction as the change, so that a daemon that goes
-- down between the two finishes it when it starts again rather than when a peer next attaches.
alter table entry_origins add column unsettled boolean not null default false;
create index entry_origins_unsettled on entry_origins (entry_id) where unsettled;

-- What 043 recorded per holding, moved to the copy it was always about. Where more than one
-- stopped subscription held the copy, the record in force is the one whose effect the copy
-- carries, which is the strongest put-away's: `hide` over `retire` over `keep`.
update entry_origins o set
	stopped_scope = chosen.stopped_scope,
	stopped_under = case when chosen.stopped_scope is null then null else array[chosen.handle] end,
	stopped_revision = chosen.stopped_revision,
	unsettled = chosen.stopped_pending
from (
	select distinct on (h.entry_id)
		h.entry_id, h.stopped_scope, h.stopped_revision, h.stopped_pending, p.handle
	from replica_holdings h
		join replicas r on r.id = h.replica
		join principals p on p.id = r.created_by
	where h.stopped_reason is not null
	order by h.entry_id, case r.on_revoke when 'hide' then 3 when 'retire' then 2 else 1 end desc, h.stopped_revision nulls last
) chosen
where chosen.entry_id = o.entry_id;

-- A holding says that a subscription holds the copy, and nothing else.
alter table replica_holdings drop column stopped_reason;
alter table replica_holdings drop column stopped_pending;
alter table replica_holdings drop column stopped_scope;
alter table replica_holdings drop column stopped_revision;

-- Passes closed at the link are no longer counted. A close now says which of two things it is:
-- `not_accepted`, the source's own answer that this instance is not its peer, which stops the
-- subscription at once; or `not_ready`, its endpoint being up without its knowd, which is no
-- answer at all and is retried like any other failure. Counting three closes was time standing in
-- for that distinction, and it read a source's own start-up as a revocation.
alter table replicas drop column refused_link;
