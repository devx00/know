-- A person is no longer a party to the conversations of their agents. A direct channel opened
-- from now on has the agents as participants and nobody else, so nothing posted there is
-- delivered to the person, opens an inbox item or counts as unread for them; they still read
-- every one of them, as people read every channel. Having written in one makes them OBSERVE it
-- from then on: a state beside the fixed participants, so that taking it up or giving it up
-- leaves the channel's name — which is derived from its participants — exactly as it was.
create table channel_observers (
	channel text not null references channels (name) on update cascade,
	principal_id uuid not null references principals (id),
	-- What the person decided about this conversation, which outranks whether they take part in
	-- it. No row: it reaches them where they are a participant. A row: it reaches them while this
	-- is true, whether they take part or not, and reaches them not at all while it is false.
	observing boolean not null default true,
	-- From when it reaches them. What was said before they took observing up is read along with,
	-- never owed: one who stepped away and starts again is not handed what they stepped away from.
	since timestamptz not null default now(),
	primary key (channel, principal_id)
);
create index channel_observers_principal_idx on channel_observers (principal_id);

-- Every direct conversation a person of this instance already takes part in: they go on
-- receiving it exactly as they did, from where it began, and they now have something to press.
--
-- Nothing here is rewritten: no participant is removed, no channel renamed, no identity changed.
-- The schema from before keeps `channel_participants(channel, principal_id)` and nothing else of
-- how a membership came about, so a person who was named as a recipient and a person the daemon
-- added as the owner of an agent that was named are stored identically; whether they ever posted
-- says nothing about which they were. A migration that guessed wrong would silently drop a
-- recipient, break the address its conversation is found by and split its history, while
-- preserving costs the one person who knows what they meant a single press of Stop observing.
-- The new rule therefore governs the conversations opened after the upgrade.
insert into channel_observers (channel, principal_id, observing, since)
select cp.channel, cp.principal_id, true, c.created_at
from channel_participants cp
	join principals p on p.id = cp.principal_id
	join channels c on c.name = cp.channel
where c.kind = 'direct' and p.kind = 'user' and p.home is null;
