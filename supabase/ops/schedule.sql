-- Opt in after production smoke tests. The operator must first store the
-- production CRON_SECRET as zerolost_cron_secret in Supabase Vault.
-- Use one scheduler only. To disable: select cron.unschedule('zerolost-worker');
begin;
create extension if not exists pg_cron;
do $$
begin
  if not exists (select 1 from vault.decrypted_secrets
    where name = 'zerolost_cron_secret' and length(decrypted_secret) >= 32)
  then raise exception 'Configure the worker secret in Vault before scheduling';
  end if;
end $$;
select cron.schedule('zerolost-worker', '*/15 * * * *', $job$
  select net.http_post(
    url := 'https://zero-missed.vercel.app/api/worker',
    headers := jsonb_build_object('Authorization', 'Bearer ' || decrypted_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  ) from vault.decrypted_secrets where name='zerolost_cron_secret';
$job$);
commit;
