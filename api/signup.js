// POST /api/signup  -> saves the visitor's email (and anything else they typed)
// to Supabase table public.zm_business_signups through the zm_capture_signup function.
// Env on the Vercel project: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FIELDS = [
  "name",
  "business_name",
  "business_type",
  "phone",
  "hours",
  "booking_tool",
  "source",
  "page",
  "utm",
];
const clean = (v, n) =>
  String(v == null ? "" : v)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, n);

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false });
  }
  let b = req.body;
  if (typeof b === "string") {
    try {
      b = JSON.parse(b);
    } catch (_) {
      b = null;
    }
  }
  if (!b || typeof b !== "object")
    return res.status(400).json({ ok: false, error: "bad_request" });
  if (clean(b.website, 200)) return res.status(200).json({ ok: true }); // honeypot
  const email = clean(b.email, 200).toLowerCase();
  if (!EMAIL_RE.test(email))
    return res.status(422).json({ ok: false, error: "email" });

  const url = process.env.SUPABASE_URL,
    key = process.env.SUPABASE_PUBLISHABLE_KEY;
  const args = { p_email: email };
  for (const f of FIELDS) {
    const v = clean(b[f], 400);
    if (v) args["p_" + f] = v;
  }
  if (!url || !key) {
    return res.status(503).json({ ok: false, error: "not_configured" });
  }
  try {
    const r = await fetch(
      url.replace(/\/$/, "") + "/rest/v1/rpc/zm_capture_signup",
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
      },
    );
    const ok = r.ok && (await r.json().catch(() => false)) === true;
    if (!ok) {
      console.error("signup_failed", r.status);
      return res.status(502).json({ ok: false });
    }
    if (process.env.PILOT_EMAIL)
      await require("../lib/core")
        .sendEmail(
          process.env.PILOT_EMAIL,
          "ZeroLost OS pilot request",
          JSON.stringify(args),
        )
        .catch(() => false);
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error("signup_error", e && e.message);
    return res.status(502).json({ ok: false });
  }
};
