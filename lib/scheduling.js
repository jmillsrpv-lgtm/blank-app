// Unified per-business appointment booking and synchronization orchestrator (Google Calendar & Calendly).
const crypto = require("crypto");
const { clean, sha256, safeEqual } = require("./core");
const tz = require("./tz");
const cstore = require("./calendar-store");
const google = require("./calendar-google");
const calendly = require("./calendar-calendly");

const EXTERNAL_DISCLAIMER =
  "Confirmed against provider response at booking time; free/busy plus create is not atomic against external calendar writers and concurrent edits are reconciled by sync.";

function makeBookingId() {
  return "bk_" + crypto.randomBytes(10).toString("hex");
}

function makeConfirmationCode() {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

function providerTokens(config) {
  if (config.provider === "google" && config.google?.encrypted_tokens) {
    return cstore.decryptSecret(config.google.encrypted_tokens);
  }
  if (config.provider === "calendly" && config.calendly?.encrypted_tokens) {
    return cstore.decryptSecret(config.calendly.encrypted_tokens);
  }
  return null;
}

async function persistRefreshedTokens(bizId, config, result) {
  if (!result || !result.refreshed || !result.tokens) return config;
  const enc = cstore.encryptSecret(result.tokens);
  const next = { ...config };
  if (config.provider === "google" && next.google) {
    next.google = {
      ...next.google,
      encrypted_tokens: enc,
      has_refresh_token: Boolean(result.tokens.refresh_token),
    };
  } else if (config.provider === "calendly" && next.calendly) {
    next.calendly = { ...next.calendly, encrypted_tokens: enc };
  }
  return cstore.saveConfig(bizId, next);
}

async function markSyncStatus(bizId, config, status, error = null, extraGoogle = null) {
  const next = {
    ...config,
    last_sync_at: new Date().toISOString(),
    last_sync_status: status,
    last_sync_error: error,
    ...(status === "reauth_required" ? { oauth_status: "expired", verified_at: null } : {}),
    ...(extraGoogle && config.google ? { google: { ...config.google, ...extraGoogle } } : {}),
  };
  return cstore.saveConfig(bizId, next);
}

async function configureBusiness(biz, input, opts = {}) {
  const existing = await cstore.getConfig(biz.id);
  const provider = clean(input.provider ?? existing.provider ?? "none", 20).toLowerCase();
  if (!["none", "google", "calendly"].includes(provider)) {
    return { ok: false, status: 422, error: "Unsupported calendar provider." };
  }
  const timezone = clean(input.timezone ?? existing.timezone ?? "America/Chicago", 80);
  if (!tz.isValidTimeZone(timezone)) {
    return { ok: false, status: 422, error: "Invalid IANA time zone." };
  }
  const duration = Math.max(15, Math.min(240, parseInt(input.duration_minutes ?? existing.duration_minutes ?? 60, 10) || 60));
  const buffer = Math.max(0, Math.min(120, parseInt(input.buffer_minutes ?? existing.buffer_minutes ?? 0, 10) || 0));
  const lead = Math.max(0, Math.min(1440, parseInt(input.lead_minutes ?? existing.lead_minutes ?? 30, 10) || 0));
  const horizon = Math.max(1, Math.min(30, parseInt(input.horizon_days ?? existing.horizon_days ?? 14, 10) || 14));
  const hours = input.business_hours ? tz.normalizeBusinessHours(input.business_hours) : existing.business_hours;

  const next = {
    ...existing,
    provider,
    enabled: input.enabled === undefined ? existing.enabled : Boolean(input.enabled),
    timezone,
    duration_minutes: duration,
    buffer_minutes: buffer,
    lead_minutes: lead,
    horizon_days: horizon,
    business_hours: hours,
    // Reset verified_at on any configuration change until verified against provider!
    verified_at: null,
  };

  if (provider === "google") {
    const g = input.google || {};
    const calId = clean(g.calendar_id ?? existing.google?.calendar_id, 256);
    if (!calId) return { ok: false, status: 422, error: "Google calendar_id is required." };

    let encryptedTokens = existing.google?.encrypted_tokens || null;
    let hasRefresh = Boolean(existing.google?.has_refresh_token);
    if (g.access_token || g.refresh_token || g.expires_at) {
      const prior = encryptedTokens ? cstore.decryptSecret(encryptedTokens) : {};
      const merged = {
        access_token: clean(g.access_token || prior.access_token, 4096),
        refresh_token: clean(g.refresh_token || prior.refresh_token, 4096),
        expires_at: g.expires_at ? String(g.expires_at) : prior.expires_at || null,
      };
      if (!merged.access_token && !merged.refresh_token) {
        return { ok: false, status: 422, error: "Google credentials are required." };
      }
      encryptedTokens = cstore.encryptSecret(merged);
      hasRefresh = Boolean(merged.refresh_token);
    }
    if (!encryptedTokens) return { ok: false, status: 422, error: "Google credentials are required." };

    const channelId = clean(g.channel_id ?? existing.google?.channel_id, 128) || null;
    const resourceId = clean(g.resource_id ?? existing.google?.resource_id, 128) || null;
    const watchExpiration = g.watch_expiration ? String(g.watch_expiration) : existing.google?.watch_expiration || null;
    let channelTokenSha = existing.google?.channel_token_sha256 || null;
    if (g.channel_token) {
      if (String(g.channel_token).length < 16) {
        return { ok: false, status: 422, error: "Google channel_token must be at least 16 characters." };
      }
      channelTokenSha = sha256(String(g.channel_token));
    }

    next.oauth_status = existing.oauth_status === "expired" && !(g.access_token || g.refresh_token)
      ? "expired"
      : "authorized";
    next.google = {
      calendar_id: calId,
      encrypted_tokens: encryptedTokens,
      has_refresh_token: hasRefresh,
      sync_token: g.reset_sync ? null : existing.google?.sync_token || null,
      channel_id: channelId,
      resource_id: resourceId,
      watch_expiration: watchExpiration,
      channel_token_sha256: channelTokenSha,
    };
    if (channelId) await cstore.indexGoogleChannel(channelId, biz);
  } else if (provider === "calendly") {
    const c = input.calendly || {};
    const eventTypeUri = clean(c.event_type_uri ?? existing.calendly?.event_type_uri, 256);
    if (!calendly.validCalendlyUri(eventTypeUri)) {
      return { ok: false, status: 422, error: "Valid Calendly event_type_uri is required." };
    }
    const userUri = clean(c.user_uri ?? existing.calendly?.user_uri, 256) || null;
    const orgUri = clean(c.organization_uri ?? existing.calendly?.organization_uri, 256) || null;
    if (userUri && !calendly.validCalendlyUri(userUri)) {
      return { ok: false, status: 422, error: "Invalid Calendly user_uri." };
    }
    if (orgUri && !calendly.validCalendlyUri(orgUri)) {
      return { ok: false, status: 422, error: "Invalid Calendly organization_uri." };
    }

    let encryptedTokens = existing.calendly?.encrypted_tokens || null;
    if (c.access_token || c.refresh_token || c.expires_at) {
      const prior = encryptedTokens ? cstore.decryptSecret(encryptedTokens) : {};
      const merged = {
        access_token: clean(c.access_token || prior.access_token, 4096),
        refresh_token: clean(c.refresh_token || prior.refresh_token, 4096),
        expires_at: c.expires_at ? String(c.expires_at) : prior.expires_at || null,
      };
      if (!merged.access_token && !merged.refresh_token) {
        return { ok: false, status: 422, error: "Calendly credentials are required." };
      }
      encryptedTokens = cstore.encryptSecret(merged);
    }
    if (!encryptedTokens) return { ok: false, status: 422, error: "Calendly credentials are required." };

    let signingEnc = existing.calendly?.webhook_signing_key_enc || null;
    if (c.webhook_signing_key) {
      if (String(c.webhook_signing_key).length < 16) {
        return { ok: false, status: 422, error: "Calendly webhook_signing_key must be at least 16 characters." };
      }
      signingEnc = cstore.encryptSecret({ signing_key: String(c.webhook_signing_key) });
    }

    let subs = Array.isArray(existing.calendly?.webhook_subscriptions)
      ? existing.calendly.webhook_subscriptions
      : [];
    if (Array.isArray(c.webhook_subscriptions)) {
      subs = [];
      for (const item of c.webhook_subscriptions.slice(0, 10)) {
        const sid = clean(item?.id, 80);
        const skey = String(item?.signing_key || "");
        if (!sid || skey.length < 16) {
          return { ok: false, status: 422, error: "Each webhook subscription requires id and 16+ char signing_key." };
        }
        subs.push({
          id: sid,
          target_uri: clean(item?.target_uri, 256) || null,
          signing_key_enc: cstore.encryptSecret({ signing_key: skey }),
        });
        await cstore.indexCalendlySubscription(sid, biz);
      }
    }

    next.oauth_status = existing.oauth_status === "expired" && !(c.access_token || c.refresh_token)
      ? "expired"
      : "authorized";
    next.calendly = {
      event_type_uri: eventTypeUri,
      user_uri: userUri,
      organization_uri: orgUri,
      location_kind: clean(c.location_kind ?? existing.calendly?.location_kind, 60) || null,
      encrypted_tokens: encryptedTokens,
      webhook_signing_key_enc: signingEnc,
      webhook_subscriptions: subs,
    };
    if (userUri) await cstore.indexCalendlyRoute(userUri, biz);
    if (orgUri) await cstore.indexCalendlyRoute(orgUri, biz);
  } else {
    next.enabled = false;
    next.oauth_status = "disconnected";
  }

  const saved = await cstore.saveConfig(biz.id, next);
  if (provider !== "none") {
    await cstore.indexCalendarBusiness(biz);
  }
  if (input.verify === true && provider !== "none") {
    return verifyBusinessConnection(biz, opts);
  }
  const bookings = await cstore.listBookings(biz.id, 100);
  return { ok: true, verified: false, config: cstore.redactConfig(saved, bookings) };
}

async function discoverBusinessResources(biz, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  if (!config || config.provider === "none") {
    return { ok: false, httpStatus: 409, error: "provider_not_connected" };
  }
  const tokens = providerTokens(config);
  if (!tokens) return { ok: false, httpStatus: 409, error: "missing_credentials" };

  if (config.provider === "google") {
    const res = await google.listCalendars(tokens, opts);
    config = await persistRefreshedTokens(biz.id, config, res);
    if (!res.ok) {
      if (res.reauth) config = await markSyncStatus(biz.id, config, "reauth_required", res.error);
      return {
        ok: false,
        httpStatus: res.reauth ? 401 : 503,
        error: res.error,
        config: cstore.redactConfig(config),
      };
    }
    return { ok: true, provider: "google", calendars: res.calendars, config: cstore.redactConfig(config) };
  }

  if (config.provider === "calendly") {
    const res = await calendly.discoverEventTypes(tokens, opts);
    config = await persistRefreshedTokens(biz.id, config, res);
    if (!res.ok) {
      if (res.reauth) config = await markSyncStatus(biz.id, config, "reauth_required", res.error);
      return {
        ok: false,
        httpStatus: res.reauth ? 401 : 503,
        error: res.error,
        config: cstore.redactConfig(config),
      };
    }
    // Persist discovered user/org URIs for webhook routing & sync
    if (res.user_uri || res.organization_uri) {
      const next = {
        ...config,
        calendly: {
          ...config.calendly,
          user_uri: res.user_uri || config.calendly.user_uri || null,
          organization_uri: res.organization_uri || config.calendly.organization_uri || null,
        },
      };
      if (next.calendly.user_uri) await cstore.indexCalendlyRoute(next.calendly.user_uri, biz);
      if (next.calendly.organization_uri) await cstore.indexCalendlyRoute(next.calendly.organization_uri, biz);
      config = await cstore.saveConfig(biz.id, next);
    }
    return {
      ok: true,
      provider: "calendly",
      user_uri: res.user_uri,
      organization_uri: res.organization_uri,
      timezone: res.timezone,
      event_types: res.event_types,
      config: cstore.redactConfig(config),
    };
  }
  return { ok: false, httpStatus: 409, error: "provider_not_connected" };
}

// Verify selected calendar / event type + settings against the provider before allowing "connected" state or live booking.
async function verifyBusinessConnection(biz, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  const bookings = await cstore.listBookings(biz.id, 100);
  if (!config || config.provider === "none") {
    return { ok: true, verified: false, error: "provider_not_connected", config: cstore.redactConfig(config, bookings) };
  }
  const tokens = providerTokens(config);
  if (!tokens) {
    return { ok: true, verified: false, error: "missing_credentials", config: cstore.redactConfig(config, bookings) };
  }

  const nowMs = opts.nowMs || Date.now();
  const startMs = nowMs + 60_000;
  const endMs = nowMs + 24 * 3600_000;
  const adapter = config.provider === "google" ? google : calendly;
  const check = await adapter.checkAvailability(config, tokens, startMs, endMs, { ...opts, nowMs });
  config = await persistRefreshedTokens(biz.id, config, check);

  if (!check.ok) {
    const failed = await markSyncStatus(
      biz.id,
      { ...config, verified_at: null, oauth_status: check.reauth ? "expired" : config.oauth_status },
      check.reauth ? "reauth_required" : "degraded",
      check.error || "verification_failed",
    );
    return {
      ok: true,
      verified: false,
      error: check.error || "verification_failed",
      config: cstore.redactConfig(failed, bookings, nowMs),
    };
  }

  const verifiedAt = new Date(nowMs).toISOString();
  const saved = await cstore.saveConfig(biz.id, {
    ...config,
    oauth_status: "verified",
    verified_at: verifiedAt,
    last_sync_status: "ok",
    last_sync_error: null,
  });
  return {
    ok: true,
    verified: true,
    verified_at: verifiedAt,
    config: cstore.redactConfig(saved, bookings, nowMs),
  };
}

async function disconnectBusiness(biz, opts = {}) {
  const existing = await cstore.getConfig(biz.id);
  const tokens = providerTokens(existing);

  // Best-effort provider token revocation and Google watch channel stop
  if (tokens) {
    if (existing.provider === "google") {
      if (existing.google?.channel_id && existing.google?.resource_id) {
        await google.stopChannel(tokens, existing.google.channel_id, existing.google.resource_id, opts).catch(() => {});
      }
      await google.revokeToken(tokens, opts).catch(() => {});
    } else if (existing.provider === "calendly") {
      await calendly.revokeToken(tokens, opts).catch(() => {});
    }
  }

  const next = {
    ...existing,
    provider: "none",
    enabled: false,
    oauth_status: "disconnected",
    verified_at: null,
    google: null,
    calendly: null,
    last_sync_status: "idle",
    last_sync_error: null,
  };
  const saved = await cstore.saveConfig(biz.id, next);
  const bookings = await cstore.listBookings(biz.id, 100);
  return { ok: true, config: cstore.redactConfig(saved, bookings) };
}

// Renew Google Calendar push notification channel: register & persist new channel BEFORE stopping old channel.
async function renewGoogleChannel(biz, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  if (config.provider !== "google" || !config.enabled) {
    return { ok: false, httpStatus: 409, error: "google_calendar_not_enabled" };
  }
  const tokens = providerTokens(config);
  if (!tokens) return { ok: false, httpStatus: 503, error: "missing_credentials" };

  const base = process.env.NM_PUBLIC_URL;
  if (!base || !/^https:\/\/[a-z0-9.-]+/i.test(base)) {
    return { ok: false, httpStatus: 503, error: "public_url_not_configured" };
  }
  const address = new URL(base).origin + "/api/calendar-webhook?provider=google";
  const prevChannelId = config.google?.channel_id || null;
  const prevResourceId = config.google?.resource_id || null;
  const newChannelId = "nmch-" + crypto.randomBytes(12).toString("hex");
  const newChannelToken = crypto.randomBytes(24).toString("base64url");

  const watchRes = await google.watchCalendar(
    config,
    tokens,
    { address, channelId: newChannelId, channelToken: newChannelToken },
    opts,
  );
  config = await persistRefreshedTokens(biz.id, config, watchRes);
  if (!watchRes.ok) {
    if (watchRes.reauth) await markSyncStatus(biz.id, config, "reauth_required", watchRes.error);
    return { ok: false, httpStatus: 503, error: watchRes.error };
  }

  const updated = {
    ...config,
    google: {
      ...config.google,
      channel_id: watchRes.channel_id,
      resource_id: watchRes.resource_id,
      watch_expiration: watchRes.watch_expiration,
      channel_token_sha256: sha256(newChannelToken),
    },
  };
  await cstore.indexGoogleChannel(watchRes.channel_id, biz);
  const saved = await cstore.saveConfig(biz.id, updated);

  // Stop previous channel ONLY after the replacement channel is live & persisted
  let stoppedPrevious = false;
  if (prevChannelId && prevResourceId && prevChannelId !== watchRes.channel_id) {
    const stopRes = await google.stopChannel(watchRes.tokens || tokens, prevChannelId, prevResourceId, opts);
    stoppedPrevious = Boolean(stopRes.ok);
  }

  return {
    ok: true,
    channel_id: watchRes.channel_id,
    watch_expiration: watchRes.watch_expiration,
    stopped_previous: stoppedPrevious,
    config: cstore.redactConfig(saved),
  };
}

function bookingGateFallback(config) {
  const state = cstore.computeConnectionState(config, []);
  if (state.connection_state === "disconnected") {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: "calendar_not_connected",
      message: "Live calendar scheduling is not connected. Offer a callback follow-up.",
    };
  }
  if (state.connection_state === "expired") {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: "authorization_expired",
      message: "Calendar authorization has expired. Offer a callback follow-up and do not promise a booked slot.",
    };
  }
  if (!state.booking_ready) {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: config.enabled ? "connection_not_verified" : "scheduling_not_enabled",
      attention_reasons: state.attention_reasons,
      message: "Calendar connection and settings are not verified yet. Offer a callback follow-up and do not promise a booked slot.",
    };
  }
  return null;
}

