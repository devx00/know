-- Ranking and confidence filters need the search document and its score together.
-- Project both from the same revision rather than scanning and joining revisions twice.
-- Keep the score-only projection for callers looking up feedback by revision.
create view scored_revisions as
select scored.*, (1 + ln(1 + upvotes::float8)) * (0.5 + confidence) as weight
from (
	-- Only the columns needed to filter and order candidates. Attribution, origins and
	-- other presentation fields are read directly from the page of revisions afterwards.
	select r.entry_id, r.revision, r.seq, r.current, r.retired, r.type_name, r.topic, r.tags,
		r.revised_by, r.revised_at, r.notify, r.session_id, r.branch_project, r.branch_name,
		r.search, r.embedding, r.data, r.stated, coalesce(u.upvotes, 0) as upvotes,
		coalesce(a.verified, 0) as verified, coalesce(a.refuted, 0) as refuted,
		(r.stated + coalesce(a.v, 0)) / (1 + coalesce(a.v, 0) + coalesce(a.r, 0)) as confidence
	from entry_revisions r
	left join (
		select entry_id, count(*)::int as upvotes from entry_upvotes group by entry_id
	) u using (entry_id)
	left join (
		select entry_id, revision,
			count(*) filter (where verdict = 'verified')::int as verified,
			count(*) filter (where verdict = 'refuted')::int as refuted,
			sum(confidence) filter (where verdict = 'verified') as v,
			sum(confidence) filter (where verdict = 'refuted') as r
		from entry_assessments group by entry_id, revision
	) a using (entry_id, revision)
) scored;

create or replace view entry_scores as
select entry_id, revision, upvotes, verified, refuted, stated, confidence, weight
from scored_revisions;
