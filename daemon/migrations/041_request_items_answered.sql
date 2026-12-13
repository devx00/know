-- Items left waiting by an access request that was long since answered. The notice announcing a
-- request is the one thing in an inbox whose answer is given elsewhere — `know_access`, the web
-- UI, another person of this instance — and nothing closed the item when it was, so it kept
-- waiting for an answer that already exists. knowd now closes it with the answer
-- (`requestAnswered` in `daemon/src/inbox.ts`); these are the ones from before that.
--
-- Only items whose latest message is such a notice: one that gathered something else after it
-- waits for that, and this says nothing about it. Nothing is removed, and the notice itself stays
-- in the conversation.
--
-- And only items that hold no open work of their person's — the same guard `requestAnswered`
-- applies (`OPEN_WORK` there), repeated here because every notice to a person gathers in the one
-- item per conversation: an item that announced this request may hold a second request nobody has
-- answered, or a task assigned to them, and what was answered settles neither. A row closed here
-- in error is the hardest kind to notice afterwards, because nobody re-reads an item that already
-- says `answered`.
update inbox_items i
set state = 'answered', updated_at = now()
from messages m
	join access_requests r on r.id = m.request
where i.state = 'new' and m.channel = i.channel and m.seq = i.last_seq and m.system
	and r.status <> 'pending' and r.requester <> i.principal_id
	and not exists (
		select 1 from messages w
		where w.channel = i.channel and w.seq between i.first_seq and i.last_seq and w.system
			and (
				exists (select 1 from tasks t where t.id = w.task and t.assignee = i.principal_id and t.status in ('open', 'claimed'))
				or exists (select 1 from access_requests o where o.id = w.request and o.status = 'pending' and o.requester <> i.principal_id)
			)
	);
