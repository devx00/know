-- On the asking side: the instance that was asked held digits for this one and closed the
-- request — five wrong digits were entered, or it holds it no longer. `wants_code` is false from
-- then on and nothing there waits for a code; being linked takes asking again, which makes a new
-- request with new digits. Without this, a card went on offering a field that nothing reads.
alter table peers add column code_closed boolean not null default false;