async function checkAvailability(biz, args = {}, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  const blocked = bookingGateFallback(config);
  if (blocked) return blocked;
  const tokens = providerTokens(config);
  if (!tokens) {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: "calendar_not_connected",
      message: "Calendar credentials are missing. Offer a callback follow-up.",
    };
  }

  const days = Math.max(1, Math.min(7, parseInt(args.days, 10) || 1));
  const nowMs = opts.nowMs || Date.now();
  const dateStr = args.date ? clean(args.date, 10) : tz.getZonedParts(new Date(nowMs), config.timezone).date;
  const win = tz.dayWindowUtc(dateStr, config.timezone, days);
  if (!win) {
    return {
      ok: true,
      booked: false,
      status: "needs_details",
      missing: ["date"],
      message: "Ask the caller for a valid YYYY-MM-DD date.",
    };
  }

  const adapter = config.provider === "google" ? google : calendly;
  const res = await adapter.checkAvailability(config, tokens, win.startMs, win.endMs, { ...opts, nowMs });
  config = await persistRefreshedTokens(biz.id, config, res);

  if (!res.ok) {
    if (res.reauth) await markSyncStatus(biz.id, config, "reauth_required", res.error);
    return {
      ok: true,
      booked: false,
      status: "uncertain",
      reason: res.error || "availability_unavailable",
      message: "Could not verify live calendar availability. Do not promise a slot; offer a callback follow-up.",
    };
  }

  return {
    ok: true,
    booked: false,
    status: res.slots.length ? "available" : "no_openings",
    provider: config.provider,
    timezone: config.timezone,
    slots: res.slots.slice(0, 12),
  };
}

