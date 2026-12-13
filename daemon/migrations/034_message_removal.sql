-- A person can remove a message from a channel: the text goes here, the row stays, so that readers
-- see that something was removed and by whom rather than a gap.
alter table messages add column removed_at timestamptz;
alter table messages add column removed_by uuid references principals (id);

-- A removal never crosses between instances: the other party keeps its own copy and its text, and
-- is told that this side removed its one, so that neither can destroy what the other received and
-- neither is left believing the other still has it. `elsewhere_by` is the remote principal as this
-- instance knows it, so the handle shown carries the instance it is of.
alter table messages add column elsewhere_at timestamptz;
alter table messages add column elsewhere_by uuid references principals (id);

-- The search vector is generated from the body, so a removed message leaves the index by itself.
