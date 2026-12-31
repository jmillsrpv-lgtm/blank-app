begin;
-- Never Miss: businesses, their calls, and the functions the website uses.
-- Tables are closed to the public API; all access goes through the functions below.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.nm_secrets (name text primary key, sha256 text not null);

create table if not exists public.nm_businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  business_type text,
  owner_email text not null,
  owner_phone text,
  hours text,
  questions text,
  ticket integer not null default 150 check (ticket >= 0),
  retell_llm_id text,
  retell_agent_id text unique,
  phone_number text,
  access_key_sha256 text not null unique,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.nm_calls (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.nm_businesses(id) on delete cascade,
  retell_call_id text not null unique,
  from_number text,
  caller_name text,
  need text,
  urgent boolean not null default false,
  summary text,
  transcript text,
  started_at timestamptz not null default now(),
  duration_seconds integer,
  handled boolean not null default false
);
create index if not exists nm_calls_business_time on public.nm_calls (business_id, started_at desc);

alter table public.nm_secrets enable row level security;
alter table public.nm_businesses enable row level security;
alter table public.nm_calls enable row level security;
revoke all on public.nm_secrets, public.nm_businesses, public.nm_calls from anon, authenticated;

create or replace function public.nm_hash(t text) returns text language sql immutable set search_path = '' as
$$ select encode(extensions.digest(coalesce(t,''), 'sha256'), 'hex') $$;

create or replace function public.nm_server_ok(p_secret text) returns boolean language sql stable security definer set search_path = '' as
$$ select exists(select 1 from public.nm_secrets where name = 'server' and sha256 = public.nm_hash(p_secret)) $$;

create or replace function public.nm_add_business(p_secret text, p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not public.nm_server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  insert into public.nm_businesses (name, business_type, owner_email, owner_phone, hours, questions, ticket, retell_llm_id, retell_agent_id, phone_number, access_key_sha256)
  values (p->>'name', p->>'business_type', lower(p->>'owner_email'), p->>'owner_phone', p->>'hours', p->>'questions',
          coalesce((p->>'ticket')::int, 150), p->>'retell_llm_id', p->>'retell_agent_id', p->>'phone_number', p->>'access_key_sha256')
  returning id into v_id;
  return v_id;
end $$;

-- Saves one finished call. Returns who to notify, or null if the agent is unknown.
create or replace function public.nm_save_call(p_secret text, p_agent_id text, c jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b public.nm_businesses; v_new boolean;
begin
  if not public.nm_server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into b from public.nm_businesses where retell_agent_id = p_agent_id and active;
  if b.id is null then return null; end if;
  insert into public.nm_calls (business_id, retell_call_id, from_number, caller_name, need, urgent, summary, transcript, started_at, duration_seconds)
  values (b.id, c->>'retell_call_id', c->>'from_number', c->>'caller_name', c->>'need', coalesce((c->>'urgent')::boolean, false),
          c->>'summary', c->>'transcript', coalesce((c->>'started_at')::timestamptz, now()), (c->>'duration_seconds')::int)
  on conflict (retell_call_id) do nothing;
  v_new := found;
  return jsonb_build_object('new', v_new, 'business', b.name, 'owner_email', b.owner_email);
end $$;

create or replace function public.nm_dashboard(p_key text, p_days int default 7) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b public.nm_businesses; since timestamptz;
begin
  select * into b from public.nm_businesses where access_key_sha256 = public.nm_hash(p_key) and active;
  if b.id is null then return null; end if;
  since := now() - make_interval(days => greatest(1, least(coalesce(p_days, 7), 90)));
  return jsonb_build_object(
    'business', jsonb_build_object('name', b.name, 'type', b.business_type, 'hours', b.hours, 'phone_number', b.phone_number, 'ticket', b.ticket),
    'totals', (select jsonb_build_object('calls', count(*), 'urgent', count(*) filter (where urgent), 'waiting', count(*) filter (where not handled))
               from public.nm_calls where business_id = b.id and started_at >= since),
    'calls', coalesce((select jsonb_agg(to_jsonb(x)) from (
        select id, from_number, caller_name, need, urgent, summary, transcript, started_at, duration_seconds, handled
        from public.nm_calls where business_id = b.id and started_at >= since
        order by started_at desc limit 200) x), '[]'::jsonb));
end $$;

create or replace function public.nm_set_handled(p_key text, p_call uuid, p_handled boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.nm_calls c set handled = p_handled
  from public.nm_businesses b
  where c.id = p_call and c.business_id = b.id and b.active and b.access_key_sha256 = public.nm_hash(p_key);
  return found;
end $$;

revoke all on function public.nm_hash(text), public.nm_server_ok(text) from public, anon, authenticated;
revoke all on function public.nm_add_business(text, jsonb), public.nm_save_call(text, text, jsonb), public.nm_dashboard(text, int), public.nm_set_handled(text, uuid, boolean) from public;
grant execute on function public.nm_add_business(text, jsonb), public.nm_save_call(text, text, jsonb), public.nm_dashboard(text, int), public.nm_set_handled(text, uuid, boolean) to anon;
commit;