function resolveRequestedStart(args, config) {
  if (args.start_utc) return tz.parseSlotStart(args.start_utc, config.timezone);
  if (args.date && args.time) {
    const requestedZone = args.caller_timezone || args.timezone;
    if (requestedZone && !tz.isValidTimeZone(requestedZone)) {
      return { ok: false, error: "invalid_timezone" };
    }
    return tz.resolveLocalDateTime(
      args.date,
      args.time,
      requestedZone || config.timezone,
      args.offset_minutes ?? null,
    );
  }
  return { ok: false, error: "missing_start_time" };
}

async function recoverUncertainReplay(biz, config, tokens, claimRecord, opts) {
  const bookingId = claimRecord?.result?.booking_id;
  if (!bookingId) return { ...claimRecord.result, replayed: true };
  const booking = await cstore.getBooking(biz.id, bookingId);
  if (!booking) return { ...claimRecord.result, replayed: true };

  if (booking.status === "confirmed") {
    const localSlot = tz.formatLocalSlot(booking.start_utc, booking.timezone || config.timezone);
    const out = {
      ok: true,
      booked: true,
      status: "confirmed",
      replayed: true,
      recovered_via_readback: true,
      provider: booking.provider,
      booking_id: booking.id,
      confirmation_code: booking.confirmation_code,
      provider_event_id: booking.provider_event_id,
      start_utc: booking.start_utc,
      end_utc: booking.end_utc,
      slot: localSlot,
      atomic_conflict_free: false,
      external_conflict_disclaimer: EXTERNAL_DISCLAIMER,
    };
    await cstore.writeIdempotency(biz.id, booking.idempotency_key, { state: "done", result: out });
    return out;
  }

  // Read-back without issuing a duplicate write
  if (booking.provider === "google" && booking.provider_event_id && tokens) {
    const rb = await google.getEvent(config, tokens, booking.provider_event_id, opts);
    await persistRefreshedTokens(biz.id, config, rb);
    if (rb.ok && rb.found && google.matchesOurBooking(rb.event, booking)) {
      const nowIso = new Date().toISOString();
      await cstore.updateBooking(biz.id, booking.id, (cur) => ({
        status: "confirmed",
        sync_status: "synced",
        sync_error: null,
        html_link: rb.event.htmlLink || cur.html_link || null,
        last_synced_at: nowIso,
        history: [...(cur.history || []), { at: nowIso, event: "recovered_via_readback" }],
      }));
      const localSlot = tz.formatLocalSlot(booking.start_utc, booking.timezone || config.timezone);
      const out = {
        ok: true,
        booked: true,
        status: "confirmed",
        replayed: true,
        recovered_via_readback: true,
        provider: "google",
        booking_id: booking.id,
        confirmation_code: booking.confirmation_code,
        provider_event_id: booking.provider_event_id,
        start_utc: booking.start_utc,
        end_utc: booking.end_utc,
        slot: localSlot,
        verified_at: nowIso,
        atomic_conflict_free: false,
        external_conflict_disclaimer: EXTERNAL_DISCLAIMER,
      };
      await cstore.writeIdempotency(biz.id, booking.idempotency_key, { state: "done", result: out });
      return out;
    }
  } else if (booking.provider === "calendly" && tokens) {
    const rb = await calendly.verifyUncertainBooking(config, tokens, booking, opts);
    await persistRefreshedTokens(biz.id, config, rb);
    if (rb.ok && rb.found) {
      const nowIso = new Date().toISOString();
      await cstore.updateBooking(biz.id, booking.id, (cur) => ({
        status: "confirmed",
        sync_status: "synced",
        sync_error: null,
        provider_event_id: rb.provider_event_id,
        provider_event_uri: rb.provider_event_uri,
        provider_invitee_uri: rb.provider_invitee_uri,
        last_synced_at: nowIso,
        history: [...(cur.history || []), { at: nowIso, event: "recovered_via_readback" }],
      }));
      const localSlot = tz.formatLocalSlot(booking.start_utc, booking.timezone || config.timezone);
      const out = {
        ok: true,
        booked: true,
        status: "confirmed",
        replayed: true,
        recovered_via_readback: true,
        provider: "calendly",
        booking_id: booking.id,
        confirmation_code: booking.confirmation_code,
        provider_event_id: rb.provider_event_id,
        start_utc: booking.start_utc,
        end_utc: booking.end_utc,
        slot: localSlot,
        verified_at: nowIso,
        atomic_conflict_free: false,
        external_conflict_disclaimer: EXTERNAL_DISCLAIMER,
      };
      await cstore.writeIdempotency(biz.id, booking.idempotency_key, { state: "done", result: out });
      return out;
    }
  }

  return { ...claimRecord.result, replayed: true };
}

