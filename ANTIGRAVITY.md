# Never Miss: handoff (stopped Dec 30, 2026)

## Done on this branch
- Database: `supabase/migrations/nm_product.sql`, applied to the live project.
- Call pipeline: `lib/`, `api/retell-webhook.js`, `api/dashboard.js`, `api/provision.js`.
- Tests: `node --test tests/*.test.js` (mocked database and Retell only).

## Not done, in order
1. Set `NM_SERVER_SECRET` and `NM_ADMIN_PASSWORD` on the Vercel project,
   and insert the secret's sha256 into `public.nm_secrets` (name = 'server').
2. Set `RETELL_API_KEY`. Set up one test business, call it, confirm the call is saved.
3. Test the database functions against the real database; run the security advisors.
4. Redesign `src/`: clean, immersive liquid glass. No all-caps labels, no pill badges
   or pill buttons, nothing that looks generated.
5. Owner screen: read `/api/dashboard` using the `#k=` link; keep a labeled sample mode.
6. Admin page for `/api/provision`.
7. Reuse the finished scheduling, contract sending and phone answering code from the
   owner's Deal Compass app instead of rebuilding it.
8. Payments: $199 a month founders, $249 regular. Remove the expired Dec 25 date.
9. Privacy and terms pages, including call recording.

Do not mark a feature "Ready" on the site until a real call has proven it.
