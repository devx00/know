-- Confidence that starts from the writer's word. Until now every revision started at 0.5 whoever
-- wrote it and however sure they were, so an unassessed entry said nothing about itself.

-- How sure whoever made the revision said they were that it is correct. Without a default: the
-- daemon decides it per writer (0.9 for an agent, 1 for a person, unless the request states it).
alter table entry_revisions add column stated float8 check (stated >= 0 and stated <= 1);

-- A retirement repeats the revision before it, which is never itself a retirement, and nobody
-- restated anything when retiring: it takes that revision's writer, not the retirer.
update entry_revisions r
set stated = case p.kind when 'user' then 1 else 0.9 end
from entry_revisions w
join principals p on p.id = w.revised_by
where w.entry_id = r.entry_id
	and w.revision = case when r.retired and r.revision > 1 then r.revision - 1 else r.revision end;
alter table entry_revisions alter column stated set not null;

-- Replaces the definition of 009; still the only one, joined on (entry_id, revision) by every
-- read path. A revision nobody assessed is (0, 0, 0, stated, stated).
--   confidence = (S + V) / (1 + V + R), S = stated, V / R = summed confidence of verified / refuted assessments
--   weight     = (1 + ln(1 + upvotes)) * (0.5 + confidence)
-- The writer counts as one voice of weight 1, so each assessment moves the result by its own
-- confidence and none can take it out of [0, 1].
drop view entry_scores;
create view entry_scores as
select entry_id, revision, upvotes, verified, refuted, stated, confidence,
	(1 + ln(1 + upvotes::float8)) * (0.5 + confidence) as weight
from (
	select r.entry_id, r.revision, u.upvotes, a.verified, a.refuted, r.stated,
		(r.stated + a.v) / (1 + a.v + a.r) as confidence
	from entry_revisions r
	cross join lateral (
		select count(*)::int as upvotes from entry_upvotes where entry_id = r.entry_id
	) u
	cross join lateral (
		select count(*) filter (where verdict = 'verified')::int as verified,
			count(*) filter (where verdict = 'refuted')::int as refuted,
			coalesce(sum(confidence) filter (where verdict = 'verified'), 0) as v,
			coalesce(sum(confidence) filter (where verdict = 'refuted'), 0) as r
		from entry_assessments where entry_id = r.entry_id and revision = r.revision
	) a
) scored;
