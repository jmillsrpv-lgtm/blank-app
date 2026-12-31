// Consent-based OAuth 2.0 + PKCE (S256) + one-time tenant-bound state for Google Calendar and Calendly.
const crypto = require("crypto");
const { sha256, safeEqual, clean } = require("./core");
const cstore = require("./calendar-store");

// Least-privilege official Google Calendar API v3 scopes (NEVER broad .../auth/calendar ACL scope)
const GOOGLE_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
]);

// Least-privilege official Calendly OAuth v2 scopes (configured on the Calendly OAuth app)
const CALENDLY_SCOPES = Object.freeze([
  "users:read",
  "event_types:read",
  "scheduled_events:read",
  "scheduled_events:write",
  "webhooks:write",
]);

const STATE_TTL_MS = 10 * 60 * 1000;

function pkceChallenge(verifier) {
  return crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function publicOrigin() {
  const base = process.env.NM_PUBLIC_URL;
  if (!base || !/^https:\/\/[a-z0-9.-]+/i.test(base)) return null;
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}

async function startOAuth(biz, ownerKey, providerInput, opts = {}) {
  const provider = clean(providerInput, 20).toLowerCase();
  if (!["google", "calendly"].includes(provider)) {
    return { ok: false, httpStatus: 422, error: "Unsupported OAuth provider." };
  }
  const origin = publicOrigin();
  if (!origin) return { ok: false, httpStatus: 503, error: "NM_PUBLIC_URL is not configured." };

  const clientId = provider === "google" ? process.env.GOOGLE_CLIENT_ID : process.env.CALENDLY_CLIENT_ID;
  const clientSecret = provider === "google" ? process.env.GOOGLE_CLIENT_SECRET : process.env.CALENDLY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return { ok: false, httpStatus: 503, error: `${provider}_oauth_not_configured` };
  }

  const nowMs = opts.nowMs || Date.now();
  const state = crypto.randomBytes(32).toString("base64url");
  const codeVerifier = crypto.randomBytes(36).toString("base64url");
  const codeChallenge = pkceChallenge(codeVerifier);
  const cookieNonce = crypto.randomBytes(24).toString("base64url");
  const redirectUri = `${origin}/api/calendar-oauth?provider=${provider}`;
  const expiresAt = new Date(nowMs + STATE_TTL_MS).toISOString();

  await cstore.saveOAuthState(state, {
    business_id: biz.id,
    agent: biz.agent,
    owner_key_sha256: sha256(ownerKey),
    provider,
    redirect_uri: redirectUri,
    code_verifier_enc: cstore.encryptSecret({ code_verifier: codeVerifier }),
    cookie_bind_sha256: sha256(`${state}:${biz.id}:${cookieNonce}`),
    created_at: new Date(nowMs).toISOString(),
    expires_at: expiresAt,
  });

  let authorizeUrl;
  let scopes;
  if (provider === "google") {
    scopes = [...GOOGLE_SCOPES];
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "false",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    authorizeUrl = `https://accounts.google.com/o/oauth2/v2/auth?${qs.toString()}`;
  } else {
    scopes = [...CALENDLY_SCOPES];
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    authorizeUrl = `https://auth.calendly.com/oauth/authorize?${qs.toString()}`;
  }

  return {
    ok: true,
    provider,
    authorize_url: authorizeUrl,
    scopes,
    state_expires_at: expiresAt,
    cookie_nonce: cookieNonce,
  };
}

async function exchangeToken(provider, { code, redirectUri, codeVerifier }, fetchImpl = global.fetch) {
  const tokenUrl =
    provider === "google" ? "https://oauth2.googleapis.com/token" : "https://auth.calendly.com/oauth/token";
  const clientId = provider === "google" ? process.env.GOOGLE_CLIENT_ID : process.env.CALENDLY_CLIENT_ID;
  const clientSecret = provider === "google" ? process.env.GOOGLE_CLIENT_SECRET : process.env.CALENDLY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return { ok: false, error: `${provider}_oauth_not_configured` };

  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: codeVerifier,
    }).toString();
    const r = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(4500),
    });
    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!r.ok || !data?.access_token) {
      return { ok: false, error: data?.error || `token_exchange_${r.status}` };
    }
    if (provider === "google" && data.scope) {
      const granted = String(data.scope).split(/\s+/);
      if (!granted.includes("https://www.googleapis.com/auth/calendar.events")) {
        return { ok: false, error: "insufficient_scopes" };
      }
    }
    return { ok: true, data };
  } catch {
    return { ok: false, error: "token_exchange_network_error" };
  }
}

