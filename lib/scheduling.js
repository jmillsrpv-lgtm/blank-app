// Unified per-business appointment booking and synchronization orchestrator (Google Calendar & Calendly).
const crypto = require("crypto");
const { clean, sha256, safeEqual } = require("./core");
const tz = require("./tz");
const cstore = require("./calendar-store");
const google = require("./calendar-google");
const calendly = require("./calendar-calendly");

const EXTERNAL_DISCLAIMER =
  "Confirmed against provider response at booking time; concurrent external calendar edits are reconciled by sync.";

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
    ...(extraGoogle && config.google ? { google: { ...config.google, ...extraGoogle } } : {}),
  };
  return cstore.saveConfig(bizId, next);
}

async function configureBusiness(biz, input) {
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
  };

  if (provider === "google") {
    const g = input.google || {};
    const calId = clean(g.calendar_id ?? existing.google?.calendar_id, 256);
    if (!calId) return { ok: false, status: 422, error: "Google calendar_id is required." };

    let encryptedTokens = existing.google?.encrypted_tokens || null;
    let hasRefresh = Boolean(existing.google?.has_refresh_token);
    if (g.access_token || g.refresh_token) {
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
    let channelTokenSha = existing.google?.channel_token_sha256 || null;
    if (g.channel_token) {
      if (String(g.channel_token).length < 16) {
        return { ok: false, status: 422, error: "Google channel_token must be at least 16 characters." };
      }
      channelTokenSha = sha256(String(g.channel_token));
    }

    next.google = {
      calendar_id: calId,
      encrypted_tokens: encryptedTokens,
      has_refresh_token: hasRefresh,
      sync_token: g.reset_sync ? null : existing.google?.sync_token || null,
      channel_id: channelId,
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
    if (c.access_token || c.refresh_token) {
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

    next.calendly = {
      event_type_uri: eventTypeUri,
      user_uri: userUri,
      organization_uri: orgUri,
      location_kind: clean(c.location_kind ?? existing.calendly?.location_kind, 60) || null,
      encrypted_tokens: encryptedTokens,
      webhook_signing_key_enc: signingEnc,
    };
    if (userUri) await cstore.indexCalendlyRoute(userUri, biz);
    if (orgUri) await cstore.indexCalendlyRoute(orgUri, biz);
  } else {
    next.enabled = false;
  }

  const saved = await cstore.saveConfig(biz.id, next);
  return { ok: true, config: cstore.redactConfig(saved) };
}

async function disconnectBusiness(biz) {
  const existing = await cstore.getConfig(biz.id);
  const next = {
    ...existing,
    provider: "none",
    enabled: false,
    google: null,
    calendly: null,
    last_sync_status: "idle",
    last_sync_error: null,
  };
  const saved = await cstore.saveConfig(biz.id, next);
  return { ok: true, config: cstore.redactConfig(saved) };
}

async function checkAvailability(biz, args = {}, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  if (!config.enabled || config.provider === "none") {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: "scheduling_not_enabled",
      message: "Live calendar scheduling is not enabled for this business. Offer a callback follow-up.",
    };
  }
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
    return tz.resolveLocalDateTime(
      args.date,
      args.time,
      args.timezone && tz.isValidTimeZone(args.timezone) ? args.timezone : config.timezone,
      args.offset_minutes ?? null,
    );
  }
  return { ok: false, error: "missing_start_time" };
}

