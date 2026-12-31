# Per-Business Appointment Booking & Calendar Synchronization

Never Miss supports real per-business appointment booking and two-way synchronization for small businesses (any trade or service — HVAC is only one example under `/hvac`) using **Google Calendar API v3** and **Calendly API v2**.

## Architecture & Security Guarantees

1. **Tenant & Call Binding (`api/retell-schedule.js`)**
   - Rejects all Vercel preview traffic (`403 preview_only`) via `lib/preview.js` before reading credentials.
   - Verifies `X-Retell-Signature` (`v=<ms>,d=<hmac-sha256(rawBytes + ms)>`) against exact raw request bytes (`readRawBuffer`) using `RETELL_WEBHOOK_SECRET || RETELL_API_KEY` with a 5-minute replay tolerance.
   - Requires the full Retell call envelope (`args_only` OFF): derives the tenant strictly from verified `(call.agent_id, call.to_number)` and rejects outbound or line-mismatched calls. Any `business_id` / `tenant_id` in LLM `args` is ignored.
   - Retell configured retries are idempotent: confirmed bookings return the cached result without duplicate provider writes; uncertain bookings perform safe read-back before returning status.
   - Existing bookings can only be cancelled or rescheduled from another call if the caller supplies the matching per-booking `confirmation_code`.

2. **Private Per-Business Encrypted Storage (`lib/calendar-store.js`)**
   - Uses `access: "private"`, `useCache: false`, environment-segregated prefixes (`live/` vs `preview/`), and `ifMatch` ETags.
   - Encrypts provider tokens and Calendly webhook subscription signing keys at rest with AES-256-GCM derived from server-only `NM_CALENDAR_KEY` (24+ chars). Raw credentials are never returned by `/api/calendar`.

3. **Honest Fallback & Non-Exclusivity (`lib/scheduling.js`)**
   - Missing details (e.g., missing caller name, missing/invalid caller email or IANA `caller_timezone` for Calendly, missing `confirmed: true`, invalid/ambiguous DST time) return `needs_details` or `needs_confirmation` without inventing defaults or calling provider writes.
   - Provider outages, timeouts, `freeBusy` per-calendar `errors[]`, or revoked OAuth tokens (`invalid_grant` → `reauth_required`) return `uncertain` or `callback_fallback` and record `sync_status: "needs_reconciliation"`. Never claims booking success without provider confirmation or read-back verification, and explicitly returns `atomic_conflict_free: false` because `freeBusy` + `create` is not atomic against external calendar writers.

4. **Provider Contracts**
   - **Google Calendar v3 (`lib/calendar-google.js`):** OAuth refresh, `POST /calendar/v3/freeBusy` (treating per-calendar `errors[]` as unknown, never free), stable RFC 2938 base32hex event IDs (`[a-v0-9]`) paired with `GET /events/{id}` ownership read-back on `409` and `5xx`/network uncertain writes (flagging `conflict_detected` on mismatch rather than assuming collision immunity), re-check before `events.insert` / `events.patch`, `events.delete`, watch channel registration/renewal (`events.watch` + `channels.stop` via `action: "renew_channel"` and `channel_needs_renewal`), header-only empty-body push webhook verification, complete pagination enforcement (advancing `syncToken` and webhook checkpoints only after complete processing), `timeMin`-scoped `410 Gone` full reconciliation, and external overlapping-event conflict detection (`conflict_detected`).
   - **Calendly v2 (`lib/calendar-calendly.js`):** OAuth refresh, `GET /event_type_available_times`, `POST /invitees` (requiring valid name, email, and explicit IANA `caller_timezone`), `POST /scheduled_events/{uuid}/cancellation`, safe two-phase reschedule (book new invitee first, cancel old only after confirmation, flagging `needs_reconciliation` if old cancel fails), `GET /scheduled_events` polling reconciliation & uncertain read-back, exact raw-byte `Calendly-Webhook-Signature` (`t=<unix>,v1=<hex>`, 180s window) with per-subscription signing-key selection (`?subscription=<id>` or tenant route), and deduplication by stable event identity (`event + resource URI + created_at`), never by delivery signature.

5. **Time Zones & DST (`lib/tz.js`)**
   - Validates canonical IANA time zones only.
   - Explicitly detects and rejects spring-forward DST gaps (`dst_nonexistent_time`) and flags fall-back DST overlaps (`dst_ambiguous_time`) with both candidate offsets until disambiguated.

## Retell Custom Function Configuration

Configure `schedule_appointment` as a `POST` custom function to `<NM_PUBLIC_URL>/api/retell-schedule` with **call envelope enabled** (`args_only` OFF):

```json
{
  "type": "object",
  "properties": {
    "action": { "type": "string", "enum": ["check_availability", "book", "reschedule", "cancel"] },
    "date": { "type": "string", "description": "YYYY-MM-DD in business timezone" },
    "days": { "type": "integer", "minimum": 1, "maximum": 7 },
    "start_utc": { "type": "string", "description": "Exact ISO-8601 timestamp with Z or offset" },
    "time": { "type": "string", "description": "Optional HH:MM local time when start_utc is not used" },
    "offset_minutes": { "type": "integer", "description": "Disambiguates fall-back DST overlap" },
    "caller_name": { "type": "string" },
    "caller_email": { "type": "string" },
    "caller_phone": { "type": "string" },
    "caller_timezone": { "type": "string" },
    "service_note": { "type": "string" },
    "confirmed": { "type": "boolean" },
    "booking_id": { "type": "string" },
    "confirmation_code": { "type": "string" },
    "reason": { "type": "string" }
  },
  "required": ["action"]
}
```

## Required Environment Variables (Live Only — Never Preview)

