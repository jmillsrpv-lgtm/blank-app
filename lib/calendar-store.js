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

function defaultConfig(bizId) {
  return {
    business_id: bizId,
    provider: "none",
    enabled: false,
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

function redactConfig(cfg, nowMs = Date.now()) {
  if (!cfg) return null;
  const calSubs = Array.isArray(cfg.calendly?.webhook_subscriptions)
    ? cfg.calendly.webhook_subscriptions.map((s) => s.id).filter(Boolean)
    : [];
  return {
    provider: cfg.provider || "none",
    enabled: Boolean(cfg.enabled),
    connected: Boolean(
      (cfg.provider === "google" && cfg.google?.calendar_id && cfg.google?.encrypted_tokens) ||
        (cfg.provider === "calendly" && cfg.calendly?.event_type_uri && cfg.calendly?.encrypted_tokens),
    ),
    timezone: cfg.timezone,
    duration_minutes: cfg.duration_minutes,
    buffer_minutes: cfg.buffer_minutes,
    lead_minutes: cfg.lead_minutes,
    horizon_days: cfg.horizon_days,
    business_hours: cfg.business_hours,
    google: cfg.google
      ? {
          calendar_id: cfg.google.calendar_id,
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
          event_type_uri: cfg.calendly.event_type_uri,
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
  redactConfig,
  validBookingId,
  getConfig,
  saveConfig,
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