async function bookAppointment(biz, callContext, args = {}, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  const blocked = bookingGateFallback(config);
  if (blocked) return blocked;
  const tokens = providerTokens(config);
  if (!tokens) {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: "calendar_not_connected",
      message: "Calendar is not connected. Offer a callback follow-up.",
    };
  }

  const parsed = resolveRequestedStart(args, config);
  if (!parsed.ok) {
    return {
      ok: true,
      booked: false,
      status: "needs_details",
      error: parsed.error,
      ...(parsed.candidates ? { candidates: parsed.candidates } : {}),
      missing:
        parsed.error === "dst_ambiguous_time"
          ? ["offset_minutes"]
          : parsed.error === "invalid_timezone"
            ? ["caller_timezone"]
            : ["start_utc"],
      message:
        parsed.error === "dst_nonexistent_time"
          ? "That local time does not exist due to Daylight Saving Time. Ask the caller to pick another time."
          : parsed.error === "dst_ambiguous_time"
            ? "That local time occurs twice due to Daylight Saving Time. Confirm which exact offset or pick another slot."
            : "Ask the caller for a clear date, time, and time zone.",
    };
  }

  const callerName = clean(args.caller_name, 120);
  const callerEmail = clean(args.caller_email, 200).toLowerCase();
  const callerPhone = clean(args.caller_phone || callContext.from_number, 40);
  const rawCallerTz = clean(args.caller_timezone || args.timezone, 80);
  const serviceNote = clean(args.service_note || args.need, 400);

  // Never invent missing invitee data! Calendly strictly requires email + valid IANA timezone.
  const missing = [];
  if (!callerName) missing.push("caller_name");
  if (config.provider === "calendly") {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(callerEmail)) missing.push("caller_email");
    if (!rawCallerTz || !tz.isValidTimeZone(rawCallerTz)) missing.push("caller_timezone");
  } else {
    if (callerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(callerEmail)) missing.push("caller_email");
    if (rawCallerTz && !tz.isValidTimeZone(rawCallerTz)) missing.push("caller_timezone");
  }
  if (missing.length) {
    return {
      ok: true,
      booked: false,
      status: "needs_details",
      missing,
      message: "Collect the missing caller details before attempting to book; never invent missing email or time zone.",
    };
  }

  const durationMs = Math.max(15, Math.min(240, Number(config.duration_minutes) || 60)) * 60000;
  const startUtc = parsed.utcIso;
  const endUtc = new Date(parsed.utcMs + durationMs).toISOString();
  const localSlot = tz.formatLocalSlot(startUtc, config.timezone);

  if (args.confirmed !== true) {
    return {
      ok: true,
      booked: false,
      status: "needs_confirmation",
      slot: { start_utc: startUtc, end_utc: endUtc, ...localSlot },
      message: `Repeat ${localSlot.label} to the caller and get an explicit yes before booking.`,
    };
  }

  const callId = clean(callContext.call_id, 120) || "owner";
  const idemKey = clean(args.idempotency_key, 160) || `book:${callId}:${startUtc}`;
  const claim = await cstore.claimIdempotency(biz.id, idemKey, {
    state: "in_progress",
    call_id: callId,
    start_utc: startUtc,
  });
  if (!claim.claimed) {
    if (claim.record?.state === "uncertain") {
      return recoverUncertainReplay(biz, config, tokens, claim.record, opts);
    }
    if (claim.record?.result) {
      return { ...claim.record.result, replayed: true };
    }
    return {
      ok: true,
      booked: false,
      status: "uncertain",
      reason: "booking_in_progress",
      message: "A booking request for this slot is already in progress. Verify status before retrying.",
    };
  }

  const bookingId = makeBookingId();
  const confirmationCode = makeConfirmationCode();
  const adapter = config.provider === "google" ? google : calendly;
  const reqPayload = {
    business_id: biz.id,
    business_name: biz.name,
    booking_id: bookingId,
    call_id: callId,
    idempotency_key: idemKey,
    start_utc: startUtc,
    end_utc: endUtc,
    caller_name: callerName,
    caller_email: callerEmail || null,
    caller_phone: callerPhone || null,
    caller_timezone: rawCallerTz || null,
    service_note: serviceNote || null,
    location: clean(args.location, 200) || null,
  };

  const res = await adapter.createBooking(config, tokens, reqPayload, opts);
  config = await persistRefreshedTokens(biz.id, config, res);

  if (res.ok) {
    const nowIso = new Date().toISOString();
    const booking = {
      id: bookingId,
      business_id: biz.id,
      call_id: callId,
      idempotency_key: idemKey,
      provider: config.provider,
      provider_event_id: res.provider_event_id,
      provider_event_uri: res.provider_event_uri || null,
      provider_invitee_uri: res.provider_invitee_uri || null,
      html_link: res.html_link || null,
      cancel_url: res.cancel_url || null,
      reschedule_url: res.reschedule_url || null,
      status: "confirmed",
      sync_status: "synced",
      start_utc: startUtc,
      end_utc: endUtc,
      timezone: config.timezone,
      caller_timezone: rawCallerTz || null,
      caller_name: callerName,
      caller_phone: callerPhone || null,
      caller_email: callerEmail || null,
      service_note: serviceNote || null,
      confirmation_code: confirmationCode,
      created_at: nowIso,
      updated_at: nowIso,
      last_synced_at: nowIso,
      history: [{ at: nowIso, event: res.recovered_via_readback ? "confirmed_readback" : "confirmed", start_utc: startUtc }],
    };
    await cstore.saveBooking(biz.id, booking);
    const out = {
      ok: true,
      booked: true,
      status: "confirmed",
      ...(res.recovered_via_readback ? { recovered_via_readback: true } : {}),
      provider: config.provider,
      booking_id: booking.id,
      confirmation_code: booking.confirmation_code,
      provider_event_id: booking.provider_event_id,
      start_utc: booking.start_utc,
      end_utc: booking.end_utc,
      slot: localSlot,
      verified_at: nowIso,
      atomic_conflict_free: false,
      external_conflict_disclaimer: EXTERNAL_DISCLAIMER,
    };
    await cstore.writeIdempotency(biz.id, idemKey, { state: "done", result: out });
    return out;
  }

  if (res.status === "slot_unavailable") {
    const out = {
      ok: true,
      booked: false,
      status: "slot_unavailable",
      slots: (res.slots || []).slice(0, 8),
      message: "That time is no longer open. Offer one of the refreshed times or a callback.",
    };
    await cstore.writeIdempotency(biz.id, idemKey, { state: "done", result: out });
    return out;
  }

  if (res.status === "needs_details") {
    const out = {
      ok: true,
      booked: false,
      status: "needs_details",
      missing: res.missing || [],
      message: "Missing required details for booking.",
    };
    await cstore.writeIdempotency(biz.id, idemKey, { state: "done", result: out });
    return out;
  }

  // Uncertain or collision outcome: persist record honestly, NEVER claim booked!
  const nowIso = new Date().toISOString();
  const syncStatus = res.sync_status || "needs_reconciliation";
  const uncertainBooking = {
    id: bookingId,
    business_id: biz.id,
    call_id: callId,
    idempotency_key: idemKey,
    provider: config.provider,
    provider_event_id: res.provider_event_id || null,
    provider_event_uri: null,
    provider_invitee_uri: null,
    status: "uncertain",
    sync_status: syncStatus,
    sync_error: res.error || "provider_uncertain",
    start_utc: startUtc,
    end_utc: endUtc,
    timezone: config.timezone,
    caller_timezone: rawCallerTz || null,
    caller_name: callerName,
    caller_phone: callerPhone || null,
    caller_email: callerEmail || null,
    service_note: serviceNote || null,
    confirmation_code: confirmationCode,
    created_at: nowIso,
    updated_at: nowIso,
    last_synced_at: null,
    history: [{ at: nowIso, event: "uncertain", error: res.error || "provider_uncertain" }],
  };
  await cstore.saveBooking(biz.id, uncertainBooking);
  if (res.reauth) await markSyncStatus(biz.id, config, "reauth_required", res.error);
  const out = {
    ok: true,
    booked: false,
    status: "uncertain",
    sync_status: syncStatus,
    booking_id: bookingId,
    message:
      syncStatus === "conflict_detected"
        ? "Calendar event conflict detected. Do not tell the caller it is booked; promise an owner callback."
        : "Could not confirm the booking with the calendar. Do not tell the caller it is booked; promise a callback confirmation.",
  };
  await cstore.writeIdempotency(biz.id, idemKey, { state: "uncertain", result: out });
  return out;
}

