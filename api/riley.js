const { rpc, bearer, body } = require("../lib/core");
const { validate, propose } = require("../lib/riley");
module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  const key = bearer(req),
    b = body(req);
  if (req.method !== "POST" || !b) return res.status(400).json({ ok: false });
  if (key.length < 32) return res.status(401).json({ ok: false });
  try {
    const desk = await rpc("nm_dashboard", { p_key: key, p_days: 1 });
    if (!desk) return res.status(401).json({ ok: false });
    if (
      b.action === "preview" &&
      typeof b.text === "string" &&
      b.text.trim() &&
      b.text.length <= 800
    ) {
      if (!process.env.BEDROCK_MODEL_ID)
        return res.status(503).json({ ok: false });
      return res.json(await propose(b.text, desk.business.rules));
    }
    if (b.action !== "apply" || !b.prior || !b.rules)
      return res.status(400).json({ ok: false });
    const config = validate(b.rules);
    if (
      config.enabled &&
      (!desk.business.connected || process.env.SMS_ENABLED !== "true")
    )
      return res.status(503).json({ ok: false });
    const ok = await rpc("zl_rules", {
      p_secret: process.env.NM_SERVER_SECRET,
      p_key: key,
      prior: b.prior,
      config,
    });
    return res.status(ok ? 200 : 409).json({ ok });
  } catch {
    return res.status(422).json({ ok: false });
  }
};
