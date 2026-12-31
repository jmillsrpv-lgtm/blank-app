// Calendly API v2 Scheduling & Webhook adapter following official v2 specs.
const crypto = require("crypto");
const tz = require("./tz");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CALENDLY_URI_RE = /^https:\/\/api\.calendly\.com\/[a-z_]+\/[A-Za-z0-9_-]+$/;

function validCalendlyUri(u) {
  return typeof u === "string" && CALENDLY_URI_RE.test(u.trim());
}

function extractUuid(uri) {
  const m = /\/([A-Za-z0-9_-]+)$/.exec(String(uri || ""));
  return m ? m[1] : null;
}

// Official Calendly-Webhook-Signature format: "t=<unix_seconds>,v1=<hex_hmac_sha256>"
// Signature covers exact raw bytes: HMAC-SHA256(signing_key, "<t>." + rawBytes) with 3-minute (180s) replay tolerance.
function verifyCalendlySignature(rawBody, header, signingKey, nowMs = Date.now()) {
  if (!signingKey || typeof header !== "string") return false;
  const parts = {};
  for (const seg of header.split(",")) {
    const idx = seg.indexOf("=");
    if (idx <= 0) continue;
    parts[seg.slice(0, idx).trim()] = seg.slice(idx + 1).trim();
  }
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || !/^[0-9a-f]{64}$/i.test(v1 || "")) return false;
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - t) > 180) return false;
  const h = crypto.createHmac("sha256", signingKey);
  h.update(`${parts.t}.`, "utf8");
  if (Buffer.isBuffer(rawBody)) h.update(rawBody);
  else h.update(String(rawBody), "utf8");
  const expected = h.digest();
  const actual = Buffer.from(v1.toLowerCase(), "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(expected, actual);
}

async function fetchJson(fetchImpl, url, opts = {}) {
  const r = await fetchImpl(url, {
    ...opts,
    signal: opts.signal || AbortSignal.timeout(4500),
  });
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: r.ok, status: r.status, data };
}

async function ensureAccessToken(tokens, { fetchImpl = global.fetch, nowMs = Date.now() } = {}) {
  if (!tokens) return { ok: false, error: "missing_credentials", reauth: true };
  const expMs = tokens.expires_at ? Date.parse(tokens.expires_at) : 0;
  if (tokens.access_token && (!expMs || expMs - nowMs > 60_000)) {
    return { ok: true, access_token: tokens.access_token, tokens, refreshed: false };
  }
  if (!tokens.refresh_token) {
    return { ok: false, error: "token_expired_no_refresh", reauth: true };
  }
  const clientId = process.env.CALENDLY_CLIENT_ID;
  const clientSecret = process.env.CALENDLY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return { ok: false, error: "calendly_oauth_not_configured", reauth: false };
  }
  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokens.refresh_token,
    }).toString();
    const res = await fetchJson(fetchImpl, "https://auth.calendly.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok || !res.data?.access_token) {
      const revoked = res.status === 400 && res.data?.error === "invalid_grant";
      return { ok: false, error: res.data?.error || `calendly_oauth_${res.status}`, reauth: revoked };
    }
    const nextTokens = {
      ...tokens,
      access_token: res.data.access_token,
      refresh_token: res.data.refresh_token || tokens.refresh_token,
      expires_at: new Date(nowMs + (Number(res.data.expires_in) || 7200) * 1000).toISOString(),
    };
    return { ok: true, access_token: nextTokens.access_token, tokens: nextTokens, refreshed: true };
  } catch {
    return { ok: false, error: "calendly_oauth_network_error", reauth: false };
  }
}