async function rescheduleAppointment(biz, bookingId, args = {}, opts = {}) {
  const booking = await cstore.getBooking(biz.id, bookingId);
  if (!booking) return { ok: false, httpStatus: 404, error: "booking_not_found" };
  if (["cancelled", "cancelled_external"].includes(booking.status)) {
    return { ok: false, httpStatus: 409, error: "booking_already_cancelled" };
  }

  let config = await cstore.getConfig(biz.id);
  const tokens = providerTokens(config);
  if (!config.enabled || config.provider !== booking.provider || !tokens) {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      message: "Calendar connection is unavailable for rescheduling. Offer a callback follow-up.",
    };
  }

  const parsed = resolveRequestedStart(args, config);
  if (!parsed.ok) {
    return {
      ok: true,
      booked: false,
      status: "needs_details",
      error: parsed.error,
      ...(parsed.candidates ? { candidates: parsed.candidates } : {}),
    };
  }

  const durationMs = Math.max(15, Math.min(240, Number(config.duration_minutes) || 60)) * 60000;
  const newStartUtc = parsed.utcIso;
  const newEndUtc = new Date(parsed.utcMs + durationMs).toISOString();
  const localSlot = tz.formatLocalSlot(newStartUtc, config.timezone);

  // Idempotent retry if booking is already at the requested slot
  if (booking.start_utc === newStartUtc && booking.status === "rescheduled") {
    return {
      ok: true,
      booked: true,
      status: "rescheduled",
      replayed: true,
      booking_id: booking.id,
      start_utc: booking.start_utc,
      end_utc: booking.end_utc,
      slot: localSlot,
      booking,
      atomic_conflict_free: false,
      external_conflict_disclaimer: EXTERNAL_DISCLAIMER,
    };
  }

  if (opts.requireConfirmed && args.confirmed !== true) {
    return {
      ok: true,
      booked: false,
      status: "needs_confirmation",
      slot: { start_utc: newStartUtc, end_utc: newEndUtc, ...localSlot },
      message: `Confirm ${localSlot.label} with the caller before moving the appointment.`,
    };
  }

  const adapter = config.provider === "google" ? google : calendly;
  const res = await adapter.rescheduleBooking(config, tokens, booking, newStartUtc, newEndUtc, opts);
  config = await persistRefreshedTokens(biz.id, config, res);

  if (res.ok) {
    const nowIso = new Date().toISOString();
    const updated = await cstore.updateBooking(biz.id, booking.id, (cur) => ({
      status: "rescheduled",
      sync_status: res.sync_status || "synced",
      start_utc: newStartUtc,
      end_utc: newEndUtc,
      provider_event_id: res.provider_event_id || cur.provider_event_id,
      provider_event_uri: res.provider_event_uri || cur.provider_event_uri,
      provider_invitee_uri: res.provider_invitee_uri || cur.provider_invitee_uri,
      cancel_url: res.cancel_url || cur.cancel_url,
      reschedule_url: res.reschedule_url || cur.reschedule_url,
      pending_cancel_uri: res.previous_provider_event_uri || cur.pending_cancel_uri || null,
      last_synced_at: nowIso,
      history: [
        ...(cur.history || []),
        { at: nowIso, event: "rescheduled", from: cur.start_utc, to: newStartUtc, warning: res.warning || null },
      ],
    }));
    return {
      ok: true,
      booked: true,
      status: "rescheduled",
      sync_status: updated.sync_status,
      ...(res.warning ? { warning: res.warning } : {}),
      booking_id: updated.id,
      start_utc: updated.start_utc,
      end_utc: updated.end_utc,
      slot: localSlot,
      booking: updated,
      atomic_conflict_free: false,
      external_conflict_disclaimer: EXTERNAL_DISCLAIMER,
    };
  }

  if (res.status === "slot_unavailable") {
    return {
      ok: true,
      booked: false,
      status: "slot_unavailable",
      slots: (res.slots || []).slice(0, 8),
      message: "Requested new slot is no longer available.",
    };
  }
  if (res.status === "cancelled_external") {
    await cstore.updateBooking(biz.id, booking.id, (cur) => ({
      status: "cancelled_external",
      sync_status: "synced",
      history: [...(cur.history || []), { at: new Date().toISOString(), event: "cancelled_external" }],
    }));
    return { ok: true, booked: false, status: "cancelled_external", message: "Original appointment was already cancelled externally." };
  }

  await cstore.updateBooking(biz.id, booking.id, (cur) => ({
    sync_status: "needs_reconciliation",
    sync_error: res.error || "reschedule_uncertain",
  }));
  return {
    ok: true,
    booked: false,
    status: "uncertain",
    sync_status: "needs_reconciliation",
    message: "Could not confirm the reschedule with the calendar. Owner follow-up required.",
  };
}

