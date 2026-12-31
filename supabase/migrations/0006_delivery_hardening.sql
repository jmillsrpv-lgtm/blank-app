begin;
-- Apply after 0005_billing.sql.
-- Hardens call alert delivery, unique phone binding, tenant number check, and fee recording with durable state so:
-- 1. Duplicate webhooks (including >24h past Resend's Idempotency-Key TTL) never re-send already-sent alerts.
-- 2. Failed alerts retry safely even when nm_save_call returns new=false on duplicate retell_call_id.
-- 3. Uncertain/crashed-in-flight deliveries retry with a frozen canonical payload within a conservative
--    dedup window (<20h, inside Resend's 24h TTL) and move to manual review instead of blind duplicate send past it.
-- 4. Call fees are non-negative and recorded once without being overwritten or zeroed by duplicate/stale replays.
-- 5. Active businesses have unique phone_number bindings and nm_save_call verifies to_number when bound.

create unique index if not exists nm_businesses_phone_unique
  on public.nm_businesses (phone_number)
  where phone_number is not null and phone_number <> '';

alter table public.nm_calls
  add column if not exists notify_status text not null default 'pending'
    check (notify_status in ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  add column if not exists notify_attempts int not null default 0
    check (notify_attempts >= 0),
  add column if not exists notify_attempted_at timestamptz,
  add column if not exists notify_sent_at timestamptz,
  add column if not exists notify_provider_id text,
  add column if not exists notify_error text,
  add column if not exists notify_payload jsonb,
  add column if not exists fee_recorded boolean not null default false;

update public.nm_calls
set notify_status = 'sent',
    notify_sent_at = coalesce(notify_sent_at, changed, started_at)
where notified and notify_status = 'pending';

update public.nm_calls
set fee_recorded = true
where fee > 0 and not fee_recorded;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nm_calls_fee_nonnegative'
      and conrelid = 'public.nm_calls'::regclass
  ) then
    alter table public.nm_calls
      add constraint nm_calls_fee_nonnegative check (fee >= 0);
  end if;
end $$;

create index if not exists nm_calls_notify_unresolved
  on public.nm_calls (business_id, notify_attempted_at)
  where notify_status in ('failed', 'uncertain', 'sending');

-- Saves one finished call idempotently and returns both `new` and durable delivery/fee state.
create or replace function public.nm_save_call(p_secret text, p_agent_id text, c jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  b public.nm_businesses;
  rec public.nm_calls;
  v_new boolean;
  v_fee numeric;
  v_has_fee boolean := false;
begin
  if not public.nm_server_ok(p_secret) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into b from public.nm_businesses where retell_agent_id = p_agent_id and active;
  if b.id is null then return null; end if;
  if b.phone_number is not null and b.phone_number <> '' and coalesce(c->>'to_number', '') <> b.phone_number then
    return null;
  end if;

  if c ? 'fee' and c->>'fee' is not null and (c->>'fee') ~ '^[0-9]+(\.[0-9]+)?$' then
    v_fee := (c->>'fee')::numeric;
    if v_fee >= 0 then
      v_has_fee := true;
    end if;
  end if;

  insert into public.nm_calls (
    business_id, retell_call_id, from_number, caller_name, need, urgent,
    summary, transcript, started_at, duration_seconds, fee, fee_recorded
  )
  values (
    b.id, c->>'retell_call_id', c->>'from_number', c->>'caller_name', c->>'need',
    coalesce((c->>'urgent')::boolean, false), c->>'summary', c->>'transcript',
    coalesce((c->>'started_at')::timestamptz, now()), (c->>'duration_seconds')::int,
    case when v_has_fee then v_fee else 0 end, v_has_fee
  )
  on conflict (retell_call_id) do nothing;
  v_new := found;

  select * into rec from public.nm_calls where retell_call_id = c->>'retell_call_id';
  return jsonb_build_object(
    'new', v_new,
    'call_id', rec.id,
    'business', b.name,
    'owner_email', b.owner_email,
    'notified', coalesce(rec.notified, false),
    'notify_status', coalesce(rec.notify_status, 'pending'),
    'notify_attempts', coalesce(rec.notify_attempts, 0),
    'notify_attempted_at', rec.notify_attempted_at,
    'notify_sent_at', rec.notify_sent_at,
    'notify_provider_id', rec.notify_provider_id,
    'notify_payload', rec.notify_payload,
    'fee', coalesce(rec.fee, 0),
    'fee_recorded', coalesce(rec.fee_recorded, false),
    'from_number', rec.from_number,
    'caller_name', rec.caller_name,
    'need', rec.need,
    'urgent', coalesce(rec.urgent, false),
    'summary', rec.summary
  );
end $$;

create or replace function public.zl_worker(p_secret text, op text, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  rec public.nm_calls;
  v_now timestamptz;
  v_lease_secs int;
  v_window_secs int;
  v_fee numeric;
  v_payload jsonb;
  v_attempted_at timestamptz;
  v_status text;
begin
  if not public.nm_server_ok(p_secret) then raise insufficient_privilege; end if;

  if op = 'fee' then
    v_fee := (p->>'fee')::numeric;
    if v_fee is null or v_fee < 0 then
      return to_jsonb(false);
    end if;
    update public.nm_calls
    set fee = v_fee,
        fee_recorded = true
    where retell_call_id = p->>'call'
      and (not fee_recorded or (fee = 0 and v_fee > 0));
    return to_jsonb(found);

  elsif op = 'notify_claim' then
    v_now := coalesce((p->>'now')::timestamptz, now());
    v_lease_secs := greatest(1, least(coalesce((p->>'lease_seconds')::int, 30), 600));
    v_window_secs := greatest(60, least(coalesce((p->>'dedup_window_seconds')::int, 72000), 86400));

    select * into rec
    from public.nm_calls
    where retell_call_id = p->>'call'
    for update;

    if not found then
      return jsonb_build_object('action', 'missing');
    end if;

    if rec.notified or rec.notify_status = 'sent' then
      return jsonb_build_object(
        'action', 'already_sent',
        'notify_status', 'sent',
        'notify_provider_id', rec.notify_provider_id
      );
    end if;

    if rec.notify_status = 'sending'
       and rec.notify_attempted_at is not null
       and (v_now - rec.notify_attempted_at) < make_interval(secs => v_lease_secs) then
      return jsonb_build_object(
        'action', 'in_flight',
        'notify_status', 'sending',
        'notify_attempted_at', rec.notify_attempted_at
      );
    end if;

    if rec.notify_status in ('sending', 'uncertain')
       and rec.notify_attempted_at is not null
       and (v_now - rec.notify_attempted_at) >= make_interval(secs => v_window_secs) then
      update public.nm_calls
      set notify_status = 'uncertain',
          notify_error = coalesce(notify_error, 'dedup_window_expired')
      where id = rec.id and not notified;
      return jsonb_build_object(
        'action', 'manual_review_required',
        'notify_status', 'uncertain',
        'notify_attempted_at', rec.notify_attempted_at,
        'reason', 'dedup_window_expired'
      );
    end if;

    -- Freeze the first canonical payload so retries within Resend's 24h TTL send byte-identical bodies.
    v_payload := coalesce(rec.notify_payload, p->'payload');
    -- Keep original attempted_at when reclaiming uncertain/stale-sending so retries cannot stretch the dedup window.
    v_attempted_at := case
      when rec.notify_status in ('sending', 'uncertain') and rec.notify_attempted_at is not null
        then rec.notify_attempted_at
      else v_now
    end;

    update public.nm_calls
    set notify_status = 'sending',
        notify_attempts = notify_attempts + 1,
        notify_attempted_at = v_attempted_at,
        notify_payload = v_payload,
        notify_error = null
    where id = rec.id
    returning * into rec;

    return jsonb_build_object(
      'action', 'send',
      'attempt', rec.notify_attempts,
      'notify_attempted_at', rec.notify_attempted_at,
      'payload', rec.notify_payload
    );

  elsif op = 'notify_finish' then
    v_now := coalesce((p->>'now')::timestamptz, now());
    v_status := p->>'status';
    if v_status = 'sent' then
      update public.nm_calls
      set notified = true,
          notify_status = 'sent',
          notify_sent_at = coalesce(notify_sent_at, v_now),
          notify_provider_id = coalesce(nullif(p->>'provider_id', ''), notify_provider_id),
          notify_error = null
      where retell_call_id = p->>'call';
      return to_jsonb(found);
    elsif v_status in ('failed', 'uncertain') then
      update public.nm_calls
      set notify_status = v_status,
          notify_error = left(coalesce(p->>'error', ''), 240)
      where retell_call_id = p->>'call' and not notified;
      return to_jsonb(found);
    else
      raise exception 'invalid notify_finish status';
    end if;

  elsif op = 'notify_unresolved' then
    return coalesce((select jsonb_agg(to_jsonb(x)) from (
      select id, business_id, retell_call_id, caller_name, from_number,
             notify_status, notify_attempts, notify_attempted_at, notify_error
      from public.nm_calls
      where notify_status in ('failed', 'uncertain')
      order by notify_attempted_at asc nulls first
      limit 100
    ) x), '[]'::jsonb);

  elsif op = 'notify_ack' then
    v_now := coalesce((p->>'now')::timestamptz, now());
    update public.nm_calls
    set notified = true,
        notify_status = 'sent',
        notify_sent_at = coalesce(notify_sent_at, v_now),
        notify_provider_id = coalesce(notify_provider_id, 'operator_acknowledged'),
        notify_error = null
    where retell_call_id = p->>'call';
    return to_jsonb(found);

  elsif op = 'list' then
    return coalesce((select jsonb_agg(to_jsonb(x)) from (
      select id, name, business_type, hours, questions, retell_llm_id, owner_email, rules, stripe_account, published, digest_day
      from public.nm_businesses where active) x), '[]'::jsonb);

  elsif op = 'calls' then
    return coalesce((select jsonb_agg(to_jsonb(x)) from (
      select c.id, c.from_number, c.caller_name, c.outcome, c.cents, c.invoice, c.changed, c.consent_at,
             c.sent, c.last_sent, c.escalated, c.blocked, c.started_at, c.fee, c.notified, c.notify_status
      from public.nm_calls c
      where c.business_id = (p->>'business')::uuid
        and (outcome in ('Waiting', 'Scheduled', 'Invoiced', 'Disputed') or changed > now() - interval '35 days')
    ) x), '[]'::jsonb);

  elsif op = 'stop' then
    insert into public.zl_stops values (p->>'phone') on conflict do nothing;
    update public.nm_calls set blocked = true, consent_at = null
    where regexp_replace(from_number, '[^0-9]', '', 'g') = p->>'phone' and outcome = 'Invoiced';

  elsif op = 'published' then
    update public.nm_businesses set published = p->>'hash' where id = (p->>'business')::uuid;

  elsif op = 'digest' then
    update public.nm_businesses set digest_day = (p->>'day')::date where id = (p->>'business')::uuid;

  elsif op = 'paid' then
    update public.nm_calls set outcome = 'Paid', cents = (p->>'amount')::bigint, consent_at = null, changed = clock_timestamp()
    where id = (p->>'id')::uuid and outcome = 'Invoiced' and changed = (p->>'version')::timestamptz;

  elsif op = 'escalate' then
    update public.nm_calls set escalated = true
    where id = (p->>'id')::uuid and outcome = 'Invoiced' and changed = (p->>'version')::timestamptz;

  elsif op = 'claim' then
    update public.nm_calls c set sent = sent + 1, last_sent = now()
    from public.nm_businesses b
    where b.id = c.business_id and b.active and b.rules = p->'rules'
      and c.id = (p->>'id')::uuid and c.outcome = 'Invoiced' and c.changed = (p->>'version')::timestamptz
      and c.consent_at is not null and not c.blocked and not c.escalated and c.sent < (b.rules->>'limit')::int
      and b.rules->>'enabled' = 'true'
      and (c.last_sent is null or c.last_sent <= now() - make_interval(days => (b.rules->>'interval')::int))
      and not exists (select 1 from public.zl_stops where phone = p->>'phone');

  else
    raise exception 'unsupported operation';
  end if;
  return to_jsonb(found);
end $$;

create or replace function public.nm_dashboard(p_key text, p_days int default 7) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b public.nm_businesses; since timestamptz;
begin
  select * into b from public.nm_businesses where access_key_sha256 = public.nm_hash(p_key) and active;
  if b.id is null then return null; end if;
  since := now() - make_interval(days => greatest(1, least(coalesce(p_days, 7), 90)));
  return jsonb_build_object(
    'business', jsonb_build_object(
      'name', b.name, 'hours', b.hours, 'type', b.business_type,
      'phone_number', b.phone_number, 'rules', b.rules, 'previous', b.previous_rules,
      'connected', b.stripe_account is not null
    ),
    'calls', coalesce((select jsonb_agg(to_jsonb(x) order by started_at desc) from (
      select id, caller_name, need, urgent, from_number, summary, transcript, started_at,
             duration_seconds, handled, outcome, cents, appointment, invoice,
             consent_at is not null as consent, sent, changed,
             notified, notify_status, notify_error
      from public.nm_calls
      where business_id = b.id
        and (changed >= since or started_at >= since or outcome in ('Waiting', 'Scheduled', 'Invoiced', 'Disputed'))
    ) x), '[]'::jsonb)
  );
end $$;

revoke all on function public.nm_save_call(text, text, jsonb) from public;
grant execute on function public.nm_save_call(text, text, jsonb) to anon;
revoke all on function public.nm_dashboard(text, int) from public;
grant execute on function public.nm_dashboard(text, int) to anon;
revoke all on function public.zl_worker(text, text, jsonb) from public;
grant execute on function public.zl_worker(text, text, jsonb) to anon;
commit;
