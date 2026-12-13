# Never Miss website (working name, was Zero.Missed)

Standalone site for the business missed-call product. Its own Vercel project: `zero-missed` (team RPV).
This branch holds only this site; it shares nothing with the Zero Point OS launch site.

- Change the product name in `brand.json` only.
- Emails save to Supabase `public.zm_business_signups` (project "Reservoir Property Ventures LLC") via `/api/signup`.
- Pixels: set `META_PIXEL_ID` and/or `TIKTOK_PIXEL_ID` on the Vercel project and redeploy. Unset = no tracking.
