-- What a peer is owed, by lane: requests of one lane are delivered in order, requests of different
-- lanes do not wait for each other, and a request that opens a direct channel on the peer holds the
-- channel requests after it. Both were derived from `req` on every read, which made asking whether
-- a new request has to queue (`hasOwed`) read and decode the peer's whole queue. They are kept
-- with the row instead, written by `owe` from `laneOf` and `opensChannels` in
-- daemon/src/crossing.ts, which stay the source of truth: the `case` below mirrors them once, for
-- the rows already queued, and is not kept up to date with them.
alter table peer_outbox add column lane text;
alter table peer_outbox add column opens boolean not null default false;

update peer_outbox set
	lane = case
		when alpn = 'pair' then 'pair'
		when req->>'op' in ('peer.message', 'peer.message.remove', 'peer.read') then 'channel:' || (req->>'channel')
		when req->>'op' = 'peer.task' then 'task:' || (req->'task'->>'id')
		when req->>'op' = 'peer.proposal' then 'proposal:' || (req->>'proposal')
		when req->>'op' = 'peer.answered' then 'answered:' || coalesce(req->>'about', req->>'to')
		when req->>'op' = 'peer.nudge' then 'nudge:' || (req->>'subscription')
		when req->>'op' = 'peer.certificate' then 'certificate'
		else 'op:' || (req->>'op')
	end,
	opens = req->>'op' = 'peer.direct'
		or (req->>'op' in ('peer.task', 'peer.proposal', 'peer.answered') and coalesce(jsonb_typeof(req->'notice'), 'null') <> 'null')
where refused_at is null;

-- What a new request of a lane queues behind, and whether any opener is owed (`hasOwed`).
create index peer_outbox_lane_idx on peer_outbox (peer, lane, seq) where refused_at is null;
create index peer_outbox_opens_idx on peer_outbox (peer, seq) where opens and refused_at is null;