async function checkAvailability(config, tokens, startMs, endMs, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) return { ok: false, uncertain: true, reauth: auth.reauth, error: auth.error };

  const eventType = config.calendly?.event_type_uri;
  if (!validCalendlyUri(eventType)) return { ok: false, uncertain: true, error: "missing_event_type_uri" };

  // Calendly caps available_times window; enforce safe <= 7 days
  const clampedEndMs = Math.min(endMs, startMs + 7 * 86400_000);
  const qs = new URLSearchParams({
    event_type: eventType,
    start_time: new Date(startMs).toISOString(),
    end_time: new Date(clampedEndMs).toISOString(),
  });
  try {
    const res = await fetchJson(
      fetchImpl,
      `https://api.calendly.com/event_type_available_times?${qs.toString()}`,
      { method: "GET", headers: { Authorization: `Bearer ${auth.access_token}` } },
    );
    if (!res.ok) {
      return {
        ok: false,
        uncertain: true,
        error: `calendly_availability_${res.status}`,
        tokens: auth.tokens,
        refreshed: auth.refreshed,
      };
    }
    const durationMs = Math.max(15, Math.min(240, Number(config.duration_minutes) || 30)) * 60000;
    const slots = (res.data?.collection || [])
      .filter((s) => s.status === "available" && (s.invitees_remaining ?? 1) > 0 && Date.parse(s.start_time))
      .map((s) => {
        const st = new Date(Date.parse(s.start_time)).toISOString();
        const en = new Date(Date.parse(s.start_time) + durationMs).toISOString();
        return {
          start_utc: st,
          end_utc: en,
          scheduling_url: s.scheduling_url || null,
          ...tz.formatLocalSlot(st, config.timezone),
        };
      });
    return { ok: true, slots, tokens: auth.tokens, refreshed: auth.refreshed };
  } catch {
    return {
      ok: false,
      uncertain: true,
      error: "calendly_availability_network_error",
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
}

async function createBooking(config, tokens, req, opts = {}) {
  // Calendly Scheduling API (POST /invitees) strictly requires name, valid email, and explicit IANA invitee timezone.
  // Never invent or substitute missing invitee data.
  const missing = [];
  if (!req.caller_name || !req.caller_name.trim()) missing.push("caller_name");
  if (!req.caller_email || !EMAIL_RE.test(req.caller_email.trim())) missing.push("caller_email");
  const inviteeTz = req.caller_timezone;
  if (!inviteeTz || !tz.isValidTimeZone(inviteeTz)) missing.push("caller_timezone");
  if (missing.length) {
    return { ok: false, status: "needs_details", missing };
  }

  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) {
    return { ok: false, status: "uncertain", sync_status: "error", reauth: auth.reauth, error: auth.error };
  }

  const startMs = Date.parse(req.start_utc);
  const dayWin = tz.dayWindowUtc(tz.getZonedParts(new Date(startMs), config.timezone).date, config.timezone, 1);
  // Re-check availability right before booking to avoid stale slots (still not atomic vs external writers)
  const avail = await checkAvailability(config, auth.tokens, dayWin.startMs, dayWin.endMs, {
    ...opts,
    fetchImpl,
  });
  if (!avail.ok) {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: avail.error,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
  const slotOpen = avail.slots.some((s) => Date.parse(s.start_utc) === startMs);
  if (!slotOpen) {
    return {
      ok: false,
      status: "slot_unavailable",
      slots: avail.slots,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }

  const payload = {
    event_type: config.calendly.event_type_uri,
    start_time: new Date(startMs).toISOString().replace(".000Z", "Z"),
    invitee: {
      name: req.caller_name.trim(),
      email: req.caller_email.trim().toLowerCase(),
      timezone: inviteeTz,
    },
  };
  if (config.calendly.location_kind) {
    payload.location = {
      kind: config.calendly.location_kind,
      ...(req.location ? { location: req.location } : {}),
    };
  }

  try {
    const res = await fetchJson(fetchImpl, "https://api.calendly.com/invitees", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (res.ok && res.data?.resource?.uri && res.data?.resource?.event) {
      const r = res.data.resource;
      return {
        ok: true,
        status: "confirmed",
        provider_event_id: extractUuid(r.event),
        provider_event_uri: r.event,
        provider_invitee_uri: r.uri,
        cancel_url: r.cancel_url || null,
        reschedule_url: r.reschedule_url || null,
        tokens: auth.tokens,
        refreshed: auth.refreshed,
      };
    }

    if ([400, 409, 422].includes(res.status)) {
      const fresh = await checkAvailability(config, auth.tokens, dayWin.startMs, dayWin.endMs, {
        ...opts,
        fetchImpl,
      });
      return {
        ok: false,
        status: "slot_unavailable",
        error: res.data?.message || `calendly_rejected_${res.status}`,
        slots: fresh.ok ? fresh.slots : [],
        tokens: auth.tokens,
        refreshed: auth.refreshed,
      };
    }

    // 429 / 5xx -> uncertain outcome; NEVER claim booking succeeded
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: `calendly_create_${res.status}`,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  } catch {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: "calendly_create_network_error",
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
}

async function cancelBooking(config, tokens, booking, reason = "Cancelled by request", opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) {
    return { ok: false, status: "uncertain", sync_status: "error", reauth: auth.reauth, error: auth.error };
  }
  const uuid = extractUuid(booking.provider_event_uri) || booking.provider_event_id;
  if (!uuid) return { ok: false, status: "uncertain", error: "missing_event_uuid" };

  try {
    const res = await fetchJson(
      fetchImpl,
      `https://api.calendly.com/scheduled_events/${encodeURIComponent(uuid)}/cancellation`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: String(reason || "Cancelled").slice(0, 200) }),
      },
    );
    if (res.ok) {
      return { ok: true, status: "cancelled", tokens: auth.tokens, refreshed: auth.refreshed };
    }
    if (res.status === 404) {
      return { ok: true, status: "cancelled_external", tokens: auth.tokens, refreshed: auth.refreshed };
    }
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: `calendly_cancel_${res.status}`,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  } catch {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: "calendly_cancel_network_error",
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
}

// Calendly v2 has no atomic PATCH for invitee time: book the new slot first, then cancel old ONLY after new succeeds.
async function rescheduleBooking(config, tokens, booking, newStartUtc, newEndUtc, opts = {}) {
  const created = await createBooking(
    config,
    tokens,
    {
      business_id: booking.business_id,
      booking_id: booking.id,
      start_utc: newStartUtc,
      end_utc: newEndUtc,
      caller_name: booking.caller_name,
      caller_email: booking.caller_email,
      caller_timezone: booking.caller_timezone || booking.timezone,
    },
    opts,
  );
  if (!created.ok) return created;

  const oldCancel = await cancelBooking(
    config,
    created.tokens || tokens,
    booking,
    "Rescheduled to new slot",
    opts,
  );
  if (!oldCancel.ok) {
    return {
      ok: true,
      status: "rescheduled",
      sync_status: "needs_reconciliation",
      warning: "new_booked_old_cancel_pending",
      previous_provider_event_uri: booking.provider_event_uri,
      provider_event_id: created.provider_event_id,
      provider_event_uri: created.provider_event_uri,
      provider_invitee_uri: created.provider_invitee_uri,
      cancel_url: created.cancel_url,
      reschedule_url: created.reschedule_url,
      tokens: oldCancel.tokens || created.tokens,
      refreshed: Boolean(created.refreshed || oldCancel.refreshed),
    };
  }
  return {
    ok: true,
    status: "rescheduled",
    sync_status: "synced",
    provider_event_id: created.provider_event_id,
    provider_event_uri: created.provider_event_uri,
    provider_invitee_uri: created.provider_invitee_uri,
    cancel_url: created.cancel_url,
    reschedule_url: created.reschedule_url,
    tokens: oldCancel.tokens || created.tokens,
    refreshed: Boolean(created.refreshed || oldCancel.refreshed),
  };
}

async function listScheduledEvents(config, tokens, minStartUtc, maxStartUtc, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) return { ok: false, reauth: auth.reauth, error: auth.error };

  const userUri = config.calendly?.user_uri;
  const orgUri = config.calendly?.organization_uri;
  if (!validCalendlyUri(userUri) && !validCalendlyUri(orgUri)) {
    return { ok: false, error: "missing_calendly_scope_uri", tokens: auth.tokens, refreshed: auth.refreshed };
  }

  const events = [];
  let pageToken = null;
  let pages = 0;
  const maxPages = opts.maxPages || 15;
  while (pages < maxPages) {
    pages++;
    const qs = new URLSearchParams({ count: "100" });
    if (validCalendlyUri(userUri)) qs.set("user", userUri);
    else qs.set("organization", orgUri);
    if (minStartUtc) qs.set("min_start_time", minStartUtc);
    if (maxStartUtc) qs.set("max_start_time", maxStartUtc);
    if (pageToken) qs.set("page_token", pageToken);
    try {
      const res = await fetchJson(
        fetchImpl,
        `https://api.calendly.com/scheduled_events?${qs.toString()}`,
        { method: "GET", headers: { Authorization: `Bearer ${auth.access_token}` } },
      );
      if (!res.ok) {
        return { ok: false, error: `calendly_sync_${res.status}`, tokens: auth.tokens, refreshed: auth.refreshed };
      }
      if (Array.isArray(res.data?.collection)) events.push(...res.data.collection);
      pageToken = res.data?.pagination?.next_page_token || null;
      if (!pageToken) return { ok: true, events, tokens: auth.tokens, refreshed: auth.refreshed };
    } catch {
      return { ok: false, error: "calendly_sync_network_error", tokens: auth.tokens, refreshed: auth.refreshed };
    }
  }
  return { ok: false, error: "calendly_sync_incomplete_pagination", tokens: auth.tokens, refreshed: auth.refreshed };
}

