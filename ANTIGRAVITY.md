# ZeroLost OS handoff
Work on claude/never-miss-product in jmillsrpv-lgtm/blank-app. Do not merge into unrelated main.
M1 • Pilot marketing page and signup. Run node build.js and node --test tests/*.test.js.
Requires existing zm_capture_signup, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY. Optional PILOT_EMAIL with RESEND_API_KEY and NM_EMAIL_FROM.
No production release. Test signup and verify privacy language before traffic. Next: owner outcomes, setup, automation.

M2 • Apply supabase/migrations/zero_os.sql after nm_product.sql. tests/owner.sql is rollback-only for a disposable database with nm_server_ok('server') configured. Checked on PGlite with pgcrypto.
Operator /setup needs NM_PUBLIC_URL, RETELL_API_KEY, NM_SERVER_SECRET (server SHA256 in nm_secrets), NM_ADMIN_PASSWORD. Never email a link to the wrong business. Rotate access_key_sha256 to revoke. Existing numbers require Retell inbound binding. Verify real calls and email before inviting customers.
Owner /app#k=… or /app for sample. Appointment times use device timezone. Paid uses manual amounts, one call per job, invoice IDs unique per business. No external calendar sync.

M3 • Riley settings. Apply automation.sql. Configure BEDROCK_MODEL_ID (Haiku), BEDROCK_REGION and AWS Bedrock runtime credentials. Sends only the command and business rules. Browser speech and device playback vary. /app sample parser only demonstrates interval and threshold. Test simulated and live separately. Next milestone connects saved settings to worker. No SMS enabled by default.
