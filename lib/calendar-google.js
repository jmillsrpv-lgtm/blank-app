// Google Calendar API v3 adapter following official FreeBusy, Events, and incremental syncToken specs.
const crypto = require("crypto");
const tz = require("./tz");

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

// Deterministic RFC 2938 base32hex event ID (allowed by Google Calendar: [a-v0-9], 5..1024 chars).
function deterministicEventId(businessId, idempotencyKey) {
  const digest = crypto
    .createHash("sha256")
    .update(`${businessId}|${idempotencyKey}`)
    .digest();
  let out = "nm";
  let bits = 0;
  let val = 0;
  for (const byte of digest) {
    val = (val << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32HEX[(val >> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32HEX[(val << (5 - bits)) & 31];
  return out;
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
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return { ok: false, error: "google_oauth_not_configured", reauth: false };
  }
  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokens.refresh_token,
    }).toString();
    const res = await fetchJson(fetchImpl, "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok || !res.data?.access_token) {
      const revoked = res.status === 400 && res.data?.error === "invalid_grant";
      return { ok: false, error: res.data?.error || `oauth_${res.status}`, reauth: revoked };
    }
    const nextTokens = {
      ...tokens,
      access_token: res.data.access_token,
      expires_at: new Date(nowMs + (Number(res.data.expires_in) || 3600) * 1000).toISOString(),
    };
    return { ok: true, access_token: nextTokens.access_token, tokens: nextTokens, refreshed: true };
  } catch {
    return { ok: false, error: "oauth_network_error", reauth: false };
  }
}

async function queryFreeBusy(calendarId, timeZone, startMs, endMs, accessToken, fetchImpl = global.fetch) {
  try {
    const res = await fetchJson(fetchImpl, "https://www.googleapis.com/calendar/v3/freeBusy", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        timeMin: new Date(startMs).toISOString(),
        timeMax: new Date(endMs).toISOString(),
        timeZone,
        items: [{ id: calendarId }],
      }),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `freebusy_http_${res.status}` };
    }
    const cal = res.data?.calendars?.[calendarId];
    if (!cal) return { ok: false, error: "calendar_missing_in_freebusy" };
    // Official Google Calendar rule: errors[] alongside empty busy[] means UNKNOWN, never free.
    if (Array.isArray(cal.errors) && cal.errors.length > 0) {
      return {
        ok: false,
        error: "calendar_freebusy_error",
        details: cal.errors.map((e) => e.reason || "unknown"),
      };
    }
    return { ok: true, busy: Array.isArray(cal.busy) ? cal.busy : [] };
  } catch {
    return { ok: false, error: "freebusy_network_error" };
  }
}

