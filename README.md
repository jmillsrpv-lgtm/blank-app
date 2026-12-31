# Never Miss

This work targets claude/never-miss-product. The main branch contains an unrelated application. The five ZeroLost milestones remain in the branch. Use brand.json for the customer-facing name.

## Verify

On Node 22 or 24, run `npm ci`, `npm test` and `npm run build`. Tests include disposable PostgreSQL via PGlite and use simulated service responses. Use Vercel for server functions and clean URLs. Keep preview storage and credentials separate from production. Before handling real data, isolate the production store and restrict preview secrets to trusted branches.

## Guided pilot

- / shows fictional industry examples across small-business trades and services. /app and /inbox?demo show sample owner workflows, and /hvac (see HVAC-DEMO.md) is one isolated HVAC rehearsal example.
- /api/signup writes requests to private Vercel Blob with BLOB_READ_WRITE_TOKEN. Check /operator for requests. Set a random NM_ADMIN_PASSWORD of 20 or more characters, scoped per environment. A successful request means saved. Optional email needs RESEND_API_KEY, NM_EMAIL_FROM and PILOT_EMAIL.
- Set NM_PUBLIC_URL to the HTTPS origin without a trailing slash. Configure a dedicated Retell agent and number, RETELL_API_KEY and, when different, RETELL_WEBHOOK_SECRET. Confirm consent and the greeting with the owner before connecting calls. Set the agent webhook to /api/pilot-hook for call_analyzed. Use /operator to verify the existing agent and number. It does not buy numbers. Confirm the owner address independently.
- Save the private /inbox#k=… link once and deliver it securely only to the verified owner. To revoke access remove the corresponding private owners record. A missing link requires operator intervention. Private inboxes are separate from the advanced PostgreSQL dashboard.
- Real per-business appointment booking and two-way synchronization for Google Calendar and Calendly live in `/api/calendar`, `/api/retell-schedule`, and `/api/calendar-webhook` (see SCHEDULING.md). They are disabled by default per business (`provider: "none"`), reject all preview traffic (`403 preview_only`), encrypt credentials at rest with `NM_CALENDAR_KEY`, and require controlled live verification before onboarding real callers.
- Place an approved test call. Verify a single callback for the correct business, email delivery with a verified sender, handled and reopened state, and rejection by an unrelated inbox. Validate privacy, retention and consent before inviting real callers. Keep keys and customer data out of code and logs.

## Advanced owner features

The historical SQL lives under supabase/migrations. Apply the six ordered transactional migrations (`0001_nm_product.sql` through `0006_delivery_hardening.sql`) in lexical order to a separate PostgreSQL environment with pgcrypto, the extensions schema and the referenced roles. Review grants and use a restricted role. Set NM_DATABASE_URL to a PostgreSQL URI without query parameters. Provide NM_CA_PEM if needed for TLS. Configure NM_SERVER_SECRET and the matching hash in nm_secrets. No hosted Supabase API is required.

Keep NM_ADVANCED_SETUP, NM_ALLOW_NUMBER_PURCHASE, SMS_ENABLED and BILLING_ENABLED off until individually reviewed. `supabase/ops/schedule.sql` is the single opt-in, disabled-by-default scheduler (`vercel.json` defines no crons). Test worker authorization, away greeting restoration, reminders, opt-outs, invoice reconciliation, disputes and subscription cancellation with test accounts before enabling external actions. No automatic migration of pilot inboxes into advanced dashboards occurs.

Deploy only to an eligible hosting plan for business use. Verify the production origin and confirm the current deployment before promotion. Roll back by restoring the prior deployment, stopping any workers and restoring active away greetings. Keep all existing records.
