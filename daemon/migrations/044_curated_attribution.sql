-- Knowledge made from a note belongs to whoever wrote the note, not to the curator that adopted
-- it: with `entry.put { from_note }` the note's writer is recorded as the author (`created_by` of
-- a new entry, `revised_by` of the revision) and the curator is kept here, beside the note it came
-- from. Without that, every curated entry read as the curator's and the field said nothing.
alter table entry_revisions
	add column curated_by uuid references principals (id),
	add column note_id uuid references entries (id);

-- Who curated an entry is read off the entry, never searched for, so the columns carry no index.

-- Nothing already recorded is attributed: the two columns start null for every existing revision,
-- and only `entry.put { from_note }` fills them from here on. What was written before this cannot
-- be re-attributed, for two reasons.
--
-- The rows cannot say it. `note_entries` holds a note/entry pair inserted at resolution,
-- `note_resolutions` an outcome, a free-text reason, a resolver and a time; `principals.curator`
-- is a current boolean with no grant history. Nothing among them tells an adoption (a curator
-- recording someone else's note for them) from ordinary work (a writer recording their own entry
-- and resolving a note that mentions it). A guess either way rewrites authorship, which is the
-- hardest thing to notice wrong and the hardest to undo.
--
-- And the shape such a back-fill takes decides more than attribution. One entry can be the
-- resolution of two promoted notes, so an `update ... from` over those links matches several rows
-- and PostgreSQL applies one of them, chosen by the query plan: run against the same data, a
-- nested-loop plan made one note's writer the creator and a hash plan the other's. Since the
-- creator of an entry may always read it, that is read access on a private entry handed to one of
-- two people, non-deterministically.