async function completeOAuth(
  { provider: rawProvider, code, state, error, cookieNonce, ownerBiz, ownerKey },
  opts = {},
) {
  const provider = clean(rawProvider, 20).toLowerCase();
  if (!["google", "calendly"].includes(provider)) {
    return { ok: false, httpStatus: 400, error: "invalid_provider" };
  }
  if (!state || typeof state !== "string") {
    return { ok: false, httpStatus: 400, error: "missing_state" };
  }

  const found = await cstore.readOAuthState(state);
  if (!found) return { ok: false, httpStatus: 400, error: "invalid_state" };
  const rec = found.data;
  if (rec.used) return { ok: false, httpStatus: 409, error: "state_already_used" };
  if (rec.provider !== provider) return { ok: false, httpStatus: 400, error: "provider_mismatch" };

  // Enforce strict tenant ownership before consuming state!
  if (ownerBiz && ownerKey) {
    if (ownerBiz.id !== rec.business_id || !safeEqual(sha256(ownerKey), rec.owner_key_sha256)) {
      return { ok: false, httpStatus: 403, error: "cross_tenant_state" };
    }
  } else {
    if (
      !cookieNonce ||
      !safeEqual(sha256(`${state}:${rec.business_id}:${cookieNonce}`), rec.cookie_bind_sha256)
    ) {
      return { ok: false, httpStatus: 403, error: "invalid_oauth_binding" };
    }
  }

  const nowMs = opts.nowMs || Date.now();
  const expired = Date.parse(rec.expires_at) < nowMs;
  const consumed = await cstore.consumeOAuthState(state, found.etag, {
    outcome: expired ? "expired" : error ? "denied" : "exchanging",
  });
  if (!consumed.ok) return { ok: false, httpStatus: 409, error: consumed.error };
  if (expired) return { ok: false, httpStatus: 400, error: "state_expired" };

  if (error) {
    return {
      ok: false,
      httpStatus: 200,
      denied: error === "access_denied",
      error: clean(error, 80),
      provider,
    };
  }

  const authCode = clean(code, 512);
  if (!authCode) return { ok: false, httpStatus: 400, error: "missing_code" };

  const biz = ownerBiz || (await cstore.getBusinessByAgent(rec.agent));
  if (!biz || biz.id !== rec.business_id) {
    return { ok: false, httpStatus: 403, error: "unknown_business" };
  }

  const verifier = cstore.decryptSecret(rec.code_verifier_enc)?.code_verifier;
  if (!verifier) return { ok: false, httpStatus: 500, error: "missing_verifier" };

  const exchanged = await exchangeToken(
    provider,
    { code: authCode, redirectUri: rec.redirect_uri, codeVerifier: verifier },
    opts.fetchImpl || global.fetch,
  );
  if (!exchanged.ok) {
    return { ok: false, httpStatus: 502, error: exchanged.error, provider };
  }

  const tok = exchanged.data;
  const tokenBlob = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || null,
    expires_at: new Date(nowMs + (Number(tok.expires_in) || 3600) * 1000).toISOString(),
  };
  const encryptedTokens = cstore.encryptSecret(tokenBlob);
  const existing = await cstore.getConfig(biz.id);

  // Store encrypted tokens ONLY; remain unverified (verified_at: null, enabled: false) until owner picks & verifies settings!
  const next = {
    ...existing,
    provider,
    oauth_status: "authorized",
    verified_at: null,
    enabled: false,
    last_sync_status: "idle",
    last_sync_error: null,
  };
  if (provider === "google") {
    next.google = {
      ...(existing.google || {}),
      calendar_id: existing.google?.calendar_id || null,
      encrypted_tokens: encryptedTokens,
      has_refresh_token: Boolean(tokenBlob.refresh_token),
      sync_token: null,
    };
  } else {
    const ownerUri = clean(tok.owner, 256) || existing.calendly?.user_uri || null;
    const orgUri = clean(tok.organization, 256) || existing.calendly?.organization_uri || null;
    next.calendly = {
      ...(existing.calendly || {}),
      event_type_uri: existing.calendly?.event_type_uri || null,
      user_uri: ownerUri,
      organization_uri: orgUri,
      encrypted_tokens: encryptedTokens,
    };
    if (ownerUri) await cstore.indexCalendlyRoute(ownerUri, biz);
    if (orgUri) await cstore.indexCalendlyRoute(orgUri, biz);
  }

  const saved = await cstore.saveConfig(biz.id, next);
  return {
    ok: true,
    httpStatus: 200,
    provider,
    config: cstore.redactConfig(saved),
  };
}

module.exports = {
  GOOGLE_SCOPES,
  CALENDLY_SCOPES,
  pkceChallenge,
  parseCookies,
  startOAuth,
  completeOAuth,
};
