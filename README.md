# ZeroLost OS

Guided pilot for local businesses. See [ANTIGRAVITY.md](ANTIGRAVITY.md) for deployment, integration gates and milestones. This branch is independent of blank-app/main. Push only to claude/never-miss-product.

## Local checks

Node 22 or 24. Run `npm ci`, `npm test` and `npm run build`. The PostgreSQL checks use disposable PGlite, never a production database. Serve dist via a local static server for /index.html and /app.html. Use Vercel for clean routes and server functions.

- / — industry examples and guided pilot requests
- /app — sample owner experience. /app#k=… is private and reads live records.
- /setup — operator form, creates external resources when configured
- /policy — draft pilot terms for review

## Release checklist

1. Apply migrations to a separate staging database in handoff order. The old marketing signup function is an existing dependency. Check row-level permissions and provider quotas.
2. Submit a test signup. Verify the saved lead and email alert. Complete privacy review and consent setup.
3. Provision a test business. Confirm an inbound call reaches that owner alone. Confirm the callback, alert, transcript and usage cost match Retell.
4. Approve and restore a weekend closure in Riley. Verify the greeting by calling the actual number before and after the scheduled window. Check cron logs.
5. With test Stripe accounts, verify invoice email, matched payments, reminder suppression, STOP, disputes and billing portal access before enabling any real messaging or checkout.
6. Review logs after release. Disable SMS_ENABLED and BILLING_ENABLED and redeploy to suspend outbound billing functions. Pause the scheduler and restore any active away greeting in Retell if rolling back. The schema extensions retain old records.

Do not put secrets, private owner links or customer samples in commits.
