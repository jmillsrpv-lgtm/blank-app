# ZeroLost OS handoff
Work on claude/never-miss-product in jmillsrpv-lgtm/blank-app. Do not merge into unrelated main.
M1 • Pilot marketing page and signup. Run node build.js and node --test tests/*.test.js.
Requires existing zm_capture_signup, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY. Optional PILOT_EMAIL with RESEND_API_KEY and NM_EMAIL_FROM.
No production release. Test signup and verify privacy language before traffic. Next: owner outcomes, setup, automation.

M2 • Apply supabase/migrations/zero_os.sql after nm_product.sql. tests/owner.sql is rollback-only for a disposable database with nm_server_ok('server') configured. Checked on PGlite with pgcrypto.
Operator /setup needs NM_PUBLIC_URL, RETELL_API_KEY, NM_SERVER_SECRET (server SHA256 in nm_secrets), NM_ADMIN_PASSWORD. Never email a link to the wrong business. Rotate access_key_sha256 to revoke. Existing numbers require Retell inbound binding. Verify real calls and email before inviting customers.
Owner /app#k=… or /app for sample. Appointment times use device timezone. Paid uses manual amounts, one call per job, invoice IDs unique per business. No external calendar sync.

M3 • Riley settings. Apply automation.sql. Configure BEDROCK_MODEL_ID (Haiku), BEDROCK_REGION and AWS Bedrock runtime credentials. Sends only the command and business rules. Browser speech and device playback vary. /app sample parser only demonstrates interval and threshold. Test simulated and live separately. Next milestone connects saved settings to worker. No SMS enabled by default.

M4 • Apply worker.sql next. Supabase Cron every 15 minutes (see M7). Set CRON_SECRET. Changes apply on the next successful sync, not immediately. Verify Retell uses the updated version and pricing units with a real test call. Digest at or after 8 AM business timezone, Resend required. Only configure production after testing. Do not run two schedulers.
Set STRIPE_SECRET_KEY and owner-verified stripe_account on each business (Stripe Connect). Linked USD Stripe invoices only. For SMS configure TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM (+1...), inbound POST /api/inbound at NM_PUBLIC_URL. Any reply pauses that number across the shared sender. Monitor replies in Twilio. Confirm registration, hours, consent and STOP handling first; SMS_ENABLED=true is a separate operator switch. US +1 phone on Stripe must match full callback including country code. Reminders run 10am–5pm business time. Monitor worker errors and delivery in provider consoles.

M5 • Apply billing.sql last. Set BILLING_ENABLED=true only after Stripe sandbox verification. Use platform billing_customer (cus_…) per business for subscription checkout with STRIPE_PRICE_ID. Configure portal in Stripe. On the connected account, mark job Completed with amount, reopen it and supply existing Stripe customer ID plus matching email. Stripe sends the invoice, due in 7 days. Inspect Stripe on any partial failure before manually reconciling issuing flag or invoice. No automatic overage billing, no automatic subscription access cutoff. Confirm pricing and refund procedures first.
Latest test command npm test runs disposable Postgres including all migrations. Verify with git log -1 on this branch. Releases require explicit production configuration. No external service tests or production changes made by this build.

M6 • Vercel previews are sample-only. Preview deployments share database environment variable names with production, so all API handlers deny preview access and the pilot form explicitly simulates submission. Never use a preview URL to collect leads.

M7 • Vercel Hobby rejects frequent cron even on previews. Use supabase/ops/schedule.sql only after production deployment, credential configuration and successful worker tests. Confirm the fixed domain still belongs to this project. pg_net and Vault are installed on Reservoir, pg_cron must be enabled. Do not enable this in a test database targeting production.

M8 • Verified Vercel preview 40ea287 at https://zero-missed-iskdzjtqs-rpv3.vercel.app (team access required). /, /app, /policy, /setup returned 200; /api/dashboard returned 403 preview_only. No production promotion. Supabase read-only review found the original nm_* schema and RLS on the four business/lead tables. No separate staging branch. Stripe connector lists live account only. No live secrets provisioned. npm test now includes the API flow against migrated PGlite as anon with simulated Retell, including deduplication, cost, rules and payments.

To test providers use an isolated project with test-only keys and a separate isolated database. Never remove preview guards to gain access to the shared database. The reviewed Vercel project only had database and blob env vars. Retell connector UI access does not supply the service API key. Record live integration results here before production.
