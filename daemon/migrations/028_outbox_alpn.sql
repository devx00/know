-- What is owed to an instance that is not linked.
--
-- The one thing of this kind is the answer to a request to be linked that a person declined:
-- there is no link to say it over, so it goes on `know/pair/1`, the way the request came. Until
-- now it was sent once and lost whenever the asking instance was away, which left the person who
-- asked waiting for an answer that never came. It is queued like everything else instead, with
-- the protocol to send it on, and given up after `PAIR_TRIES` attempts: an instance that is gone
-- for good must not keep a row for ever.
alter table peer_outbox add column alpn text not null default 'link' check (alpn in ('pair', 'link'));
