// The owner screen's data. The private link's key arrives as a bearer token.
const { rpc, bearer, body } = require("../lib/core");

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  const key = bearer(req);
  if (key.length < 32) return res.status(401).json({ ok: false });
  try {
    if (req.method === "GET") {
      const days = parseInt((req.query && req.query.days) || "7", 10) || 7;
      const data = await rpc("nm_dashboard", { p_key: key, p_days: days });
      return data
        ? res.status(200).json({ ok: true, ...data })
        : res.status(401).json({ ok: false });
    }
    if (req.method === "POST") {
      const b = body(req);
      if (!b || !/^[0-9a-f-]{36}$/i.test(b.call || ""))
        return res.status(400).json({ ok: false });
      if (b.outcome) {
        const ok = await rpc("zl_outcome", {
          p_key: key,
          p_call: b.call,
          p: b,
        });
        return res.status(ok ? 200 : 409).json({ ok });
      }
      const done = await rpc("nm_set_handled", {
        p_key: key,
        p_call: b.call,
        p_handled: !!b.handled,
      });
      return res.status(done ? 200 : 404).json({ ok: !!done });
    }
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false });
  } catch (e) {
    console.error("dashboard", e.message);
    return res.status(502).json({ ok: false });
  }
};
