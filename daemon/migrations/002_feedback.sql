-- Usefulness: one upvote per agent per entry.
create table entry_upvotes (
	entry_id uuid not null references entries (id),
	agent_id text not null references agents (id),
	created_at timestamptz not null default now(),
	primary key (entry_id, agent_id)
);

-- Correctness: an agent's current verdict on an entry after checking it independently.
-- One row per agent per entry; a later assessment replaces the earlier one.
create table entry_assessments (
	entry_id uuid not null references entries (id),
	agent_id text not null references agents (id),
	verdict text not null check (verdict in ('verified', 'refuted')),
	confidence float8 not null check (confidence > 0 and confidence <= 1),
	evidence text not null,
	at timestamptz not null default now(),
	primary key (entry_id, agent_id)
);

-- The only definition of an entry's score; every read path joins it on entry_id.
-- One row per entry, including entries without feedback (0, 0, 0, 0.5, weight 1).
--   confidence = (0.5 + V) / (1 + V + R), V / R = summed confidence of verified / refuted assessments
--   weight     = (1 + ln(1 + upvotes)) * (0.5 + confidence)
-- The aggregates are lateral so that a lookup of a few entries costs a few index probes
-- instead of aggregating both feedback tables.
create view entry_scores as
select entry_id, upvotes, verified, refuted, confidence,
	(1 + ln(1 + upvotes::float8)) * (0.5 + confidence) as weight
from (
	select e.id as entry_id, u.upvotes, a.verified, a.refuted,
		(0.5 + a.v) / (1 + a.v + a.r) as confidence
	from entries e
	cross join lateral (
		select count(*)::int as upvotes from entry_upvotes where entry_id = e.id
	) u
	cross join lateral (
		select count(*) filter (where verdict = 'verified')::int as verified,
			count(*) filter (where verdict = 'refuted')::int as refuted,
			coalesce(sum(confidence) filter (where verdict = 'verified'), 0) as v,
			coalesce(sum(confidence) filter (where verdict = 'refuted'), 0) as r
		from entry_assessments where entry_id = e.id
	) a
) scored;