async function cancelAppointment(biz, bookingId, reason = "Cancelled by request", opts = {}) {
  const booking = await cstore.getBooking(biz.id, bookingId);
  if (!booking) return { ok: false, httpStatus: 404, error: "booking_not_found" };
  if (["cancelled", "cancelled_external"].includes(booking.status)) {
    return { ok: true, status: booking.status, booking_id: booking.id, already_cancelled: true };
  }

  let config = await cstore.getConfig(biz.id);
  const tokens = providerTokens(config);
  if (!tokens || config.provider !== booking.provider) {
    return {
      ok: true,
      status: "uncertain",
      sync_status: "needs_reconciliation",
      message: "Calendar credentials unavailable; cannot verify cancellation externally.",
    };
  }

  const adapter = config.provider === "google" ? google : calendly;
  const res =
    config.provider === "google"
      ? await adapter.cancelBooking(config, tokens, booking, opts)
      : await adapter.cancelBooking(config, tokens, booking, reason, opts);
  config = await persistRefreshedTokens(biz.id, config, res);

  if (res.ok) {
    const nowIso = new Date().toISOString();
    const updated = await cstore.updateBooking(biz.id, booking.id, (cur) => ({
      status: res.status,
      sync_status: "synced",
      last_synced_at: nowIso,
      history: [...(cur.history || []), { at: nowIso, event: res.status, reason: clean(reason, 200) }],
    }));
    return { ok: true, status: updated.status, booking_id: updated.id, booking: updated };
  }

  await cstore.updateBooking(biz.id, booking.id, (cur) => ({
    sync_status: "needs_reconciliation",
    sync_error: res.error || "cancel_uncertain",
  }));
  return {
    ok: true,
    status: "uncertain",
    sync_status: "needs_reconciliation",
    message: "Could not confirm cancellation with the calendar provider.",
  };
}

function findOverlappingExternalEvents(booking, remoteItems) {
  const bStart = Date.parse(booking.start_utc);
  const bEnd = Date.parse(booking.end_utc);
  if (!Number.isFinite(bStart) || !Number.isFinite(bEnd)) return [];
  const conflicts = [];
  for (const ev of remoteItems || []) {
    if (!ev || !ev.id || ev.id === booking.provider_event_id) continue;
    if (ev.status === "cancelled" || ev.transparency === "transparent") continue;
    const eStart = Date.parse(ev.start?.dateTime || "");
    const eEnd = Date.parse(ev.end?.dateTime || "");
    if (!Number.isFinite(eStart) || !Number.isFinite(eEnd)) continue;
    if (eStart < bEnd && eEnd > bStart) conflicts.push(ev.id);
  }
  return conflicts;
}

