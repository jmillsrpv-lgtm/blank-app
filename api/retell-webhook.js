// Retell calls this after each call. Saves it, records call fee idempotently,
// and delivers the owner email alert via durable claim/finish state (safe across
// duplicates beyond Resend's 24h Idempotency-Key TTL, retries after failure, and crashes).
const core = require("../lib/core");
const {
  deliverCallAlert,
  DEFAULT_LEASE_SECONDS,
  DEFAULT_DEDUP_WINDOW_SECONDS,
} = require("../lib/call-notify");

function buildAlertPayload(saved, fallbackCall) {
  const callerName =
    saved.caller_name !== undefined ? saved.caller_name : fallbackCall.caller_name;
  const fromNumber =
    saved.from_number !== undefined ? saved.from_number : fallbackCall.from_number;
  const need = saved.need !== undefined ? saved.need : fallbackCall.need;
  const urgent =
    saved.urgent !== undefined ? Boolean(saved.urgent) : Boolean(fallbackCall.urgent);
  const summary =
    saved.summary !== undefined ? saved.summary : fallbackCall.summary;
  return {
    to: saved.owner_email,
    subject: `${urgent ? "Call back first: " : "New call: "}${callerName || fromNumber || "a caller"}`,
    text: `${saved.business}\n\nWho: ${callerName || "Not given"}\nNumber: ${fromNumber || "Unknown"}\nNeeds: ${need || "See summary"}\n\n${summary || ""}`,
    idempotency_key: "call-" + fallbackCall.retell_call_id,
  };
}

module.exports = async (req, res) => {
  if (require("../lib/preview")())
    return res.status(403).json({ error: "preview_only" });
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  const secret = process.env.RETELL_WEBHOOK_SECRET || process.env.RETELL_API_KEY;
  if (!secret) return res.status(503).end();
  try {
    const nowMs = Date.now();
    let rawBuf;
    try {
      rawBuf = await core.readRawBuffer(req);
    } catch (e) {
      if (e && e.message === "too_large") return res.status(413).end();
      return res.status(400).end();
    }
    if (
      !core.verifyRetell(
        rawBuf,
        req.headers["x-retell-signature"],
        secret,
        nowMs,
      )
    )
      return res.status(401).end();
    let parsed;
    try {
      parsed = JSON.parse(rawBuf.toString("utf8"));
    } catch {
      return res.status(400).end();
    }
    const { event, call } = parsed || {};
    if (event !== "call_analyzed") return res.status(204).end();
    if (!call || !call.call_id || !call.agent_id) return res.status(400).end();
    if (call.direction && call.direction !== "inbound")
      return res.status(204).end();
    const c = core.callFromRetell(call);
    const toNumber = core.clean(call.to_number, 32);
    const rawCost = call.call_cost?.combined_cost;
    const fee =
      Number.isFinite(rawCost) && rawCost >= 0 ? rawCost / 100 : null;
    const savePayload = {
      ...c,
      ...(toNumber ? { to_number: toNumber } : {}),
      ...(fee !== null ? { fee } : {}),
    };
    const saved = await core.rpc("nm_save_call", {
      p_secret: process.env.NM_SERVER_SECRET,
      p_agent_id: call.agent_id,
      c: savePayload,
    });
    if (!saved) return res.status(204).end();

    const workerOp = (op, p = {}) =>
      core.rpc("zl_worker", {
        op,
        p,
        p_secret: process.env.NM_SERVER_SECRET,
      });

    // Record fee only when not already durably recorded (or upgrading a 0 fee to a positive fee).
    if (fee !== null && (!saved.fee_recorded || (Number(saved.fee || 0) === 0 && fee > 0))) {
      await workerOp("fee", {
        call: c.retell_call_id,
        fee,
      });
    }

    if (process.env.RESEND_API_KEY && process.env.NM_EMAIL_FROM) {
      if (saved.notified === true || saved.notify_status === "sent") {
        return res.status(204).end();
      }
      const nowIso = new Date(nowMs).toISOString();
      const delivery = await deliverCallAlert({
        payload: buildAlertPayload(saved, c),
        retryHttpStatus: 500,
        claim: (payload) =>
          workerOp("notify_claim", {
            call: c.retell_call_id,
            payload,
            now: nowIso,
            lease_seconds: DEFAULT_LEASE_SECONDS,
            dedup_window_seconds: DEFAULT_DEDUP_WINDOW_SECONDS,
          }),
        finish: ({ status, providerId, error }) =>
          workerOp("notify_finish", {
            call: c.retell_call_id,
            status,
            provider_id: providerId || null,
            error: error || null,
            now: new Date(Date.now()).toISOString(),
          }),
        sendEmailImpl: (to, subject, text, id) =>
          core.sendEmailDetailed(to, subject, text, id),
      });
      if (delivery.httpStatus !== 204) {
        return res.status(delivery.httpStatus).end();
      }
    }
    return res.status(204).end();
  } catch (e) {
    console.error("retell_webhook", e.message);
    return res.status(500).end(); // Retell retries
  }
};
