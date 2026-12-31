// Authenticated per-owner scheduling API: configure Google Calendar/Calendly, discover resources, verify, list bookings, sync, renew channel, reschedule, cancel, disconnect.
const db = require("../lib/store");
const cstore = require("../lib/calendar-store");
const sched = require("../lib/scheduling");
const { bearer, body, clean } = require("../lib/core");

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const fail = (code, error = "request_failed") => res.status(code).json({ ok: false, error });

  try {
    const biz = await db.owner(bearer(req));
    if (!biz) return fail(401, "unauthorized");

    if (req.method === "GET") {
      const [config, bookings] = await Promise.all([
        cstore.getConfig(biz.id),
        cstore.listBookings(biz.id, 100),
      ]);
      return res.status(200).json({
        ok: true,
        business: { name: biz.name, phone_number: biz.phone_number || null },
        config: cstore.redactConfig(config, bookings),
        bookings,
      });
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return fail(405, "method_not_allowed");
    }

    const data = body(req) || {};
    const action = clean(data.action, 40);

    if (action === "configure") {
      const result = await sched.configureBusiness(biz, data);
      if (!result.ok) return fail(result.status || 422, result.error);
      return res.status(200).json(result);
    }

    if (action === "discover") {
      const result = await sched.discoverBusinessResources(biz);
      if (!result.ok) return res.status(result.httpStatus || 503).json(result);
      return res.status(200).json(result);
    }

    if (action === "verify") {
      const result = await sched.verifyBusinessConnection(biz);
      return res.status(200).json(result);
    }

    if (action === "disconnect") {
      const result = await sched.disconnectBusiness(biz);
      return res.status(200).json(result);
    }

    if (action === "sync") {
      const result = await sched.syncBusinessCalendar(biz);
      return res.status(result.ok ? 200 : 503).json(result);
    }

    if (action === "renew_channel") {
      const result = await sched.renewGoogleChannel(biz);
      if (result.httpStatus) return fail(result.httpStatus, result.error);
      return res.status(200).json(result);
    }

    if (action === "reschedule") {
      if (!cstore.validBookingId(data.booking_id)) return fail(400, "invalid_booking_id");
      const result = await sched.rescheduleAppointment(biz, data.booking_id, data, { requireConfirmed: false });
      if (result.httpStatus) return fail(result.httpStatus, result.error);
      return res.status(200).json(result);
    }

    if (action === "cancel") {
      if (!cstore.validBookingId(data.booking_id)) return fail(400, "invalid_booking_id");
      const result = await sched.cancelAppointment(biz, data.booking_id, data.reason || "Cancelled by owner");
      if (result.httpStatus) return fail(result.httpStatus, result.error);
      return res.status(200).json(result);
    }

    return fail(400, "unknown_action");
  } catch (e) {
    if (e.message === "calendar_key_not_configured") {
      return fail(503, "Calendar encryption key is not configured on the server.");
    }
    return fail(503, "service_unavailable");
  }
};
