// Consent-based per-owner OAuth 2.0 start & callback route for Google Calendar and Calendly.
const db = require("../lib/store");
const oauth = require("../lib/calendar-oauth");
const { bearer, body, clean } = require("../lib/core");

const COOKIE_NAME = "nm_oauth_bind";

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");

  try {
    if (req.method === "POST") {
      const ownerKey = bearer(req);
      const biz = await db.owner(ownerKey);
      if (!biz) return res.status(401).json({ ok: false, error: "unauthorized" });

      const data = body(req) || {};
      const action = clean(data.action, 20);
      if (action === "start") {
        const result = await oauth.startOAuth(biz, ownerKey, data.provider);
        if (!result.ok) return res.status(result.httpStatus || 400).json({ ok: false, error: result.error });
        res.setHeader(
          "Set-Cookie",
          `${COOKIE_NAME}=${result.cookie_nonce}; HttpOnly; Secure; SameSite=Lax; Path=/api/calendar-oauth; Max-Age=600`,
        );
        return res.status(200).json({
          ok: true,
          provider: result.provider,
          authorize_url: result.authorize_url,
          scopes: result.scopes,
          state_expires_at: result.state_expires_at,
        });
      }

      if (action === "complete") {
        const result = await oauth.completeOAuth({
          provider: data.provider,
          code: data.code,
          state: data.state,
          error: data.error,
          ownerBiz: biz,
          ownerKey,
        });
        if (!result.ok) {
          return res.status(result.httpStatus || 400).json({ ok: false, error: result.error });
        }
        return res.status(200).json({ ok: true, provider: result.provider, config: result.config });
      }

      return res.status(400).json({ ok: false, error: "unknown_action" });
    }

    if (req.method === "GET") {
      const q = req.query || {};
      const cookies = oauth.parseCookies(req.headers?.cookie);
      const result = await oauth.completeOAuth({
        provider: q.provider,
        code: q.code,
        state: q.state,
        error: q.error,
        cookieNonce: cookies[COOKIE_NAME] || "",
      });

      // Clear short-lived OAuth binding cookie on completion or denial
      if (result.ok || result.denied) {
        res.setHeader(
          "Set-Cookie",
          `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/api/calendar-oauth; Max-Age=0`,
        );
      }

      if (!result.ok) {
        if (result.denied) {
          res.setHeader("Location", `/inbox?oauth=denied&provider=${encodeURIComponent(result.provider || "")}`);
          return res.status(302).end();
        }
        // Hard security rejections (cross-tenant, invalid binding, replay, expired) return explicit 4xx/5xx
        if ([400, 403, 409].includes(result.httpStatus)) {
          return res.status(result.httpStatus).json({ ok: false, error: result.error });
        }
        res.setHeader(
          "Location",
          `/inbox?oauth=error&provider=${encodeURIComponent(result.provider || "")}&reason=${encodeURIComponent(result.error || "oauth_failed")}`,
        );
        return res.status(302).end();
      }

      res.setHeader("Location", `/inbox?oauth=authorized&provider=${encodeURIComponent(result.provider)}`);
      return res.status(302).end();
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  } catch (e) {
    if (e.message === "calendar_key_not_configured") {
      return res.status(503).json({ ok: false, error: "calendar_key_not_configured" });
    }
    return res.status(503).json({ ok: false, error: "oauth_service_unavailable" });
  }
};
