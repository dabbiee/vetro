-- Dividi: gruppi di spese condivisi, voti anonimi, intolleranze.
create table if not exists public.dividi_groups (
  id text primary key check (char_length(id) >= 16),
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  uids uuid[] not null,
  data jsonb not null default '{}'::jsonb,
  version int not null default 1,
  updated timestamptz not null default now()
);
create index if not exists dividi_groups_uids on public.dividi_groups using gin (uids);

-- voti anonimi: solo gruppo, impronta, piatto, stelle. Nessun utente, nessun orario.
create table if not exists public.dividi_votes (
  group_id text not null references public.dividi_groups(id) on delete cascade,
  id text not null check (char_length(id) = 64),
  dish text not null check (char_length(dish) <= 40),
  stars int not null check (stars between 1 and 5),
  primary key (group_id, id)
);

-- il segreto di chi vota e i suoi voti: solo suoi
create table if not exists public.dividi_private (
  group_id text not null references public.dividi_groups(id) on delete cascade,
  uid uuid not null default auth.uid() references auth.users(id) on delete cascade,
  salt text not null,
  mine jsonb not null default '{}'::jsonb,
  primary key (group_id, uid)
);

alter table public.dividi_groups enable row level security;
alter table public.dividi_votes enable row level security;
alter table public.dividi_private enable row level security;

create or replace function public.dividi_is_member(gid text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from dividi_groups where id = gid and auth.uid() = any(uids));
$$;

drop policy if exists g_select on public.dividi_groups;
drop policy if exists g_insert on public.dividi_groups;
drop policy if exists g_update on public.dividi_groups;
drop policy if exists g_delete on public.dividi_groups;
create policy g_select on public.dividi_groups for select to authenticated using (auth.uid() = any(uids));
create policy g_insert on public.dividi_groups for insert to authenticated
  with check (owner = auth.uid() and uids = array[auth.uid()]);
create policy g_update on public.dividi_groups for update to authenticated
  using (auth.uid() = any(uids)) with check (auth.uid() = any(uids));
create policy g_delete on public.dividi_groups for delete to authenticated using (owner = auth.uid());

-- i partecipanti cambiano solo il contenuto: proprietario e partecipanti si toccano solo dalle funzioni
revoke update on public.dividi_groups from authenticated, anon;
grant update (data, version, updated) on public.dividi_groups to authenticated;
revoke all on public.dividi_groups, public.dividi_votes, public.dividi_private from anon;

drop policy if exists v_all on public.dividi_votes;
create policy v_all on public.dividi_votes for all to authenticated
  using (public.dividi_is_member(group_id)) with check (public.dividi_is_member(group_id));

drop policy if exists p_all on public.dividi_private;
create policy p_all on public.dividi_private for all to authenticated
  using (uid = auth.uid() and public.dividi_is_member(group_id))
  with check (uid = auth.uid() and public.dividi_is_member(group_id));

-- entrare con il link d'invito: l'id del gruppo è il segreto
create or replace function public.dividi_join(gid text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return false; end if;
  update dividi_groups set uids = array_append(uids, auth.uid()), version = version + 1, updated = now()
    where id = gid and not (auth.uid() = any(uids)) and cardinality(uids) < 50;
  return exists (select 1 from dividi_groups where id = gid and auth.uid() = any(uids));
end $$;

-- uscire (non il proprietario): tolgo l'utente e lo scollego dalla sua persona
create or replace function public.dividi_leave(gid text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update dividi_groups set
    uids = array_remove(uids, auth.uid()),
    data = jsonb_set(data, '{members}', coalesce((
      select jsonb_agg(case when m->>'uid' = auth.uid()::text then m - 'uid' else m end)
      from jsonb_array_elements(coalesce(data->'members', '[]'::jsonb)) m), '[]'::jsonb)),
    version = version + 1, updated = now()
  where id = gid and owner <> auth.uid() and auth.uid() = any(uids);
  delete from dividi_private where group_id = gid and uid = auth.uid();
  return found;
end $$;

revoke execute on function public.dividi_join(text), public.dividi_leave(text), public.dividi_is_member(text) from public, anon;
grant execute on function public.dividi_join(text), public.dividi_leave(text), public.dividi_is_member(text) to authenticated;

-- aggiornamenti in tempo reale
do $$ begin
  begin alter publication supabase_realtime add table public.dividi_groups; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.dividi_votes; exception when duplicate_object then null; end;
end $$;
