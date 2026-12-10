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
