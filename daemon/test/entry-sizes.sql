-- What the caps on entry text (FIELD_MAX, ENTRY_MAX in protocol/index.ts) were chosen against.
-- Read-only: run it against a copy of a knowledge base, or against a live one — it writes nothing.
--
--   docker compose exec -T db psql -U know -d know -f - < daemon/test/entry-sizes.sql
--
-- Measured on the author's instance, 2026-12-13: 3,237 revisions, largest field 2,766 characters,
-- largest data 5,098, largest title 173, largest summary 156. The caps are 20,000 and 100,000, so
-- they clear what is actually written by about sevenfold. Re-run it before changing either.
--
-- It also reports the longest message body, because a stored body can be longer than the 8,000 a
-- client may post: knowd builds notices itself, and the longest here is 8,158 characters. Nothing
-- may assume a stored body is within the posting cap.
with field as (
	select (jsonb_each_text(data)).key as name, (jsonb_each_text(data)).value as text from entry_revisions
)
select 'revisions' as what, count(*)::text as value from entry_revisions
union all select 'largest field', coalesce(max(length(text)), 0)::text from field
union all select 'largest data (json)', coalesce(max(length(data::text)), 0)::text from entry_revisions
union all select 'largest title', coalesce(max(length(title)), 0)::text from entry_revisions
union all select 'largest summary', coalesce(max(length(summary)), 0)::text from entry_revisions
union all select 'largest message body', coalesce(max(length(body)), 0)::text from messages;

-- The ten longest fields, with the field name, for seeing what the long ones actually are.
select name, length(text) as characters
from (select (jsonb_each_text(data)).key as name, (jsonb_each_text(data)).value as text from entry_revisions) t
order by length(text) desc
limit 10;
