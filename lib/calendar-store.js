// Per-business private storage for calendar credentials, bookings, idempotency, and webhook routing.
// Credentials are encrypted at rest with AES-256-GCM using NM_CALENDAR_KEY.
const crypto = require("crypto");
const blob = require("./storage-client");
const { sha256 } = require("./core");
const { DEFAULT_HOURS } = require("./tz");

const envPrefix = () => (process.env.VERCEL_ENV === "production" ? "live/" : "preview/");
const PUT_OPT = { access: "private", contentType: "application/json", addRandomSuffix: false };

function encryptionKey() {
  const secret = process.env.NM_CALENDAR_KEY;
  if (!secret || secret.length < 24) throw new Error("calendar_key_not_configured");
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptSecret(obj) {
  const key = encryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    data: encrypted.toString("base64url"),
  };
}

function decryptSecret(envelope) {
  if (!envelope || envelope.v !== 1 || envelope.alg !== "aes-256-gcm") return null;
  const key = encryptionKey();
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8"));
}

async function readJson(relPath) {
  const r = await blob.get(envPrefix() + relPath, { access: "private", useCache: false });
  if (!r) return null;
  if (r.statusCode !== 200) throw new Error("storage_read_failed");
  const data = await new Response(r.stream).json();
  return { data, etag: r.blob?.etag || null };
}

async function writeJson(relPath, data, { allowOverwrite = false, ifMatch = undefined } = {}) {
  await blob.put(envPrefix() + relPath, JSON.stringify(data), {
    ...PUT_OPT,
    allowOverwrite,
    ...(ifMatch ? { ifMatch } : {}),
  });
}

const tz = require("./tz");

function defaultConfig(bizId) {
  return {
    business_id: bizId,
    provider: "none",
    enabled: false,
    oauth_status: "disconnected",
    verified_at: null,
    timezone: "America/Chicago",
    duration_minutes: 60,
    buffer_minutes: 0,
    lead_minutes: 30,
    horizon_days: 14,
    business_hours: { ...DEFAULT_HOURS },
    google: null,
    calendly: null,
    last_sync_at: null,
    last_sync_status: "idle",
    last_sync_error: null,
    updated_at: null,
  };
}

function channelNeedsRenewal(googleCfg, nowMs = Date.now()) {
  if (!googleCfg?.channel_id) return false;
  const exp = googleCfg.watch_expiration ? Date.parse(googleCfg.watch_expiration) : NaN;
  if (!Number.isFinite(exp)) return true;
  return exp - nowMs <= 24 * 3600_000;
}

function hasAnyOpenHours(hours) {
  if (!hours || typeof hours !== "object") return false;
  return Object.values(hours).some((spans) => Array.isArray(spans) && spans.length > 0);
}

// Strict server-side connection state machine: never reports "connected" until verified & healthy.
function computeConnectionState(cfg, bookings = [], nowMs = Date.now()) {
  if (!cfg || !cfg.provider || cfg.provider === "none") {
    return { connection_state: "disconnected", attention_reasons: [], booking_ready: false };
  }
  const hasCreds = Boolean(
    (cfg.provider === "google" && cfg.google?.encrypted_tokens) ||
      (cfg.provider === "calendly" && cfg.calendly?.encrypted_tokens),
  );
  if (!hasCreds) {
    return { connection_state: "disconnected", attention_reasons: [], booking_ready: false };
  }
  if (cfg.oauth_status === "expired" || cfg.last_sync_status === "reauth_required") {
    return {
      connection_state: "expired",
      attention_reasons: ["authorization_expired"],
      booking_ready: false,
    };
  }

  const reasons = [];
  if (cfg.provider === "google") {
    if (!cfg.google?.calendar_id) reasons.push("select_calendar");
    if (!hasAnyOpenHours(cfg.business_hours)) reasons.push("missing_business_hours");
  } else if (cfg.provider === "calendly") {
    if (!cfg.calendly?.event_type_uri) reasons.push("select_event_type");
  }
  if (!tz.isValidTimeZone(cfg.timezone)) reasons.push("invalid_timezone");
  if (!cfg.verified_at) reasons.push("verification_required");
  if (!cfg.enabled) reasons.push("scheduling_paused");

  const bookingReady = reasons.length === 0;

  if (cfg.last_sync_status === "degraded") reasons.push("sync_degraded");
  if (cfg.provider === "google" && channelNeedsRenewal(cfg.google, nowMs)) {
    reasons.push("channel_needs_renewal");
  }
  if (
    Array.isArray(bookings) &&
    bookings.some(
      (b) =>
        b &&
        (b.status === "uncertain" ||
          b.sync_status === "needs_reconciliation" ||
          b.sync_status === "conflict_detected"),
    )
  ) {
    reasons.push("bookings_need_review");
  }

  if (reasons.length > 0) {
    return { connection_state: "needs_attention", attention_reasons: reasons, booking_ready: bookingReady };
  }
  return { connection_state: "connected", attention_reasons: [], booking_ready: true };
}