- `NM_CALENDAR_KEY`: random 32+ char server-only secret for AES-256-GCM encryption of per-business provider credentials.
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Google OAuth Web Application credentials. Register exact redirect URI `<NM_PUBLIC_URL>/api/calendar-oauth?provider=google`. Least scopes requested: `calendar.calendarlist.readonly`, `calendar.events`, `calendar.freebusy` (never broad `.../auth/calendar`).
- `CALENDLY_CLIENT_ID`, `CALENDLY_CLIENT_SECRET`: Calendly OAuth App credentials (PKCE `S256` mandatory). Register exact redirect URI `<NM_PUBLIC_URL>/api/calendar-oauth?provider=calendly`. Least scopes: `users:read`, `event_types:read`, `scheduled_events:read`, `scheduled_events:write`, `webhooks:write`.
- Existing required pilot env vars: `BLOB_READ_WRITE_TOKEN`, `RETELL_API_KEY` (and `RETELL_WEBHOOK_SECRET` if distinct), `NM_PUBLIC_URL` (HTTPS origin, no trailing slash), `NM_ADMIN_PASSWORD` (20+ chars).

## Owner Onboarding & Connection State Machine

- `/inbox#k=<ownerKey>` renders the per-business onboarding panel (`Disconnected`, `Needs attention`, `Expired`, `Connected`).
- Consent flow: `POST /api/calendar-oauth` (`action: "start"`) issues a 10-minute one-time state + PKCE (`S256`) + HttpOnly `SameSite=Lax; Secure` `nm_oauth_bind` cookie; `GET /api/calendar-oauth` verifies binding, atomically consumes state, exchanges code with `code_verifier`, encrypts tokens at rest, and redirects cleanly to `/inbox?oauth=authorized&provider=...` with zero tokens in URL or logs.
- Verification gate: immediately after OAuth consent, `connection_state` is `needs_attention` and `booking_ready` is `false`. Live booking remains on callback fallback until the owner selects their calendar/event type (`action: "discover"`), sets valid IANA timezone + availability, and passes `action: "configure"` with `verify: true` (or `action: "verify"`).
- Disconnect & recovery: `action: "disconnect"` revokes provider tokens best-effort, stops active Google watch channels, wipes encrypted tokens, and keeps historical appointment records for audit.

## Signup Storage Selection, Migration & Rollback

- `NM_SIGNUP_STORAGE` explicitly controls where `POST /api/signup` persists leads:
  - `supabase`: preserves core's `public.zm_capture_signup` RPC (`public.zm_business_signups`).
  - `blob`: uses pilot's private Vercel Blob store (`requests/<reverseTime>-<id>.json`).
  - `dual`: writes to Supabase first and private Blob second (`origin_backend: "dual"`), failing closed (`503`) if either write fails so neither backend silently misses leads during cutover/soak.
- **No silent backend switching:** if `NM_SIGNUP_STORAGE` is unset while both Supabase (`SUPABASE_URL` + `SUPABASE_PUBLISHABLE_KEY`) and Blob (`BLOB_READ_WRITE_TOKEN`) are configured, `/api/signup` fails closed with `503 signup_storage_ambiguous`, and `GET /api/operator` surfaces the error.
- **Migration (`supabase` → `blob`):** (1) Set `NM_SIGNUP_STORAGE=supabase` while deploying Blob credentials; (2) switch to `NM_SIGNUP_STORAGE=dual` for soak; (3) backfill exported `zm_business_signups` rows idempotently via `lib/signup-store.js` `migrateSupabaseLeadsToBlob`; (4) verify operator counts, then switch to `NM_SIGNUP_STORAGE=blob`.
- **Rollback (`blob` → `supabase`):** (1) Switch `NM_SIGNUP_STORAGE=dual` or `supabase` immediately; (2) run `rollbackBlobLeadsToSupabase` over private Blob `requests/` rows (skips rows originated in `supabase`/`dual` and tracks private rollback markers so re-runs never duplicate).

## Durable Call Alert & Fee Delivery Hardening

- Apply `supabase/migrations/delivery_hardening.sql` after `billing.sql` before enabling `RESEND_API_KEY` + `NM_EMAIL_FROM` on `api/retell-webhook.js`.
- `nm_save_call` records valid non-negative `fee` atomically on insert and returns both `new` and durable delivery/fee fields (`notified`, `notify_status`, `fee_recorded`, `fee`, and canonical call fields) even on duplicate `retell_call_id`.
- `zl_worker('fee')` rejects negative fees and refuses to overwrite or zero an already-recorded positive fee on duplicate replays.
- `api/retell-webhook.js` and `api/pilot-hook.js` share `lib/call-notify.js` (`pending` → `sending` → `sent` | `failed` | `uncertain`):
  - Confirmed `sent` calls are never re-sent, even on replays >24h past Resend's `Idempotency-Key` TTL.
  - Definite provider rejections (`failed`, e.g. 503/429) retry safely on duplicate `new: false` webhooks, even past 24h, without losing the alert.
  - Uncertain deliveries (network timeout, `504`, crash before finalizing `sent`) freeze the first canonical payload so retries inside a conservative 20h dedup margin send byte-identical bodies with the same `Idempotency-Key` (avoiding `409 invalid_idempotent_request`), and transition to `manual_review_required` (`uncertain`) past 20h instead of blindly sending duplicates.

## Missing Codex Cloud Candidate Reconciliation Note

An earlier unpushed Codex Cloud workspace (`/workspace/blank-app-review`, including local commit `c0b6cb07f66abeb5f252eb56c1a6e385fe7761c9`, post-pilot HVAC changes, and partial scheduling work) was not pushed to GitHub and is inaccessible from this isolated VM. If that Codex Cloud snapshot is later exported or pushed to a recovery branch, diff it against this branch before merging so no earlier decisions are overwritten.
