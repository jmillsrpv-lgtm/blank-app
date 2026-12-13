/**
 * POST /api/lead — lead capture for the Zero Point OS launch site.
 *
 * Delivers via Resend when RESEND_API_KEY is set on the Vercel project.
 * If it is not configured, this returns 503 and the browser falls back to
 * the pre-filled mail client. It never reports success unless the message
 * was actually accepted for delivery.
 *
 * Env:
 *   RESEND_API_KEY   required to deliver
 *   LEAD_TO_EMAIL    default jake@rpvdeals.com
 *   LEAD_FROM_EMAIL  default onboarding@resend.dev (swap to a verified sender)
 */

const TO = process.env.LEAD_TO_EMAIL || 'jake@rpvdeals.com';
const FROM = process.env.LEAD_FROM_EMAIL || 'Zero Point OS <onboarding@resend.dev>';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ALLOWED = ['name', 'email', 'role', 'organisation', 'business', 'started', 'ein', 'plan', 'focus', 'interest', 'message', 'notes', 'stage'];

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
}
function esc(s) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = null; } }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'bad_request' });
  }

  // Honeypot: real people leave this empty. Accept silently so bots stop retrying.
  if (clean(body.company, 120)) return res.status(200).json({ ok: true });

  const kind = clean(body.kind, 40) || 'enquiry';
  const name = clean(body.name, 120);
  const email = clean(body.email, 160);
  if (!name || !EMAIL_RE.test(email)) {
    return res.status(422).json({ ok: false, error: 'invalid_input' });
  }

  const rows = ALLOWED
    .map(k => [k, clean(body[k], 2000)])
    .filter(([, v]) => v);

  const key = process.env.RESEND_API_KEY;
  if (!key) {
    // No sender configured yet. Record it in the function log so the submission
    // is recoverable from Vercel runtime logs, then let the browser fall back
    // to the pre-filled mail client.
    console.warn('lead_unsent', JSON.stringify({ kind, rows }));
    return res.status(503).json({ ok: false, error: 'not_configured' });
  }

  const subject = kind === 'investor'
    ? `Investor enquiry — ${name}`
    : kind === 'startup'
      ? `Startup Program application — ${name}`
      : `Early access request — ${name}`;
  const html =
    `<h2>${esc(subject)}</h2><table cellpadding="6" style="border-collapse:collapse">` +
    rows.map(([k, v]) =>
      `<tr><td style="border:1px solid #ddd"><strong>${esc(k)}</strong></td>` +
      `<td style="border:1px solid #ddd">${esc(v)}</td></tr>`).join('') +
    `</table><p style="color:#666;font-size:12px">Sent from the Zero Point OS launch site.</p>`;

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [TO], reply_to: email, subject, html }),
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      console.error('resend_failed', r.status, detail.slice(0, 300));
      console.warn('lead_unsent', JSON.stringify({ kind, rows }));
      return res.status(502).json({ ok: false, error: 'delivery_failed' });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('resend_error', err && err.message);
    console.warn('lead_unsent', JSON.stringify({ kind, rows }));
    return res.status(502).json({ ok: false, error: 'delivery_failed' });
  }
};
