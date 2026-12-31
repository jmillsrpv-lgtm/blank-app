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
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Google OAuth app credentials for token refresh (Google Calendar businesses).
- `CALENDLY_CLIENT_ID`, `CALENDLY_CLIENT_SECRET`: Calendly OAuth app credentials for token refresh (Calendly OAuth businesses).
- Existing required pilot env vars: `BLOB_READ_WRITE_TOKEN`, `RETELL_API_KEY` (and `RETELL_WEBHOOK_SECRET` if distinct), `NM_PUBLIC_URL`, `NM_ADMIN_PASSWORD` (20+ chars).

## Missing Codex Cloud Candidate Reconciliation Note

An earlier unpushed Codex Cloud workspace (`/workspace/blank-app-review`, including local commit `c0b6cb07f66abeb5f252eb56c1a6e385fe7761c9`, post-pilot HVAC changes, and partial scheduling work) was not pushed to GitHub and is inaccessible from this isolated VM. If that Codex Cloud snapshot is later exported or pushed to a recovery branch, diff it against this branch before merging so no earlier decisions are overwritten.
