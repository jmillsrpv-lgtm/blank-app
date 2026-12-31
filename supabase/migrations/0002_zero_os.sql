begin;
-- Run after 0001_nm_product.sql
alter table public.nm_businesses
 add column if not exists rules jsonb not null default '{}',
 add column if not exists previous_rules jsonb,
 add column if not exists stripe_account text;
alter table public.nm_calls
 add column if not exists outcome text not null default 'Waiting',
 add column if not exists cents bigint not null default 0,
 add column if not exists appointment timestamptz,
 add column if not exists invoice text,
 add column if not exists consent_at timestamptz,
 add column if not exists sent int not null default 0,
 add column if not exists last_sent timestamptz,
 add column if not exists changed timestamptz not null default now(),
 add column if not exists notified boolean not null default false;
update public.nm_calls set outcome='Handled' where handled and outcome='Waiting';
create unique index if not exists one_invoice on public.nm_calls (business_id,invoice) where invoice is not null;
create unique index if not exists one_booking on public.nm_calls (business_id,appointment) where outcome='Scheduled';

create or replace function public.zl_outcome(p_key text,p_call uuid,p jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare s text:=p->>'outcome'; n bigint:=coalesce((p->>'cents')::bigint,0);
 inv text:=nullif(trim(p->>'invoice'),''); booking timestamptz:=(p->>'appointment')::timestamptz;
begin
 if s is null or s not in ('Waiting','Scheduled','Completed','Invoiced','Paid','Lost','Handled','Disputed')
 or n not between 0 and 999999999 or (s in ('Paid','Invoiced') and n=0)
 or (inv is not null and inv !~ '^in_[a-zA-Z0-9]{4,80}$')
 or (s='Scheduled' and booking is null) then return false; end if;
 update public.nm_calls c set outcome=s,handled=s<>'Waiting',cents=n,invoice=inv,
 appointment=case when s='Scheduled' then booking end,
 consent_at=case when s='Invoiced' and p->>'consent'='true' and inv is not null then coalesce(c.consent_at,now()) end,
 sent=case when c.invoice is distinct from inv then 0 else sent end,
 last_sent=case when c.invoice is distinct from inv then null else last_sent end,changed=clock_timestamp()
 from public.nm_businesses b where c.id=p_call and c.business_id=b.id and b.active
 and b.access_key_sha256=public.nm_hash(p_key) and c.changed=(p->>'changed')::timestamptz;
 return found;
exception when unique_violation then return false;
end $$;

create or replace function public.nm_dashboard(p_key text,p_days int default 7) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.nm_businesses; since timestamptz;
begin
 select * into b from public.nm_businesses where access_key_sha256=public.nm_hash(p_key) and active;
 if b.id is null then return null; end if;
 since:=now()-make_interval(days=>greatest(1,least(p_days,90)));
 return jsonb_build_object('business',jsonb_build_object('name',b.name,'hours',b.hours,'type',b.business_type,
 'phone_number',b.phone_number,'rules',b.rules,'previous',b.previous_rules,'connected',b.stripe_account is not null),
 'calls',coalesce((select jsonb_agg(to_jsonb(x) order by started_at desc) from (
 select id,caller_name,need,urgent,from_number,summary,transcript,started_at,duration_seconds,handled,
 outcome,cents,appointment,invoice,consent_at is not null as consent,sent,changed from public.nm_calls
 where business_id=b.id and (changed>=since or started_at>=since or outcome in ('Waiting','Scheduled','Invoiced','Disputed'))
 ) x),'[]'::jsonb));
end $$;
revoke all on function public.zl_outcome(text,uuid,jsonb) from public;
grant execute on function public.zl_outcome(text,uuid,jsonb) to anon;
commit;
