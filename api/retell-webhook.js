// Retell calls this after each call. Saves it and emails the owner.
const {
  rpc,
  verifyRetell,
  callFromRetell,
  sendEmail,
  readRaw,
} = require("../lib/core");

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  try {
    const raw = await readRaw(req);
    if (
      !verifyRetell(
        raw,
        req.headers["x-retell-signature"],
        process.env.RETELL_WEBHOOK_SECRET || process.env.RETELL_API_KEY,
      )
    )
      return res.status(401).end();
    const { event, call } = JSON.parse(raw);
    if (event !== "call_analyzed" || !call || !call.call_id)
      return res.status(204).end();
    const c = callFromRetell(call);
    const saved = await rpc("nm_save_call", {
      p_secret: process.env.NM_SERVER_SECRET,
      p_agent_id: call.agent_id,
      c,
    });
    if (saved && Number.isFinite(call.call_cost?.combined_cost))
      await require("../lib/worker").work("fee", {
        call: c.retell_call_id,
        fee: call.call_cost.combined_cost / 100,
      });
    if (saved && process.env.RESEND_API_KEY && process.env.NM_EMAIL_FROM) {
      const sent = await sendEmail(
        saved.owner_email,
        `${c.urgent ? "Call back first: " : "New call: "}${c.caller_name || c.from_number || "a caller"}`,
        `${saved.business}\n\nWho: ${c.caller_name || "Not given"}\nNumber: ${c.from_number || "Unknown"}\nNeeds: ${c.need || "See summary"}\n\n${c.summary}`,
        "call-" + c.retell_call_id,
      );
      if (!sent) throw Error("email_failed");
    }
    return res.status(204).end();
  } catch (e) {
    console.error("retell_webhook", e.message);
    return res.status(500).end(); // Retell retries
  }
};