function redactConfig(cfg, bookings = [], nowMs = Date.now()) {
  if (!cfg) return null;
  const calSubs = Array.isArray(cfg.calendly?.webhook_subscriptions)
    ? cfg.calendly.webhook_subscriptions.map((s) => s.id).filter(Boolean)
    : [];
  const state = computeConnectionState(cfg, bookings, nowMs);
  return {
    provider: cfg.provider || "none",
    enabled: Boolean(cfg.enabled),
    oauth_status: cfg.oauth_status || "disconnected",
    verified_at: cfg.verified_at || null,
    connection_state: state.connection_state,
    attention_reasons: state.attention_reasons,
    booking_ready: state.booking_ready,
    connected: state.connection_state === "connected",
    timezone: cfg.timezone,
    duration_minutes: cfg.duration_minutes,
    buffer_minutes: cfg.buffer_minutes,
    lead_minutes: cfg.lead_minutes,
    horizon_days: cfg.horizon_days,
    business_hours: cfg.business_hours,
    google: cfg.google
      ? {
          calendar_id: cfg.google.calendar_id || null,
          has_refresh_token: Boolean(cfg.google.has_refresh_token),
          channel_configured: Boolean(cfg.google.channel_id && cfg.google.channel_token_sha256),
          channel_id: cfg.google.channel_id || null,
          watch_expiration: cfg.google.watch_expiration || null,
          channel_needs_renewal: channelNeedsRenewal(cfg.google, nowMs),
          has_sync_token: Boolean(cfg.google.sync_token),
        }
      : null,
    calendly: cfg.calendly
      ? {
          event_type_uri: cfg.calendly.event_type_uri || null,
          user_uri: cfg.calendly.user_uri || null,
          organization_uri: cfg.calendly.organization_uri || null,
          location_kind: cfg.calendly.location_kind || null,
          webhook_configured: Boolean(cfg.calendly.webhook_signing_key_enc || calSubs.length),
          webhook_subscription_ids: calSubs,
        }
      : null,
    last_sync_at: cfg.last_sync_at || null,
    last_sync_status: cfg.last_sync_status || "idle",
    last_sync_error: cfg.last_sync_error || null,
    updated_at: cfg.updated_at || null,
  };
}

const configPath = (bizId) => `business/${bizId}/calendar/config.json`;
const bookingFolder = (bizId) => `business/${bizId}/calendar/bookings/`;
const bookingPath = (bizId, bookingId) => `${bookingFolder(bizId)}${bookingId}.json`;
const idemPath = (bizId, key) => `business/${bizId}/calendar/idempotency/${sha256(key)}.json`;
const webhookDedupPath = (bizId, key) => `business/${bizId}/calendar/webhooks/${sha256(key)}.json`;
const googleChannelIndexPath = (channelId) => `calendar/channels/${sha256(channelId)}.json`;
const calendlyUserIndexPath = (uri) => `calendar/calendly-users/${sha256(uri)}.json`;
const calendlySubIndexPath = (subId) => `calendar/calendly-subs/${sha256(subId)}.json`;
const oauthStatePath = (state) => `calendar/oauth-states/${sha256(state)}.json`;

