// Signed external calendar webhook receiver for Google Calendar push channels (no body) and Calendly v2 webhooks (exact raw bytes).
const { readRawBuffer, clean } = require("../lib/core");
const sched = require("../lib/scheduling");

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }

  const headers = req.headers || {};
  const qProvider = clean(req.query?.provider, 20).toLowerCase();
  const provider =
    qProvider ||
    (headers["x-goog-channel-id"] ? "google" : headers["calendly-webhook-signature"] ? "calendly" : "");

  try {
    if (provider === "google") {
      // Google push notifications carry state in headers only and have no resource body.
      const result = await sched.handleGoogleWebhook(headers);
      return res.status(result.httpStatus || 200).json(result);
    }
    if (provider === "calendly") {
      const rawBuf = await readRawBuffer(req);
      const result = await sched.handleCalendlyWebhook(rawBuf, headers, req.query || {});
      return res.status(result.httpStatus || 200).json(result);
    }
    return res.status(400).json({ ok: false, error: "unknown_provider" });
  } catch (e) {
    if (e && e.message === "too_large") {
      return res.status(413).json({ ok: false, error: "payload_too_large" });
    }
    return res.status(503).json({ ok: false, error: "webhook_processing_error" });
  }
};