async function syncBusinessCalendar(biz, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  if (!config.enabled || config.provider === "none") {
    return { ok: true, skipped: true, reason: "scheduling_not_enabled" };
  }
  const tokens = providerTokens(config);
  if (!tokens) {
    await markSyncStatus(biz.id, config, "reauth_required", "missing_credentials");
    return { ok: false, error: "missing_credentials" };
  }

  const bookings = await cstore.listBookings(biz.id, 200);
  const nowMs = opts.nowMs || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let updatedCount = 0;
  let conflictsDetected = 0;

  if (config.provider === "google") {
    // Scope full reconciliation (initial or 410) to oldest active/uncertain booking - 1d or now - 30d
    let minMs = nowMs - 30 * 86400_000;
    for (const b of bookings) {
      if (b.provider === "google" && !["cancelled", "cancelled_external"].includes(b.status)) {
        const t = Date.parse(b.start_utc);
        if (Number.isFinite(t) && t - 86400_000 < minMs) minMs = t - 86400_000;
      }
    }
    const res = await google.listChanges(config, tokens, {
      ...opts,
      nowMs,
      scopedTimeMin: new Date(minMs).toISOString(),
    });
    config = await persistRefreshedTokens(biz.id, config, res);
    if (!res.ok) {
      // Do NOT advance sync_token checkpoint on incomplete pagination or provider failure
      await markSyncStatus(biz.id, config, res.reauth ? "reauth_required" : "degraded", res.error);
      return { ok: false, error: res.error, reauth: Boolean(res.reauth) };
    }

    const byEventId = new Map();
    for (const ev of res.items || []) {
      if (ev && ev.id) byEventId.set(ev.id, ev);
    }

    for (const b of bookings) {
      if (b.provider !== "google" || !b.provider_event_id) continue;
      let ev = byEventId.get(b.provider_event_id) || null;
      // If booking is uncertain and absent from incremental page, read back directly
      if (!ev && b.status === "uncertain") {
        const rb = await google.getEvent(config, res.tokens || tokens, b.provider_event_id, opts);
        if (rb.ok && rb.found) ev = rb.event;
      }

      if (ev && ev.status === "cancelled" && b.status !== "cancelled" && b.status !== "cancelled_external") {
        await cstore.updateBooking(biz.id, b.id, (cur) => ({
          status: "cancelled_external",
          sync_status: "synced",
          last_synced_at: nowIso,
          history: [...(cur.history || []), { at: nowIso, event: "cancelled_external_sync" }],
        }));
        updatedCount++;
        continue;
      }

      if (ev && ev.status === "confirmed") {
        const remoteStart = ev.start?.dateTime ? new Date(ev.start.dateTime).toISOString() : b.start_utc;
        const remoteEnd = ev.end?.dateTime ? new Date(ev.end.dateTime).toISOString() : b.end_utc;
        const changedTime = remoteStart !== b.start_utc || remoteEnd !== b.end_utc;
        const overlapIds = findOverlappingExternalEvents(
          { ...b, start_utc: remoteStart, end_utc: remoteEnd },
          res.items,
        );
        if (overlapIds.length) conflictsDetected++;
        if (b.status === "uncertain" || changedTime || b.sync_status !== "synced" || overlapIds.length) {
          await cstore.updateBooking(biz.id, b.id, (cur) => ({
            status: changedTime ? "rescheduled" : "confirmed",
            sync_status: overlapIds.length ? "conflict_detected" : "synced",
            sync_error: overlapIds.length ? "external_overlap_detected" : null,
            conflict_event_ids: overlapIds.length ? overlapIds : undefined,
            start_utc: remoteStart,
            end_utc: remoteEnd,
            last_synced_at: nowIso,
            history: [
              ...(cur.history || []),
              {
                at: nowIso,
                event: overlapIds.length
                  ? "external_overlap_detected"
                  : b.status === "uncertain"
                    ? "reconciled_confirmed"
                    : "synced_update",
                start_utc: remoteStart,
              },
            ],
          }));
          updatedCount++;
        }
        continue;
      }

      // Check active booking for newly arrived overlapping external events even when our own event did not change
      if (!["cancelled", "cancelled_external", "uncertain"].includes(b.status)) {
        const overlapIds = findOverlappingExternalEvents(b, res.items);
        if (overlapIds.length) {
          conflictsDetected++;
          await cstore.updateBooking(biz.id, b.id, (cur) => ({
            sync_status: "conflict_detected",
            sync_error: "external_overlap_detected",
            conflict_event_ids: overlapIds,
            last_synced_at: nowIso,
            history: [...(cur.history || []), { at: nowIso, event: "external_overlap_detected", conflict_event_ids: overlapIds }],
          }));
          updatedCount++;
        }
      }
    }

    // Advance sync_token checkpoint ONLY after complete pagination & all booking updates succeed
    await markSyncStatus(biz.id, config, "ok", null, {
      sync_token: res.next_sync_token || config.google.sync_token || null,
    });
    return {
      ok: true,
      provider: "google",
      updated: updatedCount,
      conflicts_detected: conflictsDetected,
      recovered_from_410: Boolean(res.recovered_from_410),
      next_sync_token_set: Boolean(res.next_sync_token),
      channel_needs_renewal: cstore.channelNeedsRenewal(config.google, nowMs),
    };
  }

  // Calendly polling reconciliation
  const minStart = new Date(nowMs - 7 * 86400_000).toISOString();
  const maxStart = new Date(nowMs + 30 * 86400_000).toISOString();
  const res = await calendly.listScheduledEvents(config, tokens, minStart, maxStart, opts);
  config = await persistRefreshedTokens(biz.id, config, res);
  if (!res.ok) {
    await markSyncStatus(biz.id, config, res.reauth ? "reauth_required" : "degraded", res.error);
    return { ok: false, error: res.error, reauth: Boolean(res.reauth) };
  }

  const byUri = new Map();
  for (const ev of res.events || []) {
    if (ev?.uri) byUri.set(ev.uri, ev);
  }
  for (const b of bookings) {
    if (b.provider !== "calendly") continue;
    const ev = b.provider_event_uri ? byUri.get(b.provider_event_uri) : null;
    if (ev && ev.status === "canceled" && b.status !== "cancelled" && b.status !== "cancelled_external") {
      await cstore.updateBooking(biz.id, b.id, (cur) => ({
        status: "cancelled_external",
        sync_status: "synced",
        last_synced_at: nowIso,
        history: [...(cur.history || []), { at: nowIso, event: "cancelled_external_sync" }],
      }));
      updatedCount++;
    } else if (b.status === "uncertain") {
      const match = (res.events || []).find(
        (e) =>
          e.status === "active" &&
          Date.parse(e.start_time) === Date.parse(b.start_utc) &&
          e.invitee?.email &&
          b.caller_email &&
          e.invitee.email.toLowerCase() === b.caller_email.toLowerCase(),
      );
      if (match) {
        await cstore.updateBooking(biz.id, b.id, (cur) => ({
          status: "confirmed",
          sync_status: "synced",
          sync_error: null,
          provider_event_uri: match.uri,
          provider_event_id: calendly.extractUuid(match.uri),
          provider_invitee_uri: match.invitee?.uri || cur.provider_invitee_uri,
          last_synced_at: nowIso,
          history: [...(cur.history || []), { at: nowIso, event: "reconciled_confirmed" }],
        }));
        updatedCount++;
      }
    }
  }

  await markSyncStatus(biz.id, config, "ok", null);
  return { ok: true, provider: "calendly", updated: updatedCount };
}

// Google push notifications have no resource body; verify channel headers and advance checkpoint ONLY after sync succeeds.
async function handleGoogleWebhook(headers, opts = {}) {
  const channelId = clean(headers["x-goog-channel-id"], 128);
  const channelToken = String(headers["x-goog-channel-token"] || "");
  const resourceId = clean(headers["x-goog-resource-id"], 128);
  const resourceState = clean(headers["x-goog-resource-state"], 40);
  const msgNum = clean(headers["x-goog-message-number"], 64) || "0";

  if (!channelId || !channelToken) return { ok: false, httpStatus: 401, error: "missing_channel_headers" };
  const route = await cstore.lookupGoogleChannel(channelId);
  if (!route) return { ok: false, httpStatus: 401, error: "unknown_channel" };

  const biz = await cstore.getBusinessByAgent(route.agent);
  if (!biz || biz.id !== route.business_id) return { ok: false, httpStatus: 401, error: "unknown_business" };

  const config = await cstore.getConfig(biz.id);
  const expectedSha = config.google?.channel_token_sha256;
  if (!expectedSha || config.google?.channel_id !== channelId || !safeEqual(sha256(channelToken), expectedSha)) {
    return { ok: false, httpStatus: 401, error: "invalid_channel_token" };
  }
  if (config.google?.resource_id && resourceId && config.google.resource_id !== resourceId) {
    return { ok: false, httpStatus: 401, error: "resource_id_mismatch" };
  }

  if (resourceState === "sync") {
    return { ok: true, httpStatus: 200, acknowledged: true, state: "sync" };
  }

  const dedupKey = `google:${channelId}:${msgNum}`;
  if (await cstore.hasWebhookProcessed(biz.id, dedupKey)) {
    return { ok: true, httpStatus: 200, duplicate: true };
  }

  const syncRes = await syncBusinessCalendar(biz, opts);
  if (!syncRes.ok) {
    // Do NOT mark checkpoint processed if sync failed so retries are honored
    return { ok: false, httpStatus: 503, ...syncRes };
  }

  await cstore.markWebhookProcessed(biz.id, dedupKey, { resource_state: resourceState });
  return { ok: true, httpStatus: 200, ...syncRes };
}

