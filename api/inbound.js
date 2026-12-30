const { work, digits } = require("../lib/worker");
module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  const { TWILIO_AUTH_TOKEN, NM_PUBLIC_URL, TWILIO_FROM } = process.env;
  if (
    req.method !== "POST" ||
    !TWILIO_AUTH_TOKEN ||
    !NM_PUBLIC_URL ||
    req.body?.To !== TWILIO_FROM ||
    !require("twilio").validateRequest(
      TWILIO_AUTH_TOKEN,
      req.headers["x-twilio-signature"] || "",
      new URL("/api/inbound", NM_PUBLIC_URL).href,
      req.body,
    )
  )
    return res.status(403).end();
  // Any inbound reply pauses reminders for manual review, including disputes or STOP.
  await work("stop", { phone: digits(req.body.From) });
  res.setHeader("Content-Type", "text/xml");
  return res.status(200).send("<Response/>");
};