async function checkAvailability(config, tokens, startMs, endMs, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) return { ok: false, uncertain: true, reauth: auth.reauth, error: auth.error };

  const calId = config.google?.calendar_id;
  if (!calId) return { ok: false, uncertain: true, error: "missing_calendar_id" };

  const fb = await queryFreeBusy(calId, config.timezone, startMs, endMs, auth.access_token, fetchImpl);
  if (!fb.ok) {
    return {
      ok: false,
      uncertain: true,
      error: fb.error,
      details: fb.details,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
  const slots = tz.generateBusinessSlots(config, startMs, endMs, fb.busy, opts.nowMs);
  return {
    ok: true,
    slots,
    busy: fb.busy,
    tokens: auth.tokens,
    refreshed: auth.refreshed,
  };
}

async function createBooking(config, tokens, req, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) {
    return { ok: false, status: "uncertain", sync_status: "error", reauth: auth.reauth, error: auth.error };
  }
  const calId = config.google?.calendar_id;
  const startMs = Date.parse(req.start_utc);
  const endMs = Date.parse(req.end_utc);

  // Re-check availability right before write to catch stale slots
  const dayWin = tz.dayWindowUtc(tz.getZonedParts(new Date(startMs), config.timezone).date, config.timezone, 1);
  const fb = await queryFreeBusy(calId, config.timezone, dayWin.startMs, dayWin.endMs, auth.access_token, fetchImpl);
  if (!fb.ok) {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: fb.error,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
  const merged = tz.mergeBusyIntervals(fb.busy);
  const bufferMs = Math.max(0, Number(config.buffer_minutes) || 0) * 60000;
  if (tz.overlapsBusy(startMs - bufferMs, endMs + bufferMs, merged)) {
    const refreshedSlots = tz.generateBusinessSlots(config, dayWin.startMs, dayWin.endMs, fb.busy, opts.nowMs);
    return {
      ok: false,
      status: "slot_unavailable",
      slots: refreshedSlots,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }

  const eventId = deterministicEventId(req.business_id, req.idempotency_key);
  const eventBody = {
    id: eventId,
    summary: `${req.business_name || "Appointment"} — ${req.caller_name || "Caller"}`,
    description: [
      req.service_note ? `Need: ${req.service_note}` : null,
      req.caller_phone ? `Phone: ${req.caller_phone}` : null,
      req.caller_email ? `Email: ${req.caller_email}` : null,
      `Booking ID: ${req.booking_id}`,
    ]
      .filter(Boolean)
      .join("\n"),
    start: { dateTime: tz.formatLocalIsoWithOffset(new Date(startMs), config.timezone), timeZone: config.timezone },
    end: { dateTime: tz.formatLocalIsoWithOffset(new Date(endMs), config.timezone), timeZone: config.timezone },
    extendedProperties: {
      private: {
        nm_business_id: req.business_id,
        nm_booking_id: req.booking_id,
        nm_call_id: req.call_id || "",
      },
    },
  };
  if (req.caller_email) {
    eventBody.attendees = [{ email: req.caller_email, displayName: req.caller_name || undefined }];
  }

  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events?sendUpdates=none`;
  try {
    const res = await fetchJson(fetchImpl, url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(eventBody),
    });

    if (res.ok && res.data?.id) {
      return {
        ok: true,
        status: "confirmed",
        provider_event_id: res.data.id,
        html_link: res.data.htmlLink || null,
        tokens: auth.tokens,
        refreshed: auth.refreshed,
      };
    }

    // 409 Conflict on deterministic event ID -> inspect existing event to recover idempotently
    if (res.status === 409) {
      const check = await fetchJson(
        fetchImpl,
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`,
        { method: "GET", headers: { Authorization: `Bearer ${auth.access_token}` } },
      );
      if (
        check.ok &&
        check.data?.id === eventId &&
        check.data?.status !== "cancelled" &&
        check.data?.extendedProperties?.private?.nm_business_id === req.business_id
      ) {
        return {
          ok: true,
          status: "confirmed",
          recovered: true,
          provider_event_id: check.data.id,
          html_link: check.data.htmlLink || null,
          tokens: auth.tokens,
          refreshed: auth.refreshed,
        };
      }
    }

    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: `google_insert_${res.status}`,
      provider_event_id: eventId,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  } catch {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: "google_insert_network_error",
      provider_event_id: eventId,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
}