async function verifyUncertainBooking(config, tokens, booking, opts = {}) {
  const startMs = Date.parse(booking.start_utc);
  if (!Number.isFinite(startMs) || !booking.caller_email) return { ok: false, found: false };
  const res = await listScheduledEvents(
    config,
    tokens,
    new Date(startMs - 5 * 60000).toISOString(),
    new Date(startMs + 5 * 60000).toISOString(),
    opts,
  );
  if (!res.ok) return { ok: false, found: false, error: res.error, tokens: res.tokens, refreshed: res.refreshed };
  const match = (res.events || []).find(
    (e) =>
      e.status === "active" &&
      Date.parse(e.start_time) === startMs &&
      e.invitee?.email &&
      e.invitee.email.toLowerCase() === booking.caller_email.toLowerCase(),
  );
  if (!match) return { ok: true, found: false, tokens: res.tokens, refreshed: res.refreshed };
  return {
    ok: true,
    found: true,
    provider_event_uri: match.uri,
    provider_event_id: extractUuid(match.uri),
    provider_invitee_uri: match.invitee?.uri || null,
    tokens: res.tokens,
    refreshed: res.refreshed,
  };
}

async function discoverEventTypes(tokens, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) return { ok: false, reauth: auth.reauth, error: auth.error };
  try {
    const me = await fetchJson(fetchImpl, "https://api.calendly.com/users/me", {
      method: "GET",
      headers: { Authorization: `Bearer ${auth.access_token}` },
    });
    if (me.status === 401) {
      return { ok: false, reauth: true, error: "calendly_unauthorized", tokens: auth.tokens, refreshed: auth.refreshed };
    }
    if (!me.ok || !me.data?.resource?.uri) {
      return { ok: false, error: `calendly_users_me_${me.status}`, tokens: auth.tokens, refreshed: auth.refreshed };
    }
    const userUri = me.data.resource.uri;
    const orgUri = me.data.resource.current_organization || null;
    const userTz = me.data.resource.timezone || null;

    const qs = new URLSearchParams({ user: userUri, active: "true", count: "50" });
    const et = await fetchJson(fetchImpl, `https://api.calendly.com/event_types?${qs.toString()}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${auth.access_token}` },
    });
    if (!et.ok) {
      return { ok: false, error: `calendly_event_types_${et.status}`, tokens: auth.tokens, refreshed: auth.refreshed };
    }
    const eventTypes = (et.data?.collection || [])
      .filter((x) => x && x.uri && x.active !== false)
      .map((x) => ({
        uri: x.uri,
        name: x.name || x.uri,
        duration: Number(x.duration) || 30,
        scheduling_url: x.scheduling_url || null,
      }));
    return {
      ok: true,
      user_uri: userUri,
      organization_uri: orgUri,
      timezone: userTz,
      event_types: eventTypes,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  } catch {
    return { ok: false, error: "calendly_discover_network_error", tokens: auth.tokens, refreshed: auth.refreshed };
  }
}

async function revokeToken(tokens, opts = {}) {
  const token = tokens?.refresh_token || tokens?.access_token;
  if (!token) return { ok: true, skipped: true };
  const clientId = process.env.CALENDLY_CLIENT_ID;
  const clientSecret = process.env.CALENDLY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return { ok: true, skipped: true };
  const fetchImpl = opts.fetchImpl || global.fetch;
  try {
    const res = await fetchJson(fetchImpl, "https://auth.calendly.com/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, token }).toString(),
    });
    return { ok: res.ok || res.status === 400, status: res.status };
  } catch {
    return { ok: false, error: "calendly_revoke_network_error" };
  }
}

module.exports = {
  validCalendlyUri,
  extractUuid,
  verifyCalendlySignature,
  ensureAccessToken,
  discoverEventTypes,
  revokeToken,
  checkAvailability,
  createBooking,
  cancelBooking,
  rescheduleBooking,
  listScheduledEvents,
  verifyUncertainBooking,
};
