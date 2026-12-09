-- A person without a person key has nothing that ties their instances together: a block on them
-- is a block on the principal this instance knows them by, with the agents that work for them.
alter table blocks add column with_agents boolean not null default false;
