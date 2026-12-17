# Zero Point OS — public launch site

Static site (plain HTML/CSS/JS, no build step) deployed to Vercel from git.
Vercel project: `zero-point-os-launch`, root directory `website`.

## Brand structure

The site presents three names and nothing else:

| Name | What it is |
|---|---|
| **ZERØ POINT ØS** | The platform. One account, one login. (`Zero Point OS` in titles, meta, alt text and schema for SEO/accessibility.) |
| **Ø.Sign** | Digital contracts — creation, e-signing, PDF, audit trail. Standalone; no workspace required. |
| **Ø.HQ** | The workspace hub: landing pages, funnels, mini-CRM, deal analyzer, AI receptionist — presented as *modules*, not brands. |

Parent credit ("Built by RPV Software (Reservoir Property Ventures)") appears only in
the footer and the About/founder section.

Retired and must not return: *Compass Relay* as a standalone brand or tier,
*Underdog Essential/Growth/Pro*, *Underdog Marketing Suite*, *The North Star*,
*Underdog Revolution*, *Connected Ecosystem*. **Deal Compass** is referenced only as
upcoming tooling reaching Pro first — never as a shipping product.

## Pricing — three tiers, matching live Stripe

| Plan | Price | Scope |
|---|---|---|
| Ø.Sign Standalone | $19.99/mo | Contract creation, e-signing, PDF & audit trail. Badge: *Agentic Pro upgrade launching soon.* |
| Zero Point Starter | $49.99/mo | Ø.Sign + Ø.HQ pages & funnels, mini-CRM, core real estate tools |
| Zero Point Pro | $99.99/mo | Everything in Starter + AI phone receptionist, automation workflows, priority access to Ø.Sign Pro and upcoming Deal Compass tools |

No $149.99 tier. No usage caps are stated anywhere, because none are verified.
There is no checkout on the site — plans are chosen inside the account.

### Founding Member Presale
Banner sits directly above the pricing cards (and below them on the homepage preview).
Its CTA goes to the early-access form, which emails `jake@rpvdeals.com`.
**It takes no payment and must not claim to.** The copy says so explicitly.
Reserving a place preselects "Founding Member Presale" on the form's plan field.

## Real assets only

Every screenshot is captured from the running product. No generated mockups are ever
presented as software.

| File | What it shows |
|---|---|
| `captures/cap-analyzer.webp` | The deal analyzer underwriting a real deal (ARV/repairs/offer → buy, dispo, spread) |
| `captures/cap-funnels.webp` | Funnels workshop: cloneable funnel packs + a sales-psychology lesson |
| `captures/cap-reception.webp` | AI receptionist **founders pilot** process — not a live service |

Captures are cropped to the product itself, deliberately excluding the app's own
marketing copy, its `0.OS` / `ZeroPoint OS by RPV` self-branding, its sign-in and
account-creation controls, and any "answers calls 24/7" claim. Re-capture by running
the app's dev server on :3000 and clipping the component (see git history for the
Playwright clip scripts).

Two panels carry honest placeholders rather than invented UI: the full-platform
walkthrough, and the Ø.Sign signing flow.

`firefly-master.mp4` is the supplied Firefly dog-to-compass video (720×1280, 8.04s),
re-encoded H.264 faststart, audio stripped for muted autoplay. `seq-01..08.webp`,
`poster.jpg`, `emblem.png`, `og.jpg` and the icons are all frames from it.

## Behaviour

- **Opening sequence** plays inline, muted, looping — never a blocking splash. Replay and
  Skip controls. Falls back to the extracted frames if the video fails, and to a static
  poster under `prefers-reduced-motion` (autoplay attribute removed, video paused).
- **Navigator** is a real WAI-ARIA tablist: arrow keys, Home/End, roving tabindex,
  deep links (`#zero-point-os`, `#o-sign`, `#o-hq`).
- **Reveals** are IntersectionObserver-driven with per-group stagger, plus a scroll-end
  safety sweep so a fast flick-scroll can never strand content at `opacity:0`.
  Panels reveal their contents directly on open, because IO never fires for
  `display:none` subtrees.
- **Pointer reactivity** (cursor-tracking glow + tilt) is opt-in per element via
  `data-react` / `data-tilt`, and disabled entirely for touch and reduced-motion.
- **Header is persistent and never hidden.** No link anywhere redirects to the contract
  app; there is no sign-in control on the marketing site.

## Lead capture

`api/lead.js` (Vercel Node function) POSTs to Resend. It never reports success unless
delivery was accepted; the browser falls back to a pre-filled mail client otherwise.

Env on the Vercel project:

| Var | Required | Default |
|---|---|---|
| `RESEND_API_KEY` | **yes, to deliver at all** | — (unset ⇒ 503 ⇒ mailto fallback) |
| `LEAD_TO_EMAIL` | no | `jake@rpvdeals.com` |
| `LEAD_FROM_EMAIL` | no | `onboarding@resend.dev` (swap for a verified sender) |

Fields are whitelisted in `ALLOWED`. **Any new form field must be added there**, or it
is silently dropped from the email — this previously lost the "What are you trying to
fix?" answer.

## Outstanding

- `RESEND_API_KEY` is not set, so forms currently fall back to mailto.
- `software.rpvdeals.com` is attached to the **deal-compass** project. It must be removed
  there before it can be added here; no DNS change is needed (the CNAME already points
  at Vercel).
- Ø.Sign signing-flow and full-platform walkthrough captures still to record.
- Presale takes no payment. A real pre-sale charge needs a Stripe price plus a
  "paid, not yet provisioned" flag in the app — deliberately not built.
- The telephony (Retell) webhook and call logging are unverified; reception is presented
  as a pilot only.
