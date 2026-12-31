const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const client = require("../lib/storage-client");
const store = require("../lib/store");
const calendarApi = require("../api/calendar");
const oauthApi = require("../api/calendar-oauth");
const retellScheduleApi = require("../api/retell-schedule");

function makeMemoryBlob() {
  const records = new Map();
  let seq = 1;
  client.put = async (path, value, opts = {}) => {
    assert.equal(opts.access, "private", "storage writes must remain private");
    const existing = records.get(path);
    if (existing && !opts.allowOverwrite) {
      throw new client.BlobPreconditionFailedError("exists");
    }
    if (opts.ifMatch && existing && existing.etag !== opts.ifMatch) {
      throw new client.BlobPreconditionFailedError("etag_mismatch");
    }
    const etag = String(++seq);
    records.set(path, { value: String(value), etag });
    return { pathname: path, etag };
  };
  client.get = async (path, opts = {}) => {
    assert.equal(opts.access, "private", "storage reads must remain private");
    assert.equal(opts.useCache, false, "storage reads must disable cache");
    const entry = records.get(path);
    if (!entry) return null;
    return {
      statusCode: 200,
      blob: { etag: entry.etag, pathname: path },
      stream: entry.value,
    };
  };
  client.list = async ({ prefix = "" } = {}) => ({
    blobs: [...records.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((pathname) => ({ pathname })),
    hasMore: false,
    cursor: null,
  });
  return records;
}

function signRetell(raw, secret, ts = Date.now()) {
  return (
    "v=" +
    ts +
    ",d=" +
    crypto
      .createHmac("sha256", secret)
      .update(raw + ts)
      .digest("hex")
  );
}

function jsonResp(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (data === null ? "" : JSON.stringify(data)),
    json: async () => data,
  };
}

async function invoke(fn, { method = "GET", key = "", body = null, raw = null, headers = {}, query = {} } = {}) {
  const payload = raw !== null ? raw : body ? JSON.stringify(body) : "";
  const req = Object.assign(
    (async function* () {
      if (payload) yield Buffer.from(payload);
    })(),
    {
      method,
      body,
      query,
      headers: {
        ...(key ? { authorization: "Bearer " + key } : {}),
        ...(payload ? { "content-type": "application/json" } : {}),
        ...headers,
      },
    },
  );
  const res = {
    code: 200,
    headers: {},
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(c) {
      this.code = c;
      return this;
    },
    json(d) {
      this.data = d;
      return this;
    },
    end() {
      return this;
    },
  };
  await fn(req, res);
  return res;
}

function extractCookie(setCookieHeader, name) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader || ""];
  for (const raw of list) {
    const m = new RegExp(`^${name}=([^;]+)`).exec(String(raw));
    if (m) return { value: m[1], raw };
  }
  return null;
}

function setupEnv(t) {
  const saved = { ...process.env };
  const savedFetch = global.fetch;
  process.env.NM_CALENDAR_KEY = "onboarding-test-encryption-key-32-bytes!";
  process.env.NM_PUBLIC_URL = "https://never-miss.example.invalid";
  process.env.RETELL_API_KEY = "retell-onboard-secret";
  process.env.GOOGLE_CLIENT_ID = "google-test-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "google-test-client-secret";
  process.env.CALENDLY_CLIENT_ID = "calendly-test-client-id";
  process.env.CALENDLY_CLIENT_SECRET = "calendly-test-client-secret";
  delete process.env.RETELL_WEBHOOK_SECRET;
  delete process.env.VERCEL_ENV;
  delete process.env.PREVIEW_ONLY;
  t.after(() => {
    process.env = saved;
    global.fetch = savedFetch;
  });
}

