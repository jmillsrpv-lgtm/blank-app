// Retell AI mid-call custom function endpoint for real per-business appointment scheduling.
// Strictly verifies X-Retell-Signature and binds tenant identity to verified (call.agent_id, call.to_number).
// Never trusts tenant or business_id supplied inside LLM args.
const { verifyRetell, readRawBuffer, clean } = require("../lib/core");
const cstore = require("../lib/calendar-store");
const sched = require("../lib/scheduling");

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }

  const secret = process.env.RETELL_WEBHOOK_SECRET || process.env.RETELL_API_KEY;
  if (!secret) return res.status(503).json({ ok: false, error: "retell_not_configured" });

  let rawBuf;
  try {
    rawBuf = await readRawBuffer(req);
  } catch (e) {
    if (e && e.message === "too_large") {
      return res.status(413).json({ ok: false, error: "payload_too_large" });
    }
    return res.status(400).json({ ok: false, error: "invalid_body" });
  }

  if (!verifyRetell(rawBuf, req.headers["x-retell-signature"], secret)) {
    return res.status(401).json({ ok: false, error: "invalid_signature" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBuf.toString("utf8"));
  } catch {
    return res.status(400).json({ ok: false, error: "invalid_json" });
  }

  const call = payload?.call;
  const args = payload?.args && typeof payload.args === "object" ? payload.args : {};
  const agentId = clean(call?.agent_id, 120);
  const callId = clean(call?.call_id, 120);
  const toNumber = clean(call?.to_number, 32);

  if (!agentId || !callId) {
    return res.status(400).json({ ok: false, error: "missing_call_context" });
  }
  if (call.direction && call.direction !== "inbound") {
    return res.status(403).json({ ok: false, error: "inbound_only" });
  }

  try {
    const biz = await cstore.getBusinessByAgent(agentId);
    if (!biz) return res.status(404).json({ ok: false, error: "unknown_agent" });
    if (biz.phone_number && biz.phone_number !== toNumber) {
      return res.status(403).json({ ok: false, error: "line_mismatch" });
    }

    const action = clean(args.action, 40);
    if (action === "check_availability") {
      const result = await sched.checkAvailability(biz, args);
      return res.status(200).json(result);
    }

    if (action === "book") {
      const result = await sched.bookAppointment(biz, call, args);
      return res.status(200).json(result);
    }

    if (action === "reschedule") {
      if (!cstore.validBookingId(args.booking_id)) {
        return res.status(200).json({
          ok: true,
          booked: false,
          status: "needs_details",
          missing: ["booking_id"],
          message: "Ask for the appointment reference or offer an owner callback.",
        });
      }
      const existing = await cstore.getBooking(biz.id, args.booking_id);
      if (!existing) {
        return res.status(200).json({
          ok: true,
          booked: false,
          status: "not_found",
          message: "No matching appointment found for this business. Offer an owner callback.",
        });
      }
      if (existing.call_id !== callId && clean(args.confirmation_code, 20).toUpperCase() !== existing.confirmation_code) {
        return res.status(200).json({
          ok: true,
          booked: false,
          status: "needs_details",
          missing: ["confirmation_code"],
          message: "Verify the caller's confirmation code before changing an existing appointment.",
        });
      }
      const result = await sched.rescheduleAppointment(biz, existing.id, args, { requireConfirmed: true });
      return res.status(200).json(result);
    }

    if (action === "cancel") {
      if (!cstore.validBookingId(args.booking_id)) {
        return res.status(200).json({
          ok: true,
          status: "needs_details",
          missing: ["booking_id"],
          message: "Ask for the appointment reference or offer an owner callback.",
        });
      }
      const existing = await cstore.getBooking(biz.id, args.booking_id);
      if (!existing) {
        return res.status(200).json({
          ok: true,
          status: "not_found",
          message: "No matching appointment found for this business.",
        });
      }
      if (existing.call_id !== callId && clean(args.confirmation_code, 20).toUpperCase() !== existing.confirmation_code) {
        return res.status(200).json({
          ok: true,
          status: "needs_details",
          missing: ["confirmation_code"],
          message: "Verify the confirmation code before cancelling.",
        });
      }
      const result = await sched.cancelAppointment(biz, existing.id, args.reason || "Cancelled on call");
      return res.status(200).json(result);
    }

    return res.status(400).json({ ok: false, error: "unknown_action" });
  } catch {
    return res.status(200).json({
      ok: true,
      booked: false,
      status: "uncertain",
      message: "Could not confirm with the calendar right now. Promise a callback follow-up and do not promise a booked slot.",
    });
  }
};
