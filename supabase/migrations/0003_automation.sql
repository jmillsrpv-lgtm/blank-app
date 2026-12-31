begin;
-- Apply after 0002_zero_os.sql. Server-only actions require server secret.
alter table public.nm_businesses add column if not exists published text,
 add column if not exists digest_day date;
alter table public.nm_calls add column if not exists escalated boolean not null default false,
 add column if not exists fee numeric not null default 0;
create or replace function public.zl_rules(p_secret text,p_key text,prior jsonb,config jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 if not public.nm_server_ok(p_secret) then raise insufficient_privilege; end if;
 update public.nm_businesses set previous_rules=rules,rules=config
 where active and access_key_sha256=public.nm_hash(p_key) and rules=prior;
 return found;
end $$;
revoke all on function public.zl_rules(text,text,jsonb,jsonb) from public;
grant execute on function public.zl_rules(text,text,jsonb,jsonb) to anon;
commit;
