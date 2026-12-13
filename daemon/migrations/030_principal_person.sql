-- The person a principal is, on the wire. The clients show the principals of one person across
-- instances as one participant of a conversation; without this they look like different parties.
-- Presentation only: nothing reads it to decide what anyone may see.
create or replace function know_principal(p principals) returns jsonb
language sql stable as $$
	select jsonb_build_object('id', p.id, 'handle', p.handle, 'kind', p.kind, 'project', p.project,
		'name', p.name, 'owner', p.owner, 'home', p.home, 'person', p.person)
$$;