async function rescheduleBooking(config, tokens, booking, newStartUtc, newEndUtc, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) {
    return { ok: false, status: "uncertain", sync_status: "error", reauth: auth.reauth, error: auth.error };
  }
  const calId = config.google?.calendar_id;
  const startMs = Date.parse(newStartUtc);
  const endMs = Date.parse(newEndUtc);
  const dayWin = tz.dayWindowUtc(tz.getZonedParts(new Date(startMs), config.timezone).date, config.timezone, 1);

  const fb = await queryFreeBusy(calId, config.timezone, dayWin.startMs, dayWin.endMs, auth.access_token, fetchImpl);
  if (!fb.ok) {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: fb.error,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
  // Exclude only the booking's own current busy span when checking the new target time
  const oldStartMs = Date.parse(booking.start_utc);
  const oldEndMs = Date.parse(booking.end_utc);
  const otherBusy = fb.busy.filter(
    (b) => !(Date.parse(b.start) === oldStartMs && Date.parse(b.end) === oldEndMs),
  );
  const merged = tz.mergeBusyIntervals(otherBusy);
  const bufferMs = Math.max(0, Number(config.buffer_minutes) || 0) * 60000;
  if (tz.overlapsBusy(startMs - bufferMs, endMs + bufferMs, merged)) {
    const refreshedSlots = tz.generateBusinessSlots(config, dayWin.startMs, dayWin.endMs, otherBusy, opts.nowMs);
    return {
      ok: false,
      status: "slot_unavailable",
      slots: refreshedSlots,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }

  try {
    const res = await fetchJson(
      fetchImpl,
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(booking.provider_event_id)}?sendUpdates=none`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${auth.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          start: { dateTime: tz.formatLocalIsoWithOffset(new Date(startMs), config.timezone), timeZone: config.timezone },
          end: { dateTime: tz.formatLocalIsoWithOffset(new Date(endMs), config.timezone), timeZone: config.timezone },
        }),
      },
    );
    if (res.ok && res.data?.id) {
      return {
        ok: true,
        status: "rescheduled",
        provider_event_id: res.data.id,
        tokens: auth.tokens,
        refreshed: auth.refreshed,
      };
    }
    if (res.status === 404 || res.status === 410) {
      return {
        ok: false,
        status: "cancelled_external",
        error: "event_missing_externally",
        tokens: auth.tokens,
        refreshed: auth.refreshed,
      };
    }
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: `google_patch_${res.status}`,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  } catch {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: "google_patch_network_error",
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
}

async function cancelBooking(config, tokens, booking, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) {
    return { ok: false, status: "uncertain", sync_status: "error", reauth: auth.reauth, error: auth.error };
  }
  const calId = config.google?.calendar_id;
  try {
    const res = await fetchJson(
      fetchImpl,
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(booking.provider_event_id)}?sendUpdates=none`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${auth.access_token}` },
      },
    );
    if (res.ok || res.status === 204) {
      return { ok: true, status: "cancelled", tokens: auth.tokens, refreshed: auth.refreshed };
    }
    if (res.status === 404 || res.status === 410) {
      return { ok: true, status: "cancelled_external", tokens: auth.tokens, refreshed: auth.refreshed };
    }
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: `google_delete_${res.status}`,
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  } catch {
    return {
      ok: false,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      error: "google_delete_network_error",
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
}

// Incremental sync via syncToken with automatic 410 Gone full-resync recovery.
async function listChanges(config, tokens, opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const auth = await ensureAccessToken(tokens, opts);
  if (!auth.ok) {
    return { ok: false, reauth: auth.reauth, error: auth.error };
  }
  const calId = config.google?.calendar_id;
  const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`;

  async function pullAll(useSyncToken) {
    const items = [];
    let pageToken = null;
    let nextSyncToken = null;
    let pages = 0;
    while (pages < 20) {
      pages++;
      const qs = new URLSearchParams();
      if (useSyncToken) {
        // Official Google Calendar constraint: do NOT pass timeMin/timeMax/orderBy/showDeleted=false with syncToken
        qs.set("syncToken", useSyncToken);
      } else {
        qs.set("showDeleted", "true");
        qs.set("singleEvents", "false");
      }
      if (pageToken) qs.set("pageToken", pageToken);
      const res = await fetchJson(fetchImpl, `${baseUrl}?${qs.toString()}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${auth.access_token}` },
      });
      if (res.status === 410) return { gone: true };
      if (!res.ok) return { error: `google_sync_${res.status}` };
      if (Array.isArray(res.data?.items)) items.push(...res.data.items);
      pageToken = res.data?.nextPageToken || null;
      if (!pageToken) {
        nextSyncToken = res.data?.nextSyncToken || null;
        break;
      }
    }
    return { items, nextSyncToken };
  }

  let recoveredFrom410 = false;
  let result = await pullAll(config.google?.sync_token || null);
  if (result.gone) {
    recoveredFrom410 = true;
    result = await pullAll(null);
  }
  if (result.error || result.gone) {
    return {
      ok: false,
      error: result.error || "google_sync_410_repeat",
      tokens: auth.tokens,
      refreshed: auth.refreshed,
    };
  }
  return {
    ok: true,
    items: result.items,
    next_sync_token: result.nextSyncToken,
    recovered_from_410: recoveredFrom410,
    tokens: auth.tokens,
    refreshed: auth.refreshed,
  };
}

module.exports = {
  deterministicEventId,
  ensureAccessToken,
  queryFreeBusy,
  checkAvailability,
  createBooking,
  rescheduleBooking,
  cancelBooking,
  listChanges,
};