function selectCalendlySigningKeys(config, subscriptionId, routeUri) {
  const subs = Array.isArray(config.calendly?.webhook_subscriptions)
    ? config.calendly.webhook_subscriptions
    : [];
  if (subscriptionId) {
    const exact = subs.find((s) => s.id === subscriptionId);
    if (!exact) return [];
    const dec = cstore.decryptSecret(exact.signing_key_enc);
    return dec?.signing_key ? [dec.signing_key] : [];
  }
  const keys = [];
  for (const s of subs) {
    if (!s.target_uri || !routeUri || s.target_uri === routeUri) {
      const dec = cstore.decryptSecret(s.signing_key_enc);
      if (dec?.signing_key) keys.push(dec.signing_key);
    }
  }
  if (config.calendly?.webhook_signing_key_enc) {
    const dec = cstore.decryptSecret(config.calendly.webhook_signing_key_enc);
    if (dec?.signing_key) keys.push(dec.signing_key);
  }
  return keys;
}

// Calendly webhook signatures cover timestamp + exact raw bytes and change per delivery;
// select the exact subscription signing key and deduplicate by stable event identity, not signature.
async function handleCalendlyWebhook(rawBody, headers, query = {}, opts = {}) {
  const sigHeader = headers["calendly-webhook-signature"];
  if (!sigHeader) return { ok: false, httpStatus: 401, error: "missing_signature" };

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, httpStatus: 400, error: "invalid_json" };
  }

  const subscriptionId = clean(query?.subscription, 80) || null;
  const routeUri = parsed.created_by || parsed.payload?.scheduled_event?.event_memberships?.[0]?.user || null;

  let route = null;
  if (subscriptionId) {
    route = await cstore.lookupCalendlySubscription(subscriptionId);
  } else if (routeUri) {
    route = await cstore.lookupCalendlyRoute(routeUri);
  }
  if (!route) return { ok: false, httpStatus: 401, error: "unknown_tenant_route" };

  const biz = await cstore.getBusinessByAgent(route.agent);
  if (!biz || biz.id !== route.business_id) return { ok: false, httpStatus: 401, error: "unknown_business" };

  const config = await cstore.getConfig(biz.id);
  const candidateKeys = selectCalendlySigningKeys(config, subscriptionId, routeUri);
  const verified = candidateKeys.some((k) =>
    calendly.verifyCalendlySignature(rawBody, sigHeader, k, opts.nowMs),
  );
  if (!verified) {
    return { ok: false, httpStatus: 401, error: "invalid_signature" };
  }

  const eventType = clean(parsed.event, 60);
  const payload = parsed.payload || {};
  // Stable event identity (event + resource URI + event created_at) — NEVER keyed on delivery signature/timestamp
  const stableId = payload.uri || payload.event || "";
  const dedupKey = `calendly:${eventType}:${stableId}:${parsed.created_at || ""}`;
  if (await cstore.hasWebhookProcessed(biz.id, dedupKey)) {
    return { ok: true, httpStatus: 200, duplicate: true };
  }

  const bookings = await cstore.listBookings(biz.id, 200);
  const nowIso = new Date().toISOString();
  const target = bookings.find(
    (b) =>
      b.provider === "calendly" &&
      ((payload.uri && b.provider_invitee_uri === payload.uri) ||
        (payload.event && b.provider_event_uri === payload.event)),
  );

  if (target && eventType === "invitee.canceled") {
    await cstore.updateBooking(biz.id, target.id, (cur) => ({
      status: payload.rescheduled ? "rescheduled" : "cancelled_external",
      sync_status: "synced",
      last_synced_at: nowIso,
      history: [
        ...(cur.history || []),
        {
          at: nowIso,
          event: payload.rescheduled ? "rescheduled_external_webhook" : "cancelled_external_webhook",
          reason: clean(payload.cancellation?.reason, 200) || null,
        },
      ],
    }));
  } else if (target && eventType === "invitee.created" && target.status === "uncertain") {
    await cstore.updateBooking(biz.id, target.id, (cur) => ({
      status: "confirmed",
      sync_status: "synced",
      last_synced_at: nowIso,
      history: [...(cur.history || []), { at: nowIso, event: "confirmed_webhook" }],
    }));
  }

  // Mark event checkpoint ONLY after processing completes
  await cstore.markWebhookProcessed(biz.id, dedupKey, { event: eventType });
  return { ok: true, httpStatus: 200, event: eventType, matched: Boolean(target) };
}

async function runCalendarMaintenance(opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const renewBeforeMs = opts.renewBeforeMs ?? 24 * 3600 * 1000;
  const syncIntervalMs = opts.syncIntervalMs ?? 30 * 60 * 1000;
  const rawBase = clean(
    opts.webhookBaseUrl || process.env.NM_PUBLIC_URL || process.env.PUBLIC_BASE_URL || "",
    240,
  ).replace(/\/$/, "");
  const hasHttpsWebhookBase = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(rawBase);

  const businesses = await cstore.listIndexedCalendarBusinesses(opts.limit || 100);
  const summary = { processed: 0, renewed: 0, synced: 0, errors: 0 };

  for (const biz of businesses) {
    summary.processed++;
    try {
      const config = await cstore.getConfig(biz.id);
      if (!config || config.provider === "none") continue;
      const bookings = await cstore.listBookings(biz.id, 100);
      const state = cstore.computeConnectionState(config, bookings, nowMs);
      if (state.connection_state === "disconnected" || state.connection_state === "expired") {
        continue;
      }

      if (
        config.provider === "google" &&
        config.enabled &&
        hasHttpsWebhookBase &&
        (!config.google?.channel_id || cstore.channelNeedsRenewal(config.google, nowMs))
      ) {
        const renewed = await renewGoogleChannel(biz, { ...opts, nowMs });
        if (renewed.ok) summary.renewed++;
        else summary.errors++;
      }

      const lastSyncMs = config.last_sync_at ? Date.parse(config.last_sync_at) : NaN;
      const hasUncertain = bookings.some(
        (b) => b.status === "uncertain" || b.sync_status === "pending_sync",
      );
      const syncDue =
        !Number.isFinite(lastSyncMs) ||
        nowMs - lastSyncMs >= syncIntervalMs ||
        config.last_sync_status === "degraded" ||
        hasUncertain;

      if (config.enabled && state.booking_ready && syncDue) {
        const synced = await syncBusinessCalendar(biz, { ...opts, nowMs });
        if (synced.ok) summary.synced++;
        else summary.errors++;
      }
    } catch {
      summary.errors++;
    }
  }
  return summary;
}

module.exports = {
  EXTERNAL_DISCLAIMER,
  configureBusiness,
  discoverBusinessResources,
  verifyBusinessConnection,
  disconnectBusiness,
  renewGoogleChannel,
  runCalendarMaintenance,
  checkAvailability,
  bookAppointment,
  rescheduleAppointment,
  cancelAppointment,
  syncBusinessCalendar,
  handleGoogleWebhook,
  handleCalendlyWebhook,
};
