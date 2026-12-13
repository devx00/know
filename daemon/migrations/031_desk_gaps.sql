-- The name a person's certificate carried when a report arrived, kept with the report: the
-- reporter row holds only their latest name, which a later certificate overwrites, so a report
-- shown beside it could name a person it never named.
alter table desk_reports add column person_name text;

-- What is known today: each report takes the name its reporter row holds now. It is the same
-- value the list showed before this column existed, and the only one there is for a report that
-- has already arrived.
update desk_reports r set person_name = o.person_name
from desk_reporters o where o.instance = r.instance and o.person_key = r.person_key and r.person_key is not null;

-- A block on a person this instance knows only by their key: a report at the desk proves who its
-- sender's person is with a certificate, and that person may be nobody's principal here, so there
-- is no `persons` row to point at.
alter table blocks add column person_key text;
alter table blocks drop constraint blocks_check;
alter table blocks add constraint blocks_check check (num_nonnulls(principal_id, person, instance, person_key) = 1);