const validBookingId = (id) => typeof id === "string" && /^bk_[a-z0-9_-]{8,80}$/i.test(id);

async function getConfig(bizId) {
  const res = await readJson(configPath(bizId));
  return res ? res.data : defaultConfig(bizId);
}

async function saveConfig(bizId, config) {
  const record = { ...config, business_id: bizId, updated_at: new Date().toISOString() };
  await writeJson(configPath(bizId), record, { allowOverwrite: true });
  return record;
}

async function saveOAuthState(state, record) {
  await writeJson(oauthStatePath(state), { ...record, used: false }, { allowOverwrite: false });
}

async function readOAuthState(state) {
  if (!state || typeof state !== "string") return null;
  return readJson(oauthStatePath(state));
}

async function consumeOAuthState(state, expectedEtag, extra = {}) {
  const rel = oauthStatePath(state);
  const current = await readJson(rel);
  if (!current) return { ok: false, error: "invalid_state" };
  if (current.data.used) return { ok: false, error: "state_already_used" };
  if (expectedEtag && current.etag && current.etag !== expectedEtag) {
    return { ok: false, error: "state_already_used" };
  }
  try {
    await writeJson(
      rel,
      { ...current.data, ...extra, used: true, used_at: new Date().toISOString() },
      { allowOverwrite: true, ifMatch: current.etag || undefined },
    );
    return { ok: true, data: current.data };
  } catch (e) {
    if (e instanceof blob.BlobPreconditionFailedError) {
      return { ok: false, error: "state_already_used" };
    }
    throw e;
  }
}

async function indexGoogleChannel(channelId, biz) {
  if (!channelId) return;
  await writeJson(
    googleChannelIndexPath(channelId),
    { business_id: biz.id, agent: biz.agent, channel_id: channelId, updated_at: new Date().toISOString() },
    { allowOverwrite: true },
  );
}

async function lookupGoogleChannel(channelId) {
  if (!channelId) return null;
  const res = await readJson(googleChannelIndexPath(channelId));
  return res ? res.data : null;
}

async function indexCalendlyRoute(uri, biz) {
  if (!uri) return;
  await writeJson(
    calendlyUserIndexPath(uri),
    { business_id: biz.id, agent: biz.agent, uri, updated_at: new Date().toISOString() },
    { allowOverwrite: true },
  );
}

async function lookupCalendlyRoute(uri) {
  if (!uri) return null;
  const res = await readJson(calendlyUserIndexPath(uri));
  return res ? res.data : null;
}

async function indexCalendlySubscription(subId, biz) {
  if (!subId) return;
  await writeJson(
    calendlySubIndexPath(subId),
    { business_id: biz.id, agent: biz.agent, subscription_id: subId, updated_at: new Date().toISOString() },
    { allowOverwrite: true },
  );
}

async function lookupCalendlySubscription(subId) {
  if (!subId) return null;
  const res = await readJson(calendlySubIndexPath(subId));
  return res ? res.data : null;
}

async function saveBooking(bizId, booking) {
  if (!validBookingId(booking.id)) throw new Error("invalid_booking_id");
  await writeJson(bookingPath(bizId, booking.id), booking, { allowOverwrite: true });
  return booking;
}

async function getBooking(bizId, bookingId) {
  if (!validBookingId(bookingId)) return null;
  const res = await readJson(bookingPath(bizId, bookingId));
  if (!res || res.data.business_id !== bizId) return null;
  return res.data;
}

async function updateBooking(bizId, bookingId, mutate) {
  if (!validBookingId(bookingId)) return null;
  const rel = bookingPath(bizId, bookingId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readJson(rel);
    if (!current || current.data.business_id !== bizId) return null;
    const next = {
      ...current.data,
      ...mutate(current.data),
      business_id: bizId,
      id: bookingId,
      updated_at: new Date().toISOString(),
    };
    try {
      await writeJson(rel, next, { allowOverwrite: true, ifMatch: current.etag || undefined });
      return next;
    } catch (e) {
      if (!(e instanceof blob.BlobPreconditionFailedError) || attempt === 2) throw e;
    }
  }
  return null;
}

