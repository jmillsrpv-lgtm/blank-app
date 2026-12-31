-- Opt-in, disabled-by-default single scheduler for /api/worker.
-- Run manually ONLY after production smoke tests. Store both production secrets in Supabase Vault first:
--   1. zerolost_cron_secret (length >= 32, matching CRON_SECRET on Vercel)
--   2. zerolost_public_url  (exact HTTPS origin, e.g. https://your-domain.example, no trailing slash)
-- Use this single scheduler only (vercel.json has no crons). To disable: select cron.unschedule('zerolost-worker');
begin;
create extension if not exists pg_cron;
do $$
begin
  if not exists (select 1 from vault.decrypted_secrets
    where name = 'zerolost_cron_secret' and length(decrypted_secret) >= 32)
  then raise exception 'Configure zerolost_cron_secret (32+ chars) in Vault before scheduling';
  end if;
  if not exists (select 1 from vault.decrypted_secrets
    where name = 'zerolost_public_url' and decrypted_secret ~ '^https://[a-z0-9.-]+$')
  then raise exception 'Configure zerolost_public_url (HTTPS origin) in Vault before scheduling';
  end if;
end $$;
select cron.schedule('zerolost-worker', '*/15 * * * *', $job$
  select net.http_post(
    url := rtrim(u.decrypted_secret, '/') || '/api/worker',
    headers := jsonb_build_object('Authorization', 'Bearer ' || s.decrypted_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  )
  from vault.decrypted_secrets s
  cross join vault.decrypted_secrets u
  where s.name = 'zerolost_cron_secret'
    and u.name = 'zerolost_public_url';
$job$);
commit;
