-- What waits for a person and what is only shown to them. An item asks when it is addressed to
-- them and leaves them something to decide; everything else — this instance's own notices, what an
-- agent of theirs is dealing with, a note on a task that is not theirs — is shown and never
-- interrupts them. `asksOf` in `daemon/src/inbox.ts` decides it, for every client at once.
--
-- Null is "not decided yet": items written before this column existed keep their state and their
-- place, and the first read of one decides it from the same rule rather than guessing here. That
-- is what makes an item the rule now only shows stop waiting without anything being deleted.
alter table inbox_items add column asks boolean;
