-- The confirmation code goes one way: the instance that is asked makes random digits, its person
-- gives them to the person who asked by another channel, and that person's instance sends them
-- back. The digits live here with the request and are never sent to the asking instance.
alter table contact_requests
	add column confirmation text,
	add column confirmed_at timestamptz,
	add column wrong_tries int not null default 0;

-- On the asking side: that instance still wants the digits from this one before anything is in
-- effect there, whatever its owner has accepted.
alter table peers add column wants_code boolean not null default false;
