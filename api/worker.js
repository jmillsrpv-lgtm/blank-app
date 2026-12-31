const { safeEqual, bearer } = require("../lib/core");
const worker = require("../lib/worker");
const sched = require("../lib/scheduling");
module.exports = async (req, res) => {
  if (require("../lib/preview")())
    return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 20 || !safeEqual(secret, bearer(req)))
    return res.status(401).end();
  const errors = [];
  try {
    const businesses = await worker.work("list");
    for (const business of Array.isArray(businesses) ? businesses : []) {
      try {
        errors.push(...(await worker.runBusiness(business)));
      } catch {
        errors.push("business");
      }
    }
  } catch {
    errors.push("database");
  }
  let calendar;
  if (
    process.env.BLOB_READ_WRITE_TOKEN ||
    process.env.NM_CALENDAR_MAINTENANCE === "true"
  ) {
    try {
      calendar = await sched.runCalendarMaintenance();
      if (calendar && calendar.errors > 0) errors.push("calendar_maintenance");
    } catch {
      errors.push("calendar_maintenance");
    }
  }
  if (errors.length) console.error("worker", errors);
  return res
    .status(errors.length ? 502 : 200)
    .json({ errors, ...(calendar ? { calendar } : {}) });
};
