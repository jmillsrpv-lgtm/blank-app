const core = require("../lib/core");
const worker = require("../lib/worker");

module.exports = async (req, res) => {
  if (require("../lib/preview")())
    return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  const { TWILIO_AUTH_TOKEN, NM_PUBLIC_URL, TWILIO_FROM } = process.env;
  if (!TWILIO_AUTH_TOKEN || !NM_PUBLIC_URL || !TWILIO_FROM) {
    return res.status(503).end();
  }
  let targetUrl;
  try {
    const u = new URL("/api/inbound", NM_PUBLIC_URL);
    if (u.protocol !== "https:") throw Error("https_required");
    targetUrl = u.href;
  } catch {
    return res.status(503).end();
  }
  const params = req.body && typeof req.body === "object" ? req.body : null;
  if (
    !params ||
    params.To !== TWILIO_FROM ||
    !core.verifyTwilioSignature(
      TWILIO_AUTH_TOKEN,
      req.headers?.["x-twilio-signature"] || "",
      targetUrl,
      params,
    )
  ) {
    return res.status(403).end();
  }
  const phone = worker.digits(params.From);
  if (phone.length < 10 || phone.length > 15) {
    return res.status(400).end();
  }
  try {
    // Any inbound reply pauses reminders for manual review, including disputes or STOP.
    await worker.work("stop", { phone });
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send("<Response/>");
  } catch (e) {
    console.error("inbound_error", e?.message || "failed");
    return res.status(503).end();
  }
};
