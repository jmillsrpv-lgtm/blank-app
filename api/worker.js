const { safeEqual, bearer } = require("../lib/core");
const { work, runBusiness } = require("../lib/worker");
module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  if (
    !process.env.CRON_SECRET ||
    !safeEqual(process.env.CRON_SECRET, bearer(req))
  )
    return res.status(401).end();
  const errors = [];
  try {
    for (const business of await work("list")) {
      try {
        errors.push(...(await runBusiness(business)));
      } catch {
        errors.push("business");
      }
    }
  } catch {
    errors.push("database");
  }
  if (errors.length) console.error("worker", errors);
  return res.status(errors.length ? 502 : 200).json({ errors });
};
