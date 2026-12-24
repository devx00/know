-- A topic rail counts live revisions by topic, not their (often large) documents. Include
-- the type so excluding notes need not visit the document either.
create index entry_revisions_live_topic_idx on entry_revisions (topic text_pattern_ops)
	include (type_name) where current and not retired;

-- Same scores as 014. A ranked search can join the two sets of totals once, rather than
-- performing two index probes for every candidate (including those with no feedback).
-- Group on the lookup keys so a single-entry read can still push its ids into both scans.
create or replace view entry_scores as
select entry_id, revision, upvotes, verified, refuted, stated, confidence,
	(1 + ln(1 + upvotes::float8)) * (0.5 + confidence) as weight
from (
	select r.entry_id, r.revision, coalesce(u.upvotes, 0) as upvotes,
		coalesce(a.verified, 0) as verified, coalesce(a.refuted, 0) as refuted, r.stated,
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
