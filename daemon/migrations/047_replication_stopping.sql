-- Replication: what a stop needs so that what it promised is carried out whatever happens around it.
--
-- How many times the copy has been marked. A settling clears `unsettled` only while this is still
-- what it read: the stops, resumes and removals that mark a copy do not wait for a settling to
-- finish, so one can mark the copy while it runs, and clearing that mark with the one it dealt
-- with would leave a stop that the daemon went down before finishing with nothing to take it up.
alter table entry_origins add column marked bigint not null default 0;

-- Where a subscription's copies take their scope from. `source` keeps the scopes the entries have
-- at the source, which is right only while the peer is one of the owner's own instances; `local`
-- is `local_scope`. Stored because nothing else says it: the tier is the peer's as it is now, not
-- as it was when the subscription was made, and an empty `local_scope` does not prove `source`,
-- since `replica.set` accepted an empty one for another party's instance in builds before this.
alter table replicas add column scope_from text not null default 'local' check (scope_from in ('source', 'local'));

-- Subscriptions made before this have only the empty `local_scope` to go by. One of another
-- party's instance that was given an empty one is read as `source` too, which errs the safe way:
-- it is stopped while its peer is not one of the owner's own, rather than left copying entries
-- here under no scope of this instance.
update replicas set scope_from = 'source' where local_scope = '{}';
