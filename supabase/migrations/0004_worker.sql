begin;
-- After 0003_automation.sql
alter table public.nm_calls add column if not exists blocked boolean not null default false;
create table if not exists public.zl_stops(phone text primary key);
alter table public.zl_stops enable row level security;
revoke all on public.zl_stops from public,anon,authenticated;
create or replace function public.zl_worker(p_secret text,op text,p jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if not public.nm_server_ok(p_secret) then raise insufficient_privilege; end if;
 if op='fee' then
 update public.nm_calls set fee=(p->>'fee')::numeric where retell_call_id=p->>'call';
 elsif op='list' then
 return coalesce((select jsonb_agg(to_jsonb(x)) from (
 select id,name,business_type,hours,questions,retell_llm_id,owner_email,rules,stripe_account,published,digest_day
 from public.nm_businesses where active) x),'[]'::jsonb);
 elsif op='calls' then
 return coalesce((select jsonb_agg(to_jsonb(x)) from (
 select c.id,c.from_number,c.caller_name,c.outcome,c.cents,c.invoice,c.changed,c.consent_at,c.sent,c.last_sent,c.escalated,c.blocked,c.started_at,c.fee
 from public.nm_calls c where c.business_id=(p->>'business')::uuid and (outcome in ('Waiting','Scheduled','Invoiced','Disputed') or changed>now()-interval '35 days')
 ) x),'[]'::jsonb);
 elsif op='stop' then
 insert into public.zl_stops values(p->>'phone') on conflict do nothing;
 update public.nm_calls set blocked=true,consent_at=null where regexp_replace(from_number,'[^0-9]','','g')=p->>'phone' and outcome='Invoiced';
 elsif op='published' then
 update public.nm_businesses set published=p->>'hash' where id=(p->>'business')::uuid;
 elsif op='digest' then
 update public.nm_businesses set digest_day=(p->>'day')::date where id=(p->>'business')::uuid;
 elsif op='paid' then
 update public.nm_calls set outcome='Paid',cents=(p->>'amount')::bigint,consent_at=null,changed=clock_timestamp()
 where id=(p->>'id')::uuid and outcome='Invoiced' and changed=(p->>'version')::timestamptz;
 elsif op='escalate' then
 update public.nm_calls set escalated=true where id=(p->>'id')::uuid and outcome='Invoiced' and changed=(p->>'version')::timestamptz;
 elsif op='claim' then
 update public.nm_calls c set sent=sent+1,last_sent=now()
 from public.nm_businesses b where b.id=c.business_id and b.active and b.rules=p->'rules'
 and c.id=(p->>'id')::uuid and c.outcome='Invoiced' and c.changed=(p->>'version')::timestamptz
 and c.consent_at is not null and not c.blocked and not c.escalated and c.sent<(b.rules->>'limit')::int
 and b.rules->>'enabled'='true' and (c.last_sent is null or c.last_sent<=now()-make_interval(days=>(b.rules->>'interval')::int))
 and not exists(select 1 from public.zl_stops where phone=p->>'phone');
 else raise exception 'unsupported operation';
 end if;
 return to_jsonb(found);
end $$;
revoke all on function public.zl_worker(text,text,jsonb) from public;
grant execute on function public.zl_worker(text,text,jsonb) to anon;
commit;