async function listBookings(bizId, limit = 100) {
  const p = envPrefix();
  const listed = await blob.list({ prefix: p + bookingFolder(bizId), limit });
  const rows = [];
  for (let i = 0; i < listed.blobs.length; i += 8) {
    const chunk = await Promise.all(
      listed.blobs.slice(i, i + 8).map(async (item) => {
        const res = await readJson(item.pathname.slice(p.length));
        return res && res.data.business_id === bizId ? res.data : null;
      }),
    );
    rows.push(...chunk.filter(Boolean));
  }
  rows.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  return rows;
}

async function readIdempotency(bizId, key) {
  const res = await readJson(idemPath(bizId, key));
  return res ? res.data : null;
}

async function claimIdempotency(bizId, key, initial) {
  const rel = idemPath(bizId, key);
  try {
    await writeJson(rel, { ...initial, created_at: new Date().toISOString() }, { allowOverwrite: false });
    return { claimed: true, record: initial };
  } catch (e) {
    if (e instanceof blob.BlobPreconditionFailedError) {
      const existing = await readJson(rel);
      return { claimed: false, record: existing ? existing.data : null };
    }
    throw e;
  }
}

async function writeIdempotency(bizId, key, record) {
  await writeJson(
    idemPath(bizId, key),
    { ...record, updated_at: new Date().toISOString() },
    { allowOverwrite: true },
  );
}

async function hasWebhookProcessed(bizId, key) {
  const res = await readJson(webhookDedupPath(bizId, key));
  return Boolean(res);
}

async function markWebhookProcessed(bizId, key, meta = {}) {
  const rel = webhookDedupPath(bizId, key);
  try {
    await writeJson(
      rel,
      { ...meta, processed_at: new Date().toISOString() },
      { allowOverwrite: false },
    );
    return true;
  } catch (e) {
    if (e instanceof blob.BlobPreconditionFailedError) return false;
    throw e;
  }
}

const calendarBizIndexPath = (bizId) => `calendar/businesses/${sha256(bizId)}.json`;

async function indexCalendarBusiness(biz) {
  if (!biz || !biz.id) return;
  await writeJson(
    calendarBizIndexPath(biz.id),
    {
      id: biz.id,
      agent: biz.agent || null,
      name: biz.name || null,
      updated_at: new Date().toISOString(),
    },
    { allowOverwrite: true },
  );
}

async function listIndexedCalendarBusinesses(limit = 100) {
  const p = envPrefix();
  const list = await blob.list({ prefix: p + "calendar/businesses/", limit });
  const rows = [];
  for (let i = 0; i < list.blobs.length; i += 8) {
    const batch = await Promise.all(
      list.blobs.slice(i, i + 8).map((item) => readJson(item.pathname.slice(p.length))),
    );
    for (const r of batch) {
      if (r && r.data && r.data.id) rows.push(r.data);
    }
  }
  return rows;
}

async function getBusinessByAgent(agentId) {
  if (!agentId) return null;
  const res = await readJson(`agents/${sha256(agentId)}.json`);
  return res ? res.data : null;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  defaultConfig,
  channelNeedsRenewal,
  computeConnectionState,
  redactConfig,
  validBookingId,
  getConfig,
  saveConfig,
  saveOAuthState,
  readOAuthState,
  consumeOAuthState,
  indexCalendarBusiness,
  listIndexedCalendarBusinesses,
  indexGoogleChannel,
  lookupGoogleChannel,
  indexCalendlyRoute,
  lookupCalendlyRoute,
  indexCalendlySubscription,
  lookupCalendlySubscription,
  saveBooking,
  getBooking,
  updateBooking,
  listBookings,
  readIdempotency,
  claimIdempotency,
  writeIdempotency,
  hasWebhookProcessed,
  markWebhookProcessed,
  getBusinessByAgent,
};
