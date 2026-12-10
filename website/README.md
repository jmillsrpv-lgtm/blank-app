# Zero Point OS — master launch site

Static site for the RPV Software / Zero Point OS public launch.
No build step: plain HTML, one stylesheet, one script. Deploys as-is.

```
index.html      opening sequence, positioning, ecosystem compass, product chapters,
                pricing preview, founder, early access, investor enquiry
pricing.html    all eight launch tiers            -> /pricing
about.html      founder, brand hierarchy, investors -> /about
404.html        off-the-map page
vercel.json     clean URLs, asset caching, security headers
assets/css/main.css
assets/js/main.js
assets/media/   frames + emblem + poster + og image
```

Run locally: `python3 -m http.server 8099` then open http://127.0.0.1:8099

## Art direction

Locked to the supplied Firefly dog-to-compass sequence. `assets/media/seq-01..08.webp`
are the eight frames of that sequence, cut from the contact sheet in the handoff brief,
in source order. The emblem, poster and OG image are all derived from frame 8.
No generated imagery stands in for product UI anywhere on the site.

## Drop-in slots — these are the only things still missing

### 1. The master video  (highest priority)
Put the real file at `assets/media/firefly-master.mp4`. Nothing else to change.

The opening already uses a `<video>` element pointed at that path. While the file is
absent the player detects the failure and falls back to the eight real frames played
in sequence. Once the mp4 is in place it plays instead, automatically, with the poster,
replay, skip and reduced-motion handling already wired.

### 2. Real app captures
Each product chapter has a `.capture` slot holding a short "publishing with launch"
notice. Replace the inner `<p>` with the real screenshot or recording:

```html
<div class="capture" style="padding:0">
  <img src="/assets/media/deal-compass-dashboard.webp" alt="Deal Compass dashboard" loading="lazy">
</div>
```

Needed, per the brief's capture plan:
- Deal Compass — dashboard, CRM, deal analysis, follow-up
- Ø.Sign — contract creation, signing, PDF, audit trail
- Compass Relay — a recorded test call plus the matching CRM activity
- Underdog — landing page / funnel builder, templates, quiz flow

### 3. Approved logo asset
The header currently uses the compass-and-hound emblem cropped from frame 8
(`assets/media/emblem.png`) with a type-set `ZERØ POINT ØS` wordmark. Swap in the
official logo when it exists; it is referenced in four places plus the two icon files.

### 4. Lead capture endpoint
Both forms are real and validated, and submit by composing a pre-filled message to
jake@rpvdeals.com. No fake success state is ever shown. To POST to a real endpoint
instead, replace the submit handler in `assets/js/main.js` (`initForms`).

## Claims discipline

Status chips are deliberate and should not be loosened without verification:
- **In production** — Deal Compass, Ø.Sign
- **Launching** — Zero Point OS, Compass Relay, Underdog Marketing Suite
- **Roadmap** — every unshipped capability, tagged inline in the feature lists

Compass Relay is *not* described as live: the brief requires the Retell integration,
webhook and call logging to be verified first.

Pricing shows the eight confirmed tiers. The earlier $74.99/month founding flagship
price, the 100-contracts/month target and the unlimited-email discussion are **not**
published, because the brief records them as unresolved. The page says usage limits
and founding terms are published when billing opens. There is no checkout anywhere.

Product CTAs all point at the early-access form. No marketing link routes into the
contract application.

## Before the domain goes live

`software.rpvdeals.com` is set as the canonical host in the three page `<head>`s,
in `robots.txt` and in `sitemap.xml`. Recheck the CNAME target against the final
Vercel project before editing DNS, and update these files if the host changes.

## Status update — real assets landed

**Now real, no longer placeholder:**
- `assets/media/firefly-master.mp4` — the supplied Firefly master video (720x1280, 8.0s, 24fps),
  re-encoded for web (1.9 MB, audio stripped for muted inline autoplay). The hero plays it.
- `assets/media/poster.jpg`, `emblem.png`, `icon-*.png`, `og.jpg`, `seq-01..08.webp` — all
  regenerated from frames of that video. The emblem is the hound-in-rose from the resolved frame.
- `assets/media/captures/*.webp` — real screenshots captured from the running `deal-compass`
  app (publicly reachable routes only).

**Capture provenance.** Captures were taken from `jmillsrpv-lgtm/deal-compass` running locally.
Only unauthenticated routes could be reached, so these are real product screens but not the
signed-in workspace:
- `cap-dealcompass.webp` — `/lp` live deal-underwriting panel
- `cap-relay.webp` — `/receptionist` founders pilot
- `cap-underdog.webp` — `/lp` funnels workshop + sales-psychology panel

**Still placeholder** (needs a signed-in session to capture): the Zero Point OS full-ecosystem
walkthrough and the O.Sign contract/signing flow.

## Lead capture backend

`api/lead.js` is a Vercel serverless function at `POST /api/lead`. It validates input, drops
honeypot submissions, and delivers via Resend. To turn it on, set on the Vercel project:
- `RESEND_API_KEY` (required)
- `LEAD_FROM_EMAIL` (a sender on a Resend-verified domain; defaults to `onboarding@resend.dev`)
- `LEAD_TO_EMAIL` (defaults to `jake@rpvdeals.com`)

Until `RESEND_API_KEY` is set the endpoint returns 503 and the browser falls back to the
pre-filled mail client. It never shows a success message unless delivery was accepted.

## Decisions applied

- **Pricing matches the live app.** The site publishes the three plans the app actually
  charges: $4.99 O.Sign Standalone, $49.99 Starter, $99.99 Pro. Feature bullets are taken
  from the app's own plan cards, not invented. Compass Relay is presented as a founders
  pilot because the app offers it that way, not as a published monthly tier.
  There is no checkout on this site; plans are chosen after sign-in.
- **Sign in** links in the header (and mobile nav) point at the Deal Compass app at
  `https://deal-compass-peach.vercel.app`, opening in a new tab. That URL is stable
  whether or not the custom domain moves.

## Outstanding

- **Domain move needs one dashboard action.** `software.rpvdeals.com` is still attached to
  the `deal-compass` project. This Vercel connector has no remove-domain tool, so it must be
  detached there first (Vercel > deal-compass > Settings > Domains > remove
  `software.rpvdeals.com`), after which it can be added to `zero-point-os-launch`. The
  GoDaddy CNAME already points at Vercel, so no DNS edit is needed for the move. Deal Compass
  stays reachable at `deal-compass-peach.vercel.app` throughout. Canonical URLs on this site
  already point at `software.rpvdeals.com`.
- **Pre-sale purchase flow is not built.** Taking payment, creating accounts and holding
  Deal Compass access until launch needs a billing decision and a change inside the app
  (an approval flag or allowlist). Not attempted here.
- **Two captures still missing** — the Zero Point OS walkthrough and the O.Sign contract
  flow are behind the app login.
- **Brand.** The app calls itself `0.OS` / `ZeroPoint OS by RPV`; this site uses the approved
  `ZERO POINT OS` / stylised `ZERO POINT OS`.