test("Google owner OAuth PKCE onboarding: least scopes, one-time state, cross-tenant rejection, unverified callback fallback, discovery, verification, expiry recovery, and disconnect", async (t) => {
  setupEnv(t);
  const records = makeMemoryBlob();

  const keyA = await store.connect(
    { name: "Cedar Grove Dental", owner_email: "cedar@example.invalid", phone_number: "+16015550811" },
    "agent_cedar",
  );
  const keyB = await store.connect(
    { name: "Maple Lawn Care", owner_email: "maple@example.invalid", phone_number: "+16015550822" },
    "agent_maple",
  );

  // Initial state is disconnected
  const initA = await invoke(calendarApi, { method: "GET", key: keyA });
  assert.equal(initA.code, 200);
  assert.equal(initA.data.config.connection_state, "disconnected");

  // Unauthenticated OAuth start rejected
  const unauthStart = await invoke(oauthApi, { method: "POST", body: { action: "start", provider: "google" } });
  assert.equal(unauthStart.code, 401);

  // Owner A starts Google OAuth consent flow
  const startA = await invoke(oauthApi, {
    method: "POST",
    key: keyA,
    body: { action: "start", provider: "google" },
  });
  assert.equal(startA.code, 200);
  assert.equal(startA.data.ok, true);
  assert.ok(startA.data.authorize_url);
  assert.equal(startA.data.code_verifier, undefined, "PKCE code_verifier must never be leaked to client");

  const authUrl = new URL(startA.data.authorize_url);
  assert.equal(authUrl.origin, "https://accounts.google.com");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok(authUrl.searchParams.get("code_challenge"));
  assert.equal(authUrl.searchParams.get("access_type"), "offline");
  assert.equal(authUrl.searchParams.get("prompt"), "consent");
  assert.equal(authUrl.searchParams.get("include_granted_scopes"), "false");
  const scopes = authUrl.searchParams.get("scope").split(" ");
  assert.ok(scopes.includes("https://www.googleapis.com/auth/calendar.calendarlist.readonly"));
  assert.ok(scopes.includes("https://www.googleapis.com/auth/calendar.events"));
  assert.ok(scopes.includes("https://www.googleapis.com/auth/calendar.freebusy"));
  assert.ok(!scopes.includes("https://www.googleapis.com/auth/calendar"), "must NOT request broad full calendar ACL scope");

  const stateA = authUrl.searchParams.get("state");
  assert.ok(stateA && stateA.length >= 32);
  const cookie = extractCookie(startA.headers["set-cookie"], "nm_oauth_bind");
  assert.ok(cookie, "OAuth start must set HttpOnly nm_oauth_bind cookie");
  assert.match(cookie.raw, /HttpOnly/i);
  assert.match(cookie.raw, /SameSite=Lax/i);
  assert.match(cookie.raw, /Secure/i);

  // Cross-tenant attack 1: Tenant B attempts to complete Tenant A's state via POST
  const crossPost = await invoke(oauthApi, {
    method: "POST",
    key: keyB,
    body: { action: "complete", provider: "google", code: "stolen-code", state: stateA },
  });
  assert.equal(crossPost.code, 403);

  // Cross-tenant attack 2: GET callback with missing/wrong cookie rejected 403
  const missingCookieCb = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "google", code: "auth-code-1", state: stateA },
  });
  assert.equal(missingCookieCb.code, 403);

  // Provider HTTP double for Google OAuth + CalendarList + FreeBusy + Revoke
  let tokenExchangeBody = null;
  let revokedTokens = [];
  let revokeOauth = false;
  let freeBusyNotFound = false;

  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token") {
      const form = new URLSearchParams(opts.body);
      if (form.get("grant_type") === "authorization_code") {
        tokenExchangeBody = Object.fromEntries(form.entries());
        assert.ok(tokenExchangeBody.code_verifier && tokenExchangeBody.code_verifier.length >= 43);
        return jsonResp(200, {
          access_token: "secret-google-access-token-A",
          refresh_token: "secret-google-refresh-token-A",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy",
        });
      }
      if (form.get("grant_type") === "refresh_token") {
        if (revokeOauth) return jsonResp(400, { error: "invalid_grant" });
        return jsonResp(200, { access_token: "refreshed-google-access-A", expires_in: 3600 });
      }
    }
    if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/revoke") {
      const form = new URLSearchParams(opts.body);
      revokedTokens.push(form.get("token"));
      return jsonResp(200, {});
    }
    if (u.hostname === "www.googleapis.com" && u.pathname === "/calendar/v3/users/me/calendarList") {
      if (revokeOauth) return jsonResp(401, { error: { code: 401 } });
      return jsonResp(200, {
        items: [
          { id: "cedar-frontdesk@example.invalid", summary: "Front Desk", timeZone: "America/Chicago", primary: true, accessRole: "owner" },
          { id: "cedar-hygiene@example.invalid", summary: "Hygiene Bay", timeZone: "America/Chicago", primary: false, accessRole: "writer" },
        ],
      });
    }
    if (u.hostname === "www.googleapis.com" && u.pathname === "/calendar/v3/freeBusy") {
      const reqBody = JSON.parse(opts.body);
      const calId = reqBody.items[0].id;
      if (freeBusyNotFound) {
        return jsonResp(200, { calendars: { [calId]: { busy: [], errors: [{ reason: "notFound" }] } } });
      }
      return jsonResp(200, { calendars: { [calId]: { busy: [] } } });
    }
    throw new Error("unexpected fetch: " + url);
  };

  // Valid GET callback with matching HttpOnly cookie completes token exchange
  const cbOk = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "google", code: "auth-code-1", state: stateA },
    headers: { cookie: `nm_oauth_bind=${cookie.value}` },
  });
  assert.equal(cbOk.code, 302);
  assert.equal(cbOk.headers.location, "/inbox?oauth=authorized&provider=google");
  assert.doesNotMatch(JSON.stringify(cbOk.headers), /secret-google-/);
  assert.equal(cbOk.headers["referrer-policy"], "no-referrer");

  // One-time state replay MUST fail (409)
  const replayCb = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "google", code: "auth-code-1", state: stateA },
    headers: { cookie: `nm_oauth_bind=${cookie.value}` },
  });
  assert.equal(replayCb.code, 409);

  // Stored blob encrypts tokens at rest (zero plaintext token leakage)
  for (const [k, v] of records.entries()) {
    assert.doesNotMatch(v.value, /secret-google-access-token-A|secret-google-refresh-token-A/);
  }

  // Immediately after OAuth consent, business has NOT chosen/verified calendar yet -> connection_state MUST be needs_attention (NOT connected!)
  const afterAuth = await invoke(calendarApi, { method: "GET", key: keyA });
  assert.equal(afterAuth.data.config.connection_state, "needs_attention");
  assert.equal(afterAuth.data.config.connected, false);
  assert.ok(afterAuth.data.config.attention_reasons.includes("select_calendar"));
  assert.doesNotMatch(JSON.stringify(afterAuth.data), /secret-google-/);

  // Retell MUST NOT promise booking while unverified -> honest callback_fallback
  async function callRetell(args) {
    const raw = JSON.stringify({
      name: "schedule_appointment",
      call: { call_id: "c_onb_1", agent_id: "agent_cedar", to_number: "+16015550811", direction: "inbound" },
      args,
    });
    return invoke(retellScheduleApi, {
      method: "POST",
      raw,
      headers: { "x-retell-signature": signRetell(raw, "retell-onboard-secret") },
    });
  }
  const unverifiedAvail = await callRetell({ action: "check_availability", date: "2027-01-11" });
  assert.equal(unverifiedAvail.data.status, "callback_fallback");
  assert.equal(unverifiedAvail.data.booked, false);

  // Owner A discovers writable calendars
  const discA = await invoke(calendarApi, { method: "POST", key: keyA, body: { action: "discover" } });
  assert.equal(discA.code, 200);
  assert.equal(discA.data.calendars.length, 2);
  assert.equal(discA.data.calendars[0].id, "cedar-frontdesk@example.invalid");

  // Tenant B cannot discover Tenant A's calendars (Tenant B is disconnected)
  const discB = await invoke(calendarApi, { method: "POST", key: keyB, body: { action: "discover" } });
  assert.equal(discB.code, 409);

  // Verification fails if calendar returns freeBusy notFound -> stays needs_attention, NEVER displays connected!
  freeBusyNotFound = true;
  const badVerify = await invoke(calendarApi, {
    method: "POST",
    key: keyA,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      timezone: "America/Chicago",
      duration_minutes: 45,
      google: { calendar_id: "cedar-frontdesk@example.invalid" },
      verify: true,
    },
  });
  assert.equal(badVerify.code, 200);
  assert.equal(badVerify.data.verified, false);
  assert.equal(badVerify.data.config.connection_state, "needs_attention");
  assert.equal(badVerify.data.config.connected, false);
  freeBusyNotFound = false;

  // Owner verifies valid calendar + timezone + hours -> NOW transitions to connected!
  const goodVerify = await invoke(calendarApi, {
    method: "POST",
    key: keyA,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      timezone: "America/Chicago",
      duration_minutes: 45,
      business_hours: { mon: [["09:00", "17:00"]] },
      google: { calendar_id: "cedar-frontdesk@example.invalid" },
      verify: true,
    },
  });
  assert.equal(goodVerify.code, 200);
  assert.equal(goodVerify.data.verified, true);
  assert.equal(goodVerify.data.config.connection_state, "connected");
  assert.equal(goodVerify.data.config.connected, true);

  // Now Retell availability check succeeds cleanly
  const verifiedAvail = await callRetell({ action: "check_availability", date: "2027-01-11" });
  assert.equal(verifiedAvail.data.status, "available");
  assert.ok(verifiedAvail.data.slots.length > 0);

  // Simulate revoked OAuth token -> verify detects expiry -> connection_state becomes "expired" and Retell falls back honestly
  revokeOauth = true;
  await invoke(calendarApi, {
    method: "POST",
    key: keyA,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      google: { calendar_id: "cedar-frontdesk@example.invalid", expires_at: "2020-01-01T00:00:00.000Z" },
      verify: true,
    },
  });
  const expiredView = await invoke(calendarApi, { method: "GET", key: keyA });
  assert.equal(expiredView.data.config.connection_state, "expired");
  assert.equal(expiredView.data.config.connected, false);
  const expiredAvail = await callRetell({ action: "check_availability", date: "2027-01-11" });
  assert.equal(expiredAvail.data.status, "callback_fallback");
  assert.equal(expiredAvail.data.reason, "authorization_expired");

  // Disconnect revokes token best-effort, clears credentials, and sets connection_state: "disconnected"
  const discRes = await invoke(calendarApi, { method: "POST", key: keyA, body: { action: "disconnect" } });
  assert.equal(discRes.code, 200);
  assert.equal(discRes.data.config.connection_state, "disconnected");
  assert.equal(discRes.data.config.provider, "none");
  assert.equal(revokedTokens.length, 1);
  assert.equal(revokedTokens[0], "secret-google-refresh-token-A");
});