async function bookAppointment(biz, callContext, args = {}, opts = {}) {
  let config = await cstore.getConfig(biz.id);
  if (!config.enabled || config.provider === "none") {
    return {
      ok: true,
      booked: false,
      status: "callback_fallback",
      reason: "scheduling_not_enabled",
      message: "Live calendar scheduling is not enabled. Record callback details and do not promise a booked slot.",
    };
  }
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
      missing: parsed.error === "dst_ambiguous_time" ? ["offset_minutes"] : ["start_utc"],
      message:
        parsed.error === "dst_nonexistent_time"
          ? "That local time does not exist due to Daylight Saving Time. Ask the caller to pick another time."
          : parsed.error === "dst_ambiguous_time"
            ? "That local time occurs twice due to Daylight Saving Time. Confirm which exact offset or pick another slot."
            : "Ask the caller for a clear date and time.",
    };
  }

  const callerName = clean(args.caller_name, 120);
  const callerEmail = clean(args.caller_email, 200).toLowerCase();
  const callerPhone = clean(args.caller_phone || callContext.from_number, 40);
  const serviceNote = clean(args.service_note || args.need, 400);

  const missing = [];
  if (!callerName) missing.push("caller_name");
  if (config.provider === "calendly" && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(callerEmail)) {
    missing.push("caller_email");
  }
  if (missing.length) {
    return {
      ok: true,
      booked: false,
      status: "needs_details",
      missing,
      message: "Collect the missing caller details before attempting to book.",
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
    caller_timezone: args.caller_timezone && tz.isValidTimeZone(args.caller_timezone) ? args.caller_timezone : config.timezone,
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
      caller_name: callerName,
      caller_phone: callerPhone || null,
      caller_email: callerEmail || null,
      service_note: serviceNote || null,
      confirmation_code: confirmationCode,
      created_at: nowIso,
      updated_at: nowIso,
      last_synced_at: nowIso,
      history: [{ at: nowIso, event: "confirmed", start_utc: startUtc }],
    };
    await cstore.saveBooking(biz.id, booking);
    const out = {
      ok: true,
      booked: true,
      status: "confirmed",
      provider: config.provider,
      booking_id: booking.id,
      confirmation_code: booking.confirmation_code,
      provider_event_id: booking.provider_event_id,
      start_utc: booking.start_utc,
      end_utc: booking.end_utc,
      slot: localSlot,
      verified_at: nowIso,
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

  // Uncertain outcome (network/timeout/5xx): persist record as uncertain/needs_reconciliation, NEVER claim booked!
  const nowIso = new Date().toISOString();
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
    sync_status: "needs_reconciliation",
    sync_error: res.error || "provider_uncertain",
    start_utc: startUtc,
    end_utc: endUtc,
    timezone: config.timezone,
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
    sync_status: "needs_reconciliation",
    booking_id: bookingId,
    message: "Could not confirm the booking with the calendar. Do not tell the caller it is booked; promise a callback confirmation.",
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
  const nowIso = new Date().toISOString();
  let updatedCount = 0;

  if (config.provider === "google") {
    const res = await google.listChanges(config, tokens, opts);
    config = await persistRefreshedTokens(biz.id, config, res);
    if (!res.ok) {
      await markSyncStatus(biz.id, config, res.reauth ? "reauth_required" : "degraded", res.error);
      return { ok: false, error: res.error, reauth: Boolean(res.reauth) };
    }

    const byEventId = new Map();
    for (const ev of res.items || []) {
      if (ev && ev.id) byEventId.set(ev.id, ev);
    }

    for (const b of bookings) {
      if (b.provider !== "google" || !b.provider_event_id) continue;
      const ev = byEventId.get(b.provider_event_id);
      if (!ev) continue;
      if (ev.status === "cancelled" && b.status !== "cancelled" && b.status !== "cancelled_external") {
        await cstore.updateBooking(biz.id, b.id, (cur) => ({
          status: "cancelled_external",
          sync_status: "synced",
          last_synced_at: nowIso,
          history: [...(cur.history || []), { at: nowIso, event: "cancelled_external_sync" }],
        }));
        updatedCount++;
      } else if (ev.status === "confirmed") {
        const remoteStart = ev.start?.dateTime ? new Date(ev.start.dateTime).toISOString() : b.start_utc;
        const remoteEnd = ev.end?.dateTime ? new Date(ev.end.dateTime).toISOString() : b.end_utc;
        const changedTime = remoteStart !== b.start_utc || remoteEnd !== b.end_utc;
        if (b.status === "uncertain" || changedTime || b.sync_status !== "synced") {
          await cstore.updateBooking(biz.id, b.id, (cur) => ({
            status: changedTime ? "rescheduled" : "confirmed",
            sync_status: "synced",
            sync_error: null,
            start_utc: remoteStart,
            end_utc: remoteEnd,
            last_synced_at: nowIso,
            history: [
              ...(cur.history || []),
              { at: nowIso, event: b.status === "uncertain" ? "reconciled_confirmed" : "synced_update", start_utc: remoteStart },
            ],
          }));
          updatedCount++;
        }
      }
    }

    await markSyncStatus(biz.id, config, "ok", null, {
      sync_token: res.next_sync_token || config.google.sync_token || null,
    });
    return {
      ok: true,
      provider: "google",
      updated: updatedCount,
      recovered_from_410: Boolean(res.recovered_from_410),
      next_sync_token_set: Boolean(res.next_sync_token),
    };
  }

  // Calendly polling reconciliation
  const minStart = new Date(Date.now() - 7 * 86400_000).toISOString();
  const maxStart = new Date(Date.now() + 30 * 86400_000).toISOString();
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
      // Try reconciling uncertain booking by matching exact start_time + invitee email if present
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

async function handleGoogleWebhook(headers, opts = {}) {
  const channelId = clean(headers["x-goog-channel-id"], 128);
  const channelToken = String(headers["x-goog-channel-token"] || "");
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

  if (resourceState === "sync") {
    return { ok: true, httpStatus: 200, acknowledged: true, state: "sync" };
  }

  const dedupKey = `google:${channelId}:${msgNum}`;
  const fresh = await cstore.markWebhookProcessed(biz.id, dedupKey, { resource_state: resourceState });
  if (!fresh) {
    return { ok: true, httpStatus: 200, duplicate: true };
  }

  const syncRes = await syncBusinessCalendar(biz, opts);
  return { ok: syncRes.ok, httpStatus: syncRes.ok ? 200 : 503, ...syncRes };
}

async function handleCalendlyWebhook(rawBody, headers, opts = {}) {
  const sigHeader = headers["calendly-webhook-signature"];
  if (!sigHeader) return { ok: false, httpStatus: 401, error: "missing_signature" };

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, httpStatus: 400, error: "invalid_json" };
  }

  const routeUri = parsed.created_by || parsed.payload?.scheduled_event?.event_memberships?.[0]?.user || null;
  const route = await cstore.lookupCalendlyRoute(routeUri);
  if (!route) return { ok: false, httpStatus: 401, error: "unknown_tenant_route" };

  const biz = await cstore.getBusinessByAgent(route.agent);
  if (!biz || biz.id !== route.business_id) return { ok: false, httpStatus: 401, error: "unknown_business" };

  const config = await cstore.getConfig(biz.id);
  const signingSecret = config.calendly?.webhook_signing_key_enc
    ? cstore.decryptSecret(config.calendly.webhook_signing_key_enc)?.signing_key
    : null;
  if (!signingSecret || !calendly.verifyCalendlySignature(rawBody, sigHeader, signingSecret, opts.nowMs)) {
    return { ok: false, httpStatus: 401, error: "invalid_signature" };
  }

  const eventType = clean(parsed.event, 60);
  const payload = parsed.payload || {};
  const dedupKey = `calendly:${eventType}:${payload.uri || ""}:${parsed.created_at || ""}`;
  const fresh = await cstore.markWebhookProcessed(biz.id, dedupKey, { event: eventType });
  if (!fresh) return { ok: true, httpStatus: 200, duplicate: true };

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

  return { ok: true, httpStatus: 200, event: eventType, matched: Boolean(target) };
}

module.exports = {
  EXTERNAL_DISCLAIMER,
  configureBusiness,
  disconnectBusiness,
  checkAvailability,
  bookAppointment,
  rescheduleAppointment,
  cancelAppointment,
  syncBusinessCalendar,
  handleGoogleWebhook,
  handleCalendlyWebhook,
};
