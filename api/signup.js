const { saveSignup, normalizeSignupRecord } = require("../lib/signup-store");
const { body, clean, sendEmail } = require("../lib/core");
const limits = new Map();
module.exports = async (req, res) => {
  if (require("../lib/preview")())
    return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  const out = (code, extra = {}) =>
    res.status(code).json({ ok: code === 201, ...extra });
  if (req.method !== "POST") return out(405);
  if (req.headers["sec-fetch-site"] === "cross-site") return out(403);
  if (!/^application\/json\b/i.test(req.headers["content-type"] || ""))
    return out(415);
  const data = body(req);
  if (!data || data.website || JSON.stringify(data).length > 5000)
    return out(400);
  const record = normalizeSignupRecord(data);
  if (!record) return out(422);
  const ip = req.headers["x-real-ip"] || "unknown",
    minute = Math.floor(Date.now() / 60000);
  const last = limits.get(ip);
  const count = last?.minute === minute ? last.count + 1 : 1;
  if (limits.size > 2000) limits.clear();
  limits.set(ip, { count, minute });
  if (count > 12) return out(429);
  const idempotencyKey = clean(req.headers["idempotency-key"], 128);
  try {
    await saveSignup(record, { idempotencyKey });
  } catch (err) {
    const code = err?.code || "storage_unavailable";
    console.error("signup_storage_error", code);
    if (
      code === "signup_storage_ambiguous" ||
      code === "signup_storage_invalid" ||
      code === "signup_storage_not_configured"
    ) {
      return out(503, { error: code });
    }
    return out(503, { error: "storage_unavailable" });
  }
  if (process.env.PILOT_EMAIL)
    await sendEmail(
      process.env.PILOT_EMAIL,
      "New pilot request",
      JSON.stringify(record),
    ).catch(() => false);
  return out(201);
};