test("Calendly owner OAuth PKCE onboarding: denied callback, event-type discovery, verification, disconnect, and preview safety", async (t) => {
  setupEnv(t);
  const records = makeMemoryBlob();

  const key = await store.connect(
    { name: "Beacon Legal Intake", owner_email: "beacon@example.invalid", phone_number: "+16015550833" },
    "agent_beacon",
  );

  // Start Calendly OAuth flow
  const start1 = await invoke(oauthApi, {
    method: "POST",
    key,
    body: { action: "start", provider: "calendly" },
  });
  assert.equal(start1.code, 200);
  const url1 = new URL(start1.data.authorize_url);
  assert.equal(url1.origin, "https://auth.calendly.com");
  assert.equal(url1.searchParams.get("code_challenge_method"), "S256");
  const state1 = url1.searchParams.get("state");
  const cookie1 = extractCookie(start1.headers["set-cookie"], "nm_oauth_bind");

  // Failed/denied callback (user clicks Cancel on Calendly consent screen)
  const deniedCb = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "calendly", error: "access_denied", state: state1 },
    headers: { cookie: `nm_oauth_bind=${cookie1.value}` },
  });
  assert.equal(deniedCb.code, 302);
  assert.equal(deniedCb.headers.location, "/inbox?oauth=denied&provider=calendly");
  const afterDenied = await invoke(calendarApi, { method: "GET", key });
  assert.equal(afterDenied.data.config.connection_state, "disconnected");

  // Denied state is consumed and cannot be replayed
  const replayDenied = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "calendly", code: "late-code", state: state1 },
    headers: { cookie: `nm_oauth_bind=${cookie1.value}` },
  });
  assert.equal(replayDenied.code, 409);

  // Start fresh Calendly OAuth consent
  const start2 = await invoke(oauthApi, {
    method: "POST",
    key,
    body: { action: "start", provider: "calendly" },
  });
  const url2 = new URL(start2.data.authorize_url);
  const state2 = url2.searchParams.get("state");
  const cookie2 = extractCookie(start2.headers["set-cookie"], "nm_oauth_bind");

  let calendlyRevoked = false;
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === "auth.calendly.com" && u.pathname === "/oauth/token") {
      const form = new URLSearchParams(opts.body);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.ok(form.get("code_verifier"));
      return jsonResp(200, {
        access_token: "secret-calendly-access-1",
        refresh_token: "secret-calendly-refresh-1",
        expires_in: 7200,
        owner: "https://api.calendly.com/users/USER_BEACON_1",
        organization: "https://api.calendly.com/organizations/ORG_BEACON_1",
      });
    }
    if (u.hostname === "auth.calendly.com" && u.pathname === "/oauth/revoke") {
      calendlyRevoked = true;
      return jsonResp(200, {});
    }
    if (u.hostname === "api.calendly.com" && u.pathname === "/users/me") {
      return jsonResp(200, {
        resource: {
          uri: "https://api.calendly.com/users/USER_BEACON_1",
          current_organization: "https://api.calendly.com/organizations/ORG_BEACON_1",
          timezone: "America/New_York",
        },
      });
    }
    if (u.hostname === "api.calendly.com" && u.pathname === "/event_types") {
      return jsonResp(200, {
        collection: [
          {
            uri: "https://api.calendly.com/event_types/ET_BEACON_30",
            name: "30-Minute Intake Call",
            duration: 30,
            active: true,
          },
        ],
      });
    }
    if (u.hostname === "api.calendly.com" && u.pathname === "/event_type_available_times") {
      return jsonResp(200, {
        collection: [{ status: "available", invitees_remaining: 1, start_time: "2027-01-12T15:00:00Z" }],
      });
    }
    throw new Error("unexpected fetch: " + url);
  };

  // Complete Calendly OAuth callback
  const cb2 = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "calendly", code: "cal-code-2", state: state2 },
    headers: { cookie: `nm_oauth_bind=${cookie2.value}` },
  });
  assert.equal(cb2.code, 302);
  assert.equal(cb2.headers.location, "/inbox?oauth=authorized&provider=calendly");

  // No raw tokens in stored blobs
  for (const [, v] of records.entries()) {
    assert.doesNotMatch(v.value, /secret-calendly-access-1|secret-calendly-refresh-1/);
  }

  // Still needs_attention until event type selected & verified
  const mid = await invoke(calendarApi, { method: "GET", key });
  assert.equal(mid.data.config.connection_state, "needs_attention");
  assert.ok(mid.data.config.attention_reasons.includes("select_event_type"));

  // Discover event types
  const disc = await invoke(calendarApi, { method: "POST", key, body: { action: "discover" } });
  assert.equal(disc.code, 200);
  assert.equal(disc.data.event_types.length, 1);
  assert.equal(disc.data.event_types[0].uri, "https://api.calendly.com/event_types/ET_BEACON_30");

  // Save & verify selected event type -> connected
  const verified = await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "calendly",
      enabled: true,
      timezone: "America/New_York",
      duration_minutes: 30,
      calendly: { event_type_uri: "https://api.calendly.com/event_types/ET_BEACON_30" },
      verify: true,
    },
  });
  assert.equal(verified.code, 200);
  assert.equal(verified.data.verified, true);
  assert.equal(verified.data.config.connection_state, "connected");

  // Disconnect revokes Calendly token and clears credentials
  const disconnected = await invoke(calendarApi, { method: "POST", key, body: { action: "disconnect" } });
  assert.equal(disconnected.code, 200);
  assert.equal(disconnected.data.config.connection_state, "disconnected");
  assert.equal(calendlyRevoked, true);

  // Preview safety on OAuth endpoint
  process.env.VERCEL_ENV = "preview";
  const prevRes = await invoke(oauthApi, { method: "POST", key, body: { action: "start", provider: "google" } });
  assert.equal(prevRes.code, 403);
  assert.equal(prevRes.data.error, "preview_only");
});

