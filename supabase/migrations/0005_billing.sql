begin;
-- Apply after 0004_worker.sql. Operator maps an existing platform customer for subscriptions.
alter table public.nm_businesses add column if not exists billing_customer text unique;
alter table public.nm_calls add column if not exists issuing boolean not null default false;
create or replace function public.zl_billing(p_secret text,p_key text,op text,p jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare b public.nm_businesses; c public.nm_calls; total numeric;
begin
 if not public.nm_server_ok(p_secret) then raise insufficient_privilege; end if;
 select * into b from public.nm_businesses where access_key_sha256=public.nm_hash(p_key) and active;
 if not found then return null; end if;
 if op='account' then
 select coalesce(sum(fee),0) into total from public.nm_calls where business_id=b.id and started_at>=date_trunc('month',now(),coalesce(b.rules->>'zone','America/Chicago'));
 return jsonb_build_object('customer',b.billing_customer,'account',b.stripe_account,'fee',total);
 elsif op='reserve' then
 update public.nm_calls set issuing=true,changed=clock_timestamp() where business_id=b.id and id=(p->>'id')::uuid and changed=(p->>'version')::timestamptz
 and outcome='Completed' and cents>0 and invoice is null and not issuing returning * into c;
 if not found then return null; end if;
 return jsonb_build_object('amount',c.cents,'version',c.changed);
 elsif op='link' then
 update public.nm_calls set issuing=false,outcome='Invoiced',invoice=p->>'invoice',changed=clock_timestamp()
 where business_id=b.id and id=(p->>'id')::uuid and issuing and changed=(p->>'version')::timestamptz;
 return to_jsonb(found);
 end if;
 raise exception 'unknown action';
end $$;
revoke all on function public.zl_billing(text,text,text,jsonb) from public;
grant execute on function public.zl_billing(text,text,text,jsonb) to anon;
commit;