test("OAuth failure modes: expired state, token-exchange 500, insufficient Google scopes never mark connected", async (t) => {
  setupEnv(t);
  makeMemoryBlob();
  const oauth = require("../lib/calendar-oauth");
  const key = await store.connect(
    { name: "Northside Vet", owner_email: "vet@example.invalid", phone_number: "+16015550844" },
    "agent_vet",
  );
  const biz = await store.owner(key);

  // 1. Expired state rejected with 400 state_expired
  const past = Date.now() - 20 * 60 * 1000;
  const startedOld = await oauth.startOAuth(biz, key, "google", { nowMs: past });
  const oldState = new URL(startedOld.authorize_url).searchParams.get("state");
  const expRes = await oauth.completeOAuth({
    provider: "google",
    code: "code-expired",
    state: oldState,
    cookieNonce: startedOld.cookie_nonce,
  });
  assert.equal(expRes.ok, false);
  assert.equal(expRes.httpStatus, 400);
  assert.equal(expRes.error, "state_expired");

  // 2. Insufficient Google scopes granted (missing calendar.events) -> rejected 502, stays disconnected
  const start2 = await invoke(oauthApi, { method: "POST", key, body: { action: "start", provider: "google" } });
  const state2 = new URL(start2.data.authorize_url).searchParams.get("state");
  const cookie2 = extractCookie(start2.headers["set-cookie"], "nm_oauth_bind");
  global.fetch = async () =>
    jsonResp(200, {
      access_token: "partial-scope-token",
      expires_in: 3600,
      scope: "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    });
  const badScopeCb = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "google", code: "c2", state: state2 },
    headers: { cookie: `nm_oauth_bind=${cookie2.value}` },
  });
  assert.equal(badScopeCb.code, 302);
  assert.match(badScopeCb.headers.location, /oauth=error.*insufficient_scopes/);
  const viewAfterBadScope = await invoke(calendarApi, { method: "GET", key });
  assert.equal(viewAfterBadScope.data.config.connection_state, "disconnected");

  // 3. Token exchange 500 -> safe redirect to /inbox?oauth=error, stays disconnected
  const start3 = await invoke(oauthApi, { method: "POST", key, body: { action: "start", provider: "calendly" } });
  const state3 = new URL(start3.data.authorize_url).searchParams.get("state");
  const cookie3 = extractCookie(start3.headers["set-cookie"], "nm_oauth_bind");
  global.fetch = async () => jsonResp(500, { error: "server_error" });
  const errCb = await invoke(oauthApi, {
    method: "GET",
    query: { provider: "calendly", code: "c3", state: state3 },
    headers: { cookie: `nm_oauth_bind=${cookie3.value}` },
  });
  assert.equal(errCb.code, 302);
  assert.match(errCb.headers.location, /oauth=error/);
  const viewAfter500 = await invoke(calendarApi, { method: "GET", key });
  assert.equal(viewAfter500.data.config.connection_state, "disconnected");
});

test("Owner onboarding UI preserves accessibility, XSS safety (no innerHTML), no raw token inputs, and sample-mode isolation", () => {
  const fs = require("node:fs");
  const html = fs.readFileSync("src/inbox.html", "utf8");
  const js = fs.readFileSync("src/inbox.js", "utf8");
  assert.match(html, /aria-labelledby="cal-heading"/);
  assert.match(html, /id="cal-badge"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="cal-error"[^>]*role="alert"/);
  assert.match(html, /<fieldset>/);
  assert.match(html, /<legend>/);
  assert.doesNotMatch(html, /access_token|refresh_token|signing_key/i, "owner UI must never collect or expose raw tokens");
  assert.doesNotMatch(js, /\.innerHTML\s*=/, "owner UI must use safe DOM APIs (no innerHTML)");
  assert.match(js, /connection_state:'disconnected'/);
  assert.match(js, /Sample mode: calendar connections, OAuth, and live booking are disabled/);
});
