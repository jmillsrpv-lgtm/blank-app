const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const client = require("../lib/storage-client");
const store = require("../lib/store");
const tz = require("../lib/tz");
const calendarApi = require("../api/calendar");
const retellScheduleApi = require("../api/retell-schedule");
const webhookApi = require("../api/calendar-webhook");

function makeMemoryBlob() {
  const records = new Map();
  let seq = 1;
  client.put = async (path, value, opts = {}) => {
    assert.equal(opts.access, "private", "storage writes must stay private");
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
    assert.equal(opts.access, "private", "storage reads must stay private");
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

function signCalendly(raw, key, tsSec = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac("sha256", key)
    .update(`${tsSec}.${raw}`)
    .digest("hex");
  return `t=${tsSec},v1=${sig}`;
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

function jsonResp(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (data === null ? "" : JSON.stringify(data)),
    json: async () => data,
  };
}

function setupEnv(t) {
  const saved = { ...process.env };
  const savedFetch = global.fetch;
  process.env.NM_CALENDAR_KEY = "test-calendar-encryption-key-32-bytes!!";
  process.env.RETELL_API_KEY = "retell-test-secret";
  process.env.GOOGLE_CLIENT_ID = "google-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "google-client-secret";
  process.env.CALENDLY_CLIENT_ID = "calendly-client-id";
  process.env.CALENDLY_CLIENT_SECRET = "calendly-client-secret";
  delete process.env.RETELL_WEBHOOK_SECRET;
  delete process.env.VERCEL_ENV;
  delete process.env.PREVIEW_ONLY;
  t.after(() => {
    process.env = saved;
    global.fetch = savedFetch;
  });
}

test("timezone and DST handling: validates IANA zones, rejects spring-forward gap, flags fall-back ambiguity", () => {
  assert.equal(tz.isValidTimeZone("America/Chicago"), true);
  assert.equal(tz.isValidTimeZone("America/New_York"), true);
  assert.equal(tz.isValidTimeZone("EST"), false);
  assert.equal(tz.isValidTimeZone("Mars/Olympus"), false);

  // 2026-03-08 02:30 does not exist in America/Chicago (clocks jump 02:00 -> 03:00)
  const gap = tz.resolveLocalDateTime("2026-03-08", "02:30", "America/Chicago");
  assert.equal(gap.ok, false);
  assert.equal(gap.error, "dst_nonexistent_time");

  // 2026-11-01 01:30 occurs twice in America/Chicago (CDT -05:00 and CST -06:00)
  const overlap = tz.resolveLocalDateTime("2026-11-01", "01:30", "America/Chicago");
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error, "dst_ambiguous_time");
  assert.equal(overlap.candidates.length, 2);
  assert.ok(overlap.candidates.some((c) => c.endsWith("-05:00")));
  assert.ok(overlap.candidates.some((c) => c.endsWith("-06:00")));

  // Disambiguated fall-back instant succeeds cleanly
  const cdt = tz.resolveLocalDateTime("2026-11-01", "01:30", "America/Chicago", -300);
  assert.equal(cdt.ok, true);
  assert.equal(cdt.utcIso, "2026-11-01T06:30:00.000Z");

  const cst = tz.resolveLocalDateTime("2026-11-01", "01:30", "America/Chicago", -360);
  assert.equal(cst.ok, true);
  assert.equal(cst.utcIso, "2026-11-01T07:30:00.000Z");

  // Normal daytime slot in winter (CST -06:00) vs summer (CDT -05:00)
  const winter = tz.resolveLocalDateTime("2026-01-15", "09:00", "America/Chicago");
  assert.equal(winter.ok, true);
  assert.equal(winter.utcIso, "2026-01-15T15:00:00.000Z");
  const summer = tz.resolveLocalDateTime("2026-07-15", "09:00", "America/Chicago");
  assert.equal(summer.ok, true);
  assert.equal(summer.utcIso, "2026-07-15T14:00:00.000Z");
});

test("Google Calendar per-business booking, tenant isolation, stale slots, idempotency, reschedule, cancel, and 410 sync recovery", async (t) => {
  setupEnv(t);
  const records = makeMemoryBlob();

  const keyA = await store.connect(
    { name: "Riverbend Dental", owner_email: "dentist@example.invalid", phone_number: "+16015550111" },
    "agent_dental",
  );
  const keyB = await store.connect(
    { name: "Oak Street Plumbing", owner_email: "plumber@example.invalid", phone_number: "+16015550222" },
    "agent_plumbing",
  );

  // Configure Google Calendar for Tenant A only
  const cfgRes = await invoke(calendarApi, {
    method: "POST",
    key: keyA,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      timezone: "America/Chicago",
      duration_minutes: 60,
      lead_minutes: 0,
      business_hours: {
        mon: [["09:00", "12:00"]],
        tue: [["09:00", "12:00"]],
        wed: [["09:00", "12:00"]],
        thu: [["09:00", "12:00"]],
        fri: [["09:00", "12:00"]],
      },
      google: {
        calendar_id: "dental-primary@example.invalid",
        access_token: "expired-access-token",
        refresh_token: "google-refresh-secret-A",
        expires_at: "2020-01-01T00:00:00.000Z",
        channel_id: "chan-dental-1",
        channel_token: "chan-secret-token-A-1234567890",
      },
    },
  });
  assert.equal(cfgRes.code, 200);
  assert.equal(cfgRes.data.ok, true);

  // Owner GET never leaks raw tokens or channel secrets, and stays needs_attention until verified
  const getA = await invoke(calendarApi, { method: "GET", key: keyA });
  assert.equal(getA.code, 200);
  assert.equal(getA.data.config.provider, "google");
  assert.equal(getA.data.config.connection_state, "needs_attention");
  assert.equal(getA.data.config.connected, false);
  const serializedA = JSON.stringify(getA.data);
  assert.doesNotMatch(serializedA, /google-refresh-secret-A|expired-access-token|chan-secret-token-A/);

  // Stored blob encrypts tokens at rest
  for (const [k, v] of records.entries()) {
    if (k.includes("/calendar/config.json")) {
      assert.doesNotMatch(v.value, /google-refresh-secret-A|expired-access-token|chan-secret-token-A/);
    }
  }

  // Tenant B remains unconfigured -> honest callback fallback
  const getB = await invoke(calendarApi, { method: "GET", key: keyB });
  assert.equal(getB.code, 200);
  assert.equal(getB.data.config.provider, "none");

  // Provider HTTP double for Google OAuth + Calendar API v3
  const gcalEvents = new Map();
  let busySlots = [
    { start: "2027-01-04T15:00:00Z", end: "2027-01-04T16:00:00Z" }, // 9-10 AM CST busy
  ];
  let tokenRefreshes = 0;
  let insertCount = 0;
  let currentSyncToken = "sync-tok-1";
  let force410OnSync = false;
  let forceFreeBusyError = false;

  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token") {
      tokenRefreshes++;
      return jsonResp(200, {
        access_token: "fresh-google-token-" + tokenRefreshes,
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    assert.equal(opts.headers.Authorization, "Bearer fresh-google-token-" + tokenRefreshes);

    if (u.hostname === "www.googleapis.com" && u.pathname === "/calendar/v3/freeBusy") {
      const reqBody = JSON.parse(opts.body);
      const calId = reqBody.items[0].id;
      if (forceFreeBusyError) {
        return jsonResp(200, {
          calendars: { [calId]: { busy: [], errors: [{ domain: "global", reason: "notFound" }] } },
        });
      }
      return jsonResp(200, { calendars: { [calId]: { busy: busySlots } } });
    }

    if (
      u.hostname === "www.googleapis.com" &&
      u.pathname === "/calendar/v3/calendars/" + encodeURIComponent("dental-primary@example.invalid") + "/events" &&
      opts.method === "POST"
    ) {
      insertCount++;
      const ev = JSON.parse(opts.body);
      assert.match(ev.id, /^[a-v0-9]{5,1024}$/, "Google event ID must be base32hex");
      if (gcalEvents.has(ev.id)) {
        return jsonResp(409, { error: { code: 409, message: "duplicate" } });
      }
      const saved = { ...ev, status: "confirmed", htmlLink: "https://calendar.google.com/event?eid=" + ev.id };
      gcalEvents.set(ev.id, saved);
      busySlots.push({ start: ev.start.dateTime, end: ev.end.dateTime });
      return jsonResp(200, saved);
    }

    const eventMatch = u.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/);
    if (u.hostname === "www.googleapis.com" && eventMatch) {
      const evId = decodeURIComponent(eventMatch[2]);
      if (opts.method === "GET") {
        const ev = gcalEvents.get(evId);
        return ev ? jsonResp(200, ev) : jsonResp(404, { error: { code: 404 } });
      }
      if (opts.method === "PATCH") {
        const ev = gcalEvents.get(evId);
        if (!ev) return jsonResp(404, { error: { code: 404 } });
        const patch = JSON.parse(opts.body);
        const updated = { ...ev, ...patch };
        gcalEvents.set(evId, updated);
        return jsonResp(200, updated);
      }
      if (opts.method === "DELETE") {
        const ev = gcalEvents.get(evId);
        if (!ev) return jsonResp(410, { error: { code: 410 } });
        gcalEvents.set(evId, { ...ev, status: "cancelled" });
        return jsonResp(204, null);
      }
    }

    if (
      u.hostname === "www.googleapis.com" &&
      u.pathname === "/calendar/v3/calendars/" + encodeURIComponent("dental-primary@example.invalid") + "/events" &&
      (!opts.method || opts.method === "GET")
    ) {
      const syncTok = u.searchParams.get("syncToken");
      if (syncTok) {
        // Official Google Calendar API rejects timeMin/timeMax/orderBy alongside syncToken
        assert.equal(u.searchParams.has("timeMin"), false);
        assert.equal(u.searchParams.has("timeMax"), false);
        assert.equal(u.searchParams.has("orderBy"), false);
        if (force410OnSync) {
          force410OnSync = false;
          return jsonResp(410, { error: { code: 410, message: "Sync token is no longer valid" } });
        }
      }
      currentSyncToken = "sync-tok-" + (tokenRefreshes + gcalEvents.size + 1);
      return jsonResp(200, {
        items: [...gcalEvents.values()],
        nextSyncToken: currentSyncToken,
      });
    }

    throw new Error("unexpected fetch: " + url);
  };

  const verA = await invoke(calendarApi, { method: "POST", key: keyA, body: { action: "verify" } });
  assert.equal(verA.code, 200);
  assert.equal(verA.data.verified, true);
  assert.equal(tokenRefreshes, 1);

  async function callRetell(payload, secret = "retell-test-secret", ts = Date.now()) {
    const raw = JSON.stringify(payload);
    return invoke(retellScheduleApi, {
      method: "POST",
      raw,
      headers: { "x-retell-signature": signRetell(raw, secret, ts) },
    });
  }

  // Auth & tenant binding checks on Retell custom function
  const badSig = await callRetell({ name: "schedule_appointment", call: { call_id: "c1", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" }, args: { action: "check_availability", date: "2027-01-04" } }, "wrong-key");
  assert.equal(badSig.code, 401);

  const staleSig = await callRetell({ name: "schedule_appointment", call: { call_id: "c1", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" }, args: { action: "check_availability", date: "2027-01-04" } }, "retell-test-secret", Date.now() - 10 * 60 * 1000);
  assert.equal(staleSig.code, 401);

  // Wrong phone number for agent_dental -> rejected (403)
  const wrongNumber = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c1", agent_id: "agent_dental", to_number: "+16015550222", direction: "inbound" },
    args: { action: "check_availability", date: "2027-01-04" },
  });
  assert.equal(wrongNumber.code, 403);

  // Tenant B tries to spoof business_id in args -> ignored; gets callback_fallback because Tenant B has no calendar
  const spoofAttempt = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_b1", agent_id: "agent_plumbing", to_number: "+16015550222", direction: "inbound" },
    args: { action: "check_availability", date: "2027-01-04", business_id: "spoofed-tenant-a" },
  });
  assert.equal(spoofAttempt.code, 200);
  assert.equal(spoofAttempt.data.status, "callback_fallback");

  // Google freeBusy per-calendar errors[] must NEVER be treated as free!
  forceFreeBusyError = true;
  const errCheck = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a0", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" },
    args: { action: "check_availability", date: "2027-01-04" },
  });
  assert.equal(errCheck.code, 200);
  assert.equal(errCheck.data.status, "uncertain");
  assert.equal(errCheck.data.booked, false);
  forceFreeBusyError = false;

  // Check availability on Monday 2027-01-04 (9 AM CST is busy -> 10 AM & 11 AM CST available)
  const avail = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a1", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" },
    args: { action: "check_availability", date: "2027-01-04" },
  });
  assert.equal(avail.code, 200);
  assert.equal(avail.data.status, "available");
  assert.equal(avail.data.slots.length, 2);
  assert.equal(avail.data.slots[0].start_utc, "2027-01-04T16:00:00.000Z"); // 10:00 AM CST
  assert.equal(tokenRefreshes, 1);

  // Booking without explicit confirmation -> needs_confirmation, no write
  const unconfirmed = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a1", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" },
    args: { action: "book", start_utc: "2027-01-04T16:00:00.000Z", caller_name: "Jordan Lee", confirmed: false },
  });
  assert.equal(unconfirmed.data.booked, false);
  assert.equal(unconfirmed.data.status, "needs_confirmation");
  assert.equal(insertCount, 0);

  // Stale slot check: 9 AM CST (15:00Z) is already busy -> rejected with slot_unavailable + refreshed slots
  const staleBook = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a1", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" },
    args: { action: "book", start_utc: "2027-01-04T15:00:00.000Z", caller_name: "Jordan Lee", confirmed: true },
  });
  assert.equal(staleBook.data.booked, false);
  assert.equal(staleBook.data.status, "slot_unavailable");
  assert.ok(staleBook.data.slots.length >= 1);
  assert.equal(insertCount, 0);

  // Confirm valid booking at 10 AM CST (16:00Z)
  const booked = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a1", agent_id: "agent_dental", to_number: "+16015550111", from_number: "+16015559999", direction: "inbound" },
    args: { action: "book", start_utc: "2027-01-04T16:00:00.000Z", caller_name: "Jordan Lee", service_note: "Routine cleaning", confirmed: true },
  });
  assert.equal(booked.code, 200);
  assert.equal(booked.data.booked, true);
  assert.equal(booked.data.status, "confirmed");
  assert.ok(booked.data.booking_id);
  assert.ok(booked.data.confirmation_code);
  assert.ok(booked.data.external_conflict_disclaimer);
  assert.equal(insertCount, 1);

  // Exact replay of same call_id + slot returns idempotent result without second provider insert
  const replay = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a1", agent_id: "agent_dental", to_number: "+16015550111", from_number: "+16015559999", direction: "inbound" },
    args: { action: "book", start_utc: "2027-01-04T16:00:00.000Z", caller_name: "Jordan Lee", service_note: "Routine cleaning", confirmed: true },
  });
  assert.equal(replay.data.booked, true);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.booking_id, booked.data.booking_id);
  assert.equal(insertCount, 1);

  // Tenant B cannot see or cancel Tenant A's booking
  const crossCancel = await invoke(calendarApi, {
    method: "POST",
    key: keyB,
    body: { action: "cancel", booking_id: booked.data.booking_id },
  });
  assert.equal(crossCancel.code, 404);

  // Reschedule Tenant A's booking from 10 AM CST (16:00Z) to 11 AM CST (17:00Z)
  const rescheduled = await callRetell({
    name: "schedule_appointment",
    call: { call_id: "c_a1", agent_id: "agent_dental", to_number: "+16015550111", direction: "inbound" },
    args: { action: "reschedule", booking_id: booked.data.booking_id, start_utc: "2027-01-04T17:00:00.000Z", confirmed: true },
  });
  assert.equal(rescheduled.code, 200);
  assert.equal(rescheduled.data.status, "rescheduled");
  assert.equal(rescheduled.data.start_utc, "2027-01-04T17:00:00.000Z");

  // Initial sync stores syncToken
  const sync1 = await invoke(calendarApi, { method: "POST", key: keyA, body: { action: "sync" } });
  assert.equal(sync1.code, 200);
  assert.equal(sync1.data.ok, true);

  // Simulate external cancellation in Google Calendar + expired syncToken (410 Gone recovery) via signed Google push webhook
  const [evId, evObj] = [...gcalEvents.entries()][0];
  gcalEvents.set(evId, { ...evObj, status: "cancelled" });
  force410OnSync = true;

  // Wrong Google channel token rejected
  const badPush = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "google" },
    headers: {
      "x-goog-channel-id": "chan-dental-1",
      "x-goog-channel-token": "wrong-token",
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "2",
    },
  });
  assert.equal(badPush.code, 401);

  // Valid Google push notification triggers sync + 410 full-resync recovery
  const goodPush = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "google" },
    headers: {
      "x-goog-channel-id": "chan-dental-1",
      "x-goog-channel-token": "chan-secret-token-A-1234567890",
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "2",
    },
  });
  assert.equal(goodPush.code, 200);
  assert.equal(goodPush.data.recovered_from_410, true);

  // Owner GET now reflects externally cancelled status
  const afterSync = await invoke(calendarApi, { method: "GET", key: keyA });
  assert.equal(afterSync.data.bookings[0].status, "cancelled_external");
  assert.equal(afterSync.data.bookings[0].sync_status, "synced");

  // Duplicate Google push message number is deduplicated
  const dupPush = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "google" },
    headers: {
      "x-goog-channel-id": "chan-dental-1",
      "x-goog-channel-token": "chan-secret-token-A-1234567890",
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "2",
    },
  });
  assert.equal(dupPush.code, 200);
  assert.equal(dupPush.data.duplicate, true);
});

test("Calendly per-business booking, missing-detail fallback, uncertain outcome recovery, safe reschedule, signed webhook, and preview safety", async (t) => {
  setupEnv(t);
  makeMemoryBlob();

  const key = await store.connect(
    { name: "Main Street Salon", owner_email: "salon@example.invalid", phone_number: "+16015550333" },
    "agent_salon",
  );

  const signingKey = "calendly-webhook-signing-key-99999";
  const eventTypeUri = "https://api.calendly.com/event_types/ET_SALON_1";
  const userUri = "https://api.calendly.com/users/USER_SALON_1";

  const cfg = await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "calendly",
      enabled: true,
      timezone: "America/New_York",
      duration_minutes: 30,
      calendly: {
        event_type_uri: eventTypeUri,
        user_uri: userUri,
        access_token: "calendly-access-token-1",
        webhook_signing_key: signingKey,
      },
    },
  });
  assert.equal(cfg.code, 200);

  let availableTimes = [
    { status: "available", invitees_remaining: 1, start_time: "2027-01-05T15:00:00Z" },
    { status: "available", invitees_remaining: 1, start_time: "2027-01-05T16:00:00Z" },
  ];
  const scheduledEvents = new Map();
  let inviteeCreates = 0;
  let forceTimeoutOnCreate = false;
  let forceCancelFailure = false;

  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    assert.equal(u.hostname, "api.calendly.com");
    assert.equal(opts.headers.Authorization, "Bearer calendly-access-token-1");

    if (u.pathname === "/event_type_available_times") {
      return jsonResp(200, { collection: availableTimes });
    }
    if (u.pathname === "/invitees" && opts.method === "POST") {
      inviteeCreates++;
      const payload = JSON.parse(opts.body);
      if (forceTimeoutOnCreate) {
        return jsonResp(504, { title: "Gateway Timeout" });
      }
      const match = availableTimes.find((s) => s.start_time === payload.start_time);
      if (!match) {
        return jsonResp(400, { title: "Invalid Argument", message: "start_time is no longer available" });
      }
      availableTimes = availableTimes.filter((s) => s.start_time !== payload.start_time);
      const evUuid = "EV_" + inviteeCreates;
      const evUri = "https://api.calendly.com/scheduled_events/" + evUuid;
      const invUri = evUri + "/invitees/INV_" + inviteeCreates;
      scheduledEvents.set(evUuid, {
        uri: evUri,
        status: "active",
        start_time: payload.start_time,
        end_time: new Date(Date.parse(payload.start_time) + 30 * 60000).toISOString(),
        invitee: { uri: invUri, email: payload.invitee.email, name: payload.invitee.name },
      });
      return jsonResp(201, {
        resource: {
          uri: invUri,
          event: evUri,
          email: payload.invitee.email,
          name: payload.invitee.name,
          timezone: payload.invitee.timezone,
          cancel_url: "https://calendly.com/cancellations/" + evUuid,
          reschedule_url: "https://calendly.com/reschedulings/" + evUuid,
        },
      });
    }
    const cancelMatch = u.pathname.match(/^\/scheduled_events\/([^/]+)\/cancellation$/);
    if (cancelMatch && opts.method === "POST") {
      if (forceCancelFailure) return jsonResp(503, { message: "temporary outage" });
      const ev = scheduledEvents.get(cancelMatch[1]);
      if (!ev) return jsonResp(404, { message: "not found" });
      ev.status = "canceled";
      return jsonResp(201, { resource: { canceled_by: "owner", reason: "Rescheduled" } });
    }
    if (u.pathname === "/scheduled_events") {
      return jsonResp(200, {
        collection: [...scheduledEvents.values()],
        pagination: { next_page_token: null },
      });
    }
    throw new Error("unexpected calendly fetch: " + url);
  };

  const verCal = await invoke(calendarApi, { method: "POST", key, body: { action: "verify" } });
  assert.equal(verCal.code, 200);
  assert.equal(verCal.data.verified, true);

  async function callRetell(args, callId = "call_salon_1") {
    const raw = JSON.stringify({
      name: "schedule_appointment",
      call: { call_id: callId, agent_id: "agent_salon", to_number: "+16015550333", direction: "inbound" },
      args,
    });
    return invoke(retellScheduleApi, {
      method: "POST",
      raw,
      headers: { "x-retell-signature": signRetell(raw, "retell-test-secret") },
    });
  }

  // Missing caller email for Calendly -> honest needs_details fallback (never fabricates email!)
  const missingEmail = await callRetell({
    action: "book",
    start_utc: "2027-01-05T15:00:00Z",
    caller_name: "Sam Rivera",
    confirmed: true,
  });
  assert.equal(missingEmail.data.booked, false);
  assert.equal(missingEmail.data.status, "needs_details");
  assert.ok(missingEmail.data.missing.includes("caller_email"));
  assert.equal(inviteeCreates, 0);

  // Uncertain provider timeout -> NEVER claims booked; records needs_reconciliation
  forceTimeoutOnCreate = true;
  const uncertain = await callRetell(
    {
      action: "book",
      start_utc: "2027-01-05T15:00:00Z",
      caller_name: "Sam Rivera",
      caller_email: "sam@example.invalid",
      caller_timezone: "America/New_York",
      confirmed: true,
    },
    "call_timeout_1",
  );
  assert.equal(uncertain.data.booked, false);
  assert.equal(uncertain.data.status, "uncertain");
  assert.equal(uncertain.data.sync_status, "needs_reconciliation");
  forceTimeoutOnCreate = false;

  // Successful Calendly booking
  const okBook = await callRetell(
    {
      action: "book",
      start_utc: "2027-01-05T15:00:00Z",
      caller_name: "Sam Rivera",
      caller_email: "sam@example.invalid",
      caller_timezone: "America/New_York",
      confirmed: true,
    },
    "call_ok_1",
  );
  assert.equal(okBook.data.booked, true);
  assert.equal(okBook.data.status, "confirmed");
  assert.equal(okBook.data.provider, "calendly");

  // Safe two-phase Calendly reschedule when old cancel fails: new slot booked, old flagged needs_reconciliation
  forceCancelFailure = true;
  const resched = await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "reschedule",
      booking_id: okBook.data.booking_id,
      start_utc: "2027-01-05T16:00:00Z",
    },
  });
  assert.equal(resched.code, 200);
  assert.equal(resched.data.status, "rescheduled");
  assert.equal(resched.data.sync_status, "needs_reconciliation");
  forceCancelFailure = false;

  // Calendly signed webhook verification: reject tampered & stale, accept valid invitee.canceled
  const cancelPayload = JSON.stringify({
    event: "invitee.canceled",
    created_at: "2027-01-05T12:00:00.000Z",
    created_by: userUri,
    payload: {
      uri: resched.data.booking.provider_invitee_uri,
      event: resched.data.booking.provider_event_uri,
      rescheduled: false,
      cancellation: { reason: "Caller changed plans" },
    },
  });
  const badWebhook = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "calendly" },
    raw: cancelPayload,
    headers: { "calendly-webhook-signature": signCalendly(cancelPayload, "wrong-signing-key") },
  });
  assert.equal(badWebhook.code, 401);

  const staleWebhook = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "calendly" },
    raw: cancelPayload,
    headers: {
      "calendly-webhook-signature": signCalendly(cancelPayload, signingKey, Math.floor(Date.now() / 1000) - 600),
    },
  });
  assert.equal(staleWebhook.code, 401);

  const validWebhook = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "calendly" },
    raw: cancelPayload,
    headers: { "calendly-webhook-signature": signCalendly(cancelPayload, signingKey) },
  });
  assert.equal(validWebhook.code, 200);
  assert.equal(validWebhook.data.ok, true);

  const view = await invoke(calendarApi, { method: "GET", key });
  const updated = view.data.bookings.find((b) => b.id === okBook.data.booking_id);
  assert.equal(updated.status, "cancelled_external");

  // Preview safety check on all scheduling endpoints
  process.env.VERCEL_ENV = "preview";
  for (const fn of [calendarApi, retellScheduleApi, webhookApi]) {
    const p = await invoke(fn, { method: "POST", key, body: { action: "sync" } });
    assert.equal(p.code, 403);
    assert.equal(p.data.error, "preview_only");
  }
});

test("Google 409 idempotent recovery, uncertain sync reconciliation, external reschedule, OAuth invalid_grant, cross-call code check, and Retell DST guard", async (t) => {
  setupEnv(t);
  makeMemoryBlob();
  const google = require("../lib/calendar-google");

  const key = await store.connect(
    { name: "Harbor Auto Repair", owner_email: "auto@example.invalid", phone_number: "+16015550444" },
    "agent_auto",
  );
  await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      timezone: "America/Chicago",
      duration_minutes: 60,
      lead_minutes: 0,
      google: {
        calendar_id: "auto@example.invalid",
        access_token: "auto-token-1",
        refresh_token: "auto-refresh-1",
        expires_at: "2099-01-01T00:00:00.000Z",
      },
    },
  });

  const events = new Map();
  let mode = "timeout_after_write";
  let revokeOauth = false;

  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token") {
      if (revokeOauth) return jsonResp(400, { error: "invalid_grant" });
      return jsonResp(200, { access_token: "refreshed-auto", expires_in: 3600 });
    }
    if (u.pathname === "/calendar/v3/freeBusy") {
      return jsonResp(200, { calendars: { "auto@example.invalid": { busy: [] } } });
    }
    if (u.pathname.endsWith("/events") && opts.method === "POST") {
      const ev = JSON.parse(opts.body);
      if (mode === "timeout_after_write") {
        // Provider created the event right as the HTTP response timed out
        events.set(ev.id, { ...ev, status: "confirmed" });
        return jsonResp(504, { error: { code: 504 } });
      }
      if (mode === "conflict_409") {
        events.set(ev.id, { ...ev, status: "confirmed", htmlLink: "https://calendar.google.com/e/" + ev.id });
        return jsonResp(409, { error: { code: 409 } });
      }
      events.set(ev.id, { ...ev, status: "confirmed" });
      return jsonResp(200, { ...ev, status: "confirmed" });
    }
    const evMatch = u.pathname.match(/\/events\/([^/]+)$/);
    if (evMatch && (!opts.method || opts.method === "GET")) {
      if (mode === "timeout_after_write") return jsonResp(503, { error: { code: 503 } });
      const ev = events.get(decodeURIComponent(evMatch[1]));
      return ev ? jsonResp(200, ev) : jsonResp(404, {});
    }
    if (evMatch && opts.method === "DELETE") {
      const ev = events.get(decodeURIComponent(evMatch[1]));
      if (ev) ev.status = "cancelled";
      return jsonResp(204, null);
    }
    if (u.pathname.endsWith("/events") && (!opts.method || opts.method === "GET")) {
      return jsonResp(200, { items: [...events.values()], nextSyncToken: "auto-sync-1" });
    }
    throw new Error("unexpected fetch: " + url);
  };

  const verAuto = await invoke(calendarApi, { method: "POST", key, body: { action: "verify" } });
  assert.equal(verAuto.code, 200);
  assert.equal(verAuto.data.verified, true);

  async function retellCall(args, callId = "call_auto_1") {
    const raw = JSON.stringify({
      name: "schedule_appointment",
      call: { call_id: callId, agent_id: "agent_auto", to_number: "+16015550444", direction: "inbound" },
      args,
    });
    return invoke(retellScheduleApi, {
      method: "POST",
      raw,
      headers: { "x-retell-signature": signRetell(raw, "retell-test-secret") },
    });
  }

  // 1. Retell DST gap & DST overlap rejected honestly before any provider write
  const dstGap = await retellCall({
    action: "book",
    date: "2026-03-08",
    time: "02:30",
    caller_name: "Taylor",
    confirmed: true,
  });
  assert.equal(dstGap.data.booked, false);
  assert.equal(dstGap.data.error, "dst_nonexistent_time");

  const dstAmb = await retellCall({
    action: "book",
    date: "2026-11-01",
    time: "01:30",
    caller_name: "Taylor",
    confirmed: true,
  });
  assert.equal(dstAmb.data.booked, false);
  assert.equal(dstAmb.data.error, "dst_ambiguous_time");
  assert.equal(dstAmb.data.candidates.length, 2);

  // 2. Timeout after provider write -> recorded as uncertain; subsequent sync reconciles it to confirmed!
  const timedOut = await retellCall({
    action: "book",
    start_utc: "2027-01-06T15:00:00.000Z",
    caller_name: "Alex Chen",
    confirmed: true,
  });
  assert.equal(timedOut.data.booked, false);
  assert.equal(timedOut.data.status, "uncertain");
  assert.equal(timedOut.data.sync_status, "needs_reconciliation");

  mode = "normal";
  const syncReconcile = await invoke(calendarApi, { method: "POST", key, body: { action: "sync" } });
  assert.equal(syncReconcile.code, 200);
  assert.equal(syncReconcile.data.updated, 1);

  let view = await invoke(calendarApi, { method: "GET", key });
  const b1 = view.data.bookings.find((b) => b.id === timedOut.data.booking_id);
  assert.equal(b1.status, "confirmed");
  assert.equal(b1.sync_status, "synced");

  // 3. External reschedule in Google Calendar detected by sync
  const ev1 = events.get(b1.provider_event_id);
  ev1.start = { dateTime: "2027-01-06T11:00:00-06:00", timeZone: "America/Chicago" };
  ev1.end = { dateTime: "2027-01-06T12:00:00-06:00", timeZone: "America/Chicago" };
  await invoke(calendarApi, { method: "POST", key, body: { action: "sync" } });
  view = await invoke(calendarApi, { method: "GET", key });
  const b1Moved = view.data.bookings.find((b) => b.id === b1.id);
  assert.equal(b1Moved.status, "rescheduled");
  assert.equal(b1Moved.start_utc, "2027-01-06T17:00:00.000Z");

  // 4. Google 409 Conflict on deterministic base32hex ID recovers existing event idempotently
  mode = "conflict_409";
  const recovered = await retellCall(
    {
      action: "book",
      start_utc: "2027-01-06T18:00:00.000Z",
      caller_name: "Pat Morgan",
      confirmed: true,
    },
    "call_auto_409",
  );
  assert.equal(recovered.data.booked, true);
  assert.equal(recovered.data.status, "confirmed");
  assert.equal(
    recovered.data.provider_event_id,
    google.deterministicEventId(b1.business_id, "book:call_auto_409:2027-01-06T18:00:00.000Z"),
  );

  // 5. Cross-call security within same tenant: another call_id cannot cancel without confirmation_code
  const noCodeCancel = await retellCall(
    { action: "cancel", booking_id: recovered.data.booking_id },
    "call_different_caller",
  );
  assert.equal(noCodeCancel.data.status, "needs_details");
  assert.ok(noCodeCancel.data.missing.includes("confirmation_code"));

  const withCodeCancel = await retellCall(
    {
      action: "cancel",
      booking_id: recovered.data.booking_id,
      confirmation_code: recovered.data.confirmation_code,
    },
    "call_different_caller",
  );
  assert.equal(withCodeCancel.data.status, "cancelled");

  // 6. OAuth invalid_grant revocation marks config reauth_required and degrades honestly
  await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      google: {
        calendar_id: "auto@example.invalid",
        access_token: "expired",
        refresh_token: "revoked-refresh",
        expires_at: "2020-01-01T00:00:00.000Z",
      },
    },
  });
  revokeOauth = true;
  const syncFail = await invoke(calendarApi, { method: "POST", key, body: { action: "sync" } });
  assert.equal(syncFail.code, 503);
  assert.equal(syncFail.data.reauth, true);
  const afterRevoke = await invoke(calendarApi, { method: "GET", key });
  assert.equal(afterRevoke.data.config.last_sync_status, "reauth_required");
});

test("Calendly sync reconciliation of uncertain booking, duplicate webhook dedup, and race-condition stale-slot rejection", async (t) => {
  setupEnv(t);
  makeMemoryBlob();
  const key = await store.connect(
    { name: "Pinecrest Tutoring", owner_email: "tutor@example.invalid", phone_number: "+16015550555" },
    "agent_tutor",
  );
  const signingKey = "calendly-signing-secret-tutor-12345";
  const userUri = "https://api.calendly.com/users/USER_TUTOR_1";
  const eventTypeUri = "https://api.calendly.com/event_types/ET_TUTOR_1";

  await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "calendly",
      enabled: true,
      timezone: "America/Los_Angeles",
      duration_minutes: 45,
      calendly: {
        event_type_uri: eventTypeUri,
        user_uri: userUri,
        access_token: "tutor-cal-tok",
        webhook_signing_key: signingKey,
      },
    },
  });

  let raceReject = false;
  const remoteEvents = [];
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === "/event_type_available_times") {
      return jsonResp(200, {
        collection: [{ status: "available", invitees_remaining: 1, start_time: "2027-01-07T18:00:00Z" }],
      });
    }
    if (u.pathname === "/invitees" && opts.method === "POST") {
      if (raceReject) {
        return jsonResp(409, { title: "Conflict", message: "Slot just taken" });
      }
      // Simulate timeout even though Calendly created the event
      remoteEvents.push({
        uri: "https://api.calendly.com/scheduled_events/EV_RACE_1",
        status: "active",
        start_time: "2027-01-07T18:00:00Z",
        invitee: { uri: "https://api.calendly.com/scheduled_events/EV_RACE_1/invitees/INV_1", email: "jamie@example.invalid" },
      });
      return jsonResp(503, { message: "edge timeout" });
    }
    if (u.pathname === "/scheduled_events") {
      return jsonResp(200, { collection: remoteEvents, pagination: { next_page_token: null } });
    }
    throw new Error("unexpected calendly fetch: " + url);
  };

  const verTutor = await invoke(calendarApi, { method: "POST", key, body: { action: "verify" } });
  assert.equal(verTutor.code, 200);
  assert.equal(verTutor.data.verified, true);

  async function retellCall(args, callId) {
    const raw = JSON.stringify({
      name: "schedule_appointment",
      call: { call_id: callId, agent_id: "agent_tutor", to_number: "+16015550555", direction: "inbound" },
      args,
    });
    return invoke(retellScheduleApi, {
      method: "POST",
      raw,
      headers: { "x-retell-signature": signRetell(raw, "retell-test-secret") },
    });
  }

  // Race-condition 409 on POST /invitees -> slot_unavailable
  raceReject = true;
  const stale = await retellCall(
    {
      action: "book",
      start_utc: "2027-01-07T18:00:00Z",
      caller_name: "Jamie",
      caller_email: "jamie@example.invalid",
      caller_timezone: "America/Los_Angeles",
      confirmed: true,
    },
    "call_race_409",
  );
  assert.equal(stale.data.booked, false);
  assert.equal(stale.data.status, "slot_unavailable");
  raceReject = false;

  // 503 uncertain -> polling sync reconciles it to confirmed
  const unc = await retellCall(
    {
      action: "book",
      start_utc: "2027-01-07T18:00:00Z",
      caller_name: "Jamie",
      caller_email: "jamie@example.invalid",
      caller_timezone: "America/Los_Angeles",
      confirmed: true,
    },
    "call_race_503",
  );
  assert.equal(unc.data.status, "uncertain");

  const synced = await invoke(calendarApi, { method: "POST", key, body: { action: "sync" } });
  assert.equal(synced.code, 200);
  assert.equal(synced.data.updated, 1);

  const afterSync = await invoke(calendarApi, { method: "GET", key });
  const rec = afterSync.data.bookings.find((b) => b.id === unc.data.booking_id);
  assert.equal(rec.status, "confirmed");
  assert.equal(rec.provider_event_id, "EV_RACE_1");

  // Duplicate Calendly webhook delivery is deduplicated
  const hookBody = JSON.stringify({
    event: "invitee.canceled",
    created_at: "2027-01-07T15:00:00Z",
    created_by: userUri,
    payload: { uri: rec.provider_invitee_uri, event: rec.provider_event_uri, rescheduled: false },
  });
  const sig = signCalendly(hookBody, signingKey);
  const first = await invoke(webhookApi, { method: "POST", query: { provider: "calendly" }, raw: hookBody, headers: { "calendly-webhook-signature": sig } });
  assert.equal(first.code, 200);
  assert.equal(first.data.matched, true);
  const second = await invoke(webhookApi, { method: "POST", query: { provider: "calendly" }, raw: hookBody, headers: { "calendly-webhook-signature": sig } });
  assert.equal(second.code, 200);
  assert.equal(second.data.duplicate, true);
});

test("Google official-doc acceptance: read-back on uncertain write, 409 mismatch conflict, pagination checkpoint safety, scoped 410, channel renewal, external overlap conflict", async (t) => {
  setupEnv(t);
  makeMemoryBlob();
  process.env.NM_PUBLIC_URL = "https://never-miss.example.invalid";

  const key = await store.connect(
    { name: "Summit Electrical", owner_email: "elec@example.invalid", phone_number: "+16015550666" },
    "agent_elec",
  );
  await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      timezone: "America/Chicago",
      duration_minutes: 60,
      lead_minutes: 0,
      google: {
        calendar_id: "elec@example.invalid",
        access_token: "elec-tok",
        refresh_token: "elec-ref",
        expires_at: "2099-01-01T00:00:00.000Z",
        channel_id: "chan-old-1",
        resource_id: "res-old-1",
        channel_token: "old-channel-token-12345678",
        watch_expiration: new Date(Date.now() + 3600_000).toISOString(), // expiring within 24h -> needs renewal
      },
    },
  });

  // Redacted GET surfaces channel_needs_renewal: true
  const initialGet = await invoke(calendarApi, { method: "GET", key });
  assert.equal(initialGet.data.config.google.channel_needs_renewal, true);

  const remoteEvents = new Map();
  let insertBehavior = "504_but_saved";
  let syncMode = "paginated_fail_page2";
  let stoppedChannels = [];
  let watchCalls = 0;
  let last410FullUrl = null;
  let listCalls = 0;

  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === "/calendar/v3/freeBusy") {
      return jsonResp(200, { calendars: { "elec@example.invalid": { busy: [] } } });
    }
    if (u.pathname.endsWith("/events/watch") && opts.method === "POST") {
      watchCalls++;
      const body = JSON.parse(opts.body);
      assert.equal(body.type, "web_hook");
      assert.equal(body.address, "https://never-miss.example.invalid/api/calendar-webhook?provider=google");
      return jsonResp(200, {
        id: body.id,
        resourceId: "res-new-" + watchCalls,
        expiration: String(Date.now() + 7 * 86400_000),
      });
    }
    if (u.pathname === "/calendar/v3/channels/stop" && opts.method === "POST") {
      stoppedChannels.push(JSON.parse(opts.body));
      return jsonResp(204, null);
    }
    if (u.pathname.endsWith("/events") && opts.method === "POST") {
      const ev = JSON.parse(opts.body);
      if (insertBehavior === "504_but_saved") {
        remoteEvents.set(ev.id, { ...ev, status: "confirmed", htmlLink: "https://calendar.google.com/e/" + ev.id });
        return jsonResp(504, { error: { code: 504 } });
      }
      if (insertBehavior === "409_mismatch_collision") {
        // Colliding event belongs to a different booking/call -> must NOT claim confirmed!
        remoteEvents.set(ev.id, {
          id: ev.id,
          status: "confirmed",
          start: { dateTime: "2027-02-01T10:00:00-06:00" },
          end: { dateTime: "2027-02-01T11:00:00-06:00" },
          extendedProperties: { private: { nm_business_id: "other-biz", nm_call_id: "other-call" } },
        });
        return jsonResp(409, { error: { code: 409 } });
      }
      remoteEvents.set(ev.id, { ...ev, status: "confirmed" });
      return jsonResp(200, { ...ev, status: "confirmed" });
    }
    const evMatch = u.pathname.match(/\/events\/([^/]+)$/);
    if (evMatch && (!opts.method || opts.method === "GET")) {
      const ev = remoteEvents.get(decodeURIComponent(evMatch[1]));
      return ev ? jsonResp(200, ev) : jsonResp(404, { error: { code: 404 } });
    }
    if (u.pathname.endsWith("/events") && (!opts.method || opts.method === "GET")) {
      listCalls++;
      const pageToken = u.searchParams.get("pageToken");
      const syncToken = u.searchParams.get("syncToken");
      if (syncMode === "paginated_fail_page2") {
        if (!pageToken) {
          return jsonResp(200, { items: [...remoteEvents.values()], nextPageToken: "pg2" });
        }
        return jsonResp(503, { error: { code: 503 } });
      }
      if (syncMode === "paginated_ok") {
        if (!pageToken) {
          return jsonResp(200, { items: [[...remoteEvents.values()][0]].filter(Boolean), nextPageToken: "pg2" });
        }
        return jsonResp(200, {
          items: [
            // External overlapping event written by someone else at the exact same slot!
            {
              id: "extwriter999",
              status: "confirmed",
              transparency: "opaque",
              start: { dateTime: "2027-01-08T15:00:00Z" },
              end: { dateTime: "2027-01-08T16:00:00Z" },
            },
          ],
          nextSyncToken: "ckpt-after-page2",
        });
      }
      if (syncMode === "410_scoped") {
        if (syncToken) return jsonResp(410, { error: { code: 410 } });
        last410FullUrl = u.toString();
        assert.ok(u.searchParams.get("timeMin"), "410 full reconciliation must be timeMin-scoped");
        assert.equal(u.searchParams.get("showDeleted"), "true");
        return jsonResp(200, { items: [...remoteEvents.values()], nextSyncToken: "ckpt-post-410" });
      }
    }
    throw new Error("unexpected fetch: " + url);
  };

  const verElec = await invoke(calendarApi, { method: "POST", key, body: { action: "verify" } });
  assert.equal(verElec.code, 200);
  assert.equal(verElec.data.verified, true);

  async function callRetell(args, callId) {
    const raw = JSON.stringify({
      name: "schedule_appointment",
      call: { call_id: callId, agent_id: "agent_elec", to_number: "+16015550666", direction: "inbound" },
      args,
    });
    return invoke(retellScheduleApi, {
      method: "POST",
      raw,
      headers: { "x-retell-signature": signRetell(raw, "retell-test-secret") },
    });
  }

  // 1. 409 mismatch collision is NEVER treated as confirmed booking
  insertBehavior = "409_mismatch_collision";
  const collision = await callRetell(
    { action: "book", start_utc: "2027-01-08T14:00:00.000Z", caller_name: "Casey", confirmed: true },
    "call_collision_1",
  );
  assert.equal(collision.data.booked, false);
  assert.equal(collision.data.status, "uncertain");
  assert.equal(collision.data.sync_status, "conflict_detected");

  // 2. 504 on POST /events -> immediate read-back verifies Google actually saved our exact booking!
  insertBehavior = "504_but_saved";
  const readbackOk = await callRetell(
    { action: "book", start_utc: "2027-01-08T15:00:00.000Z", caller_name: "Morgan", confirmed: true },
    "call_readback_1",
  );
  assert.equal(readbackOk.data.booked, true);
  assert.equal(readbackOk.data.status, "confirmed");
  assert.equal(readbackOk.data.recovered_via_readback, true);
  assert.equal(readbackOk.data.atomic_conflict_free, false);

  // 3. Channel renewal registers new watch channel and stops old channel
  const renewed = await invoke(calendarApi, { method: "POST", key, body: { action: "renew_channel" } });
  assert.equal(renewed.code, 200);
  assert.equal(renewed.data.ok, true);
  assert.equal(watchCalls, 1);
  assert.equal(stoppedChannels.length, 1);
  assert.equal(stoppedChannels[0].id, "chan-old-1");
  assert.equal(stoppedChannels[0].resourceId, "res-old-1");

  // 4. Push notification with empty body & failed page-2 pagination does NOT advance syncToken OR webhook checkpoint!
  // Configure a known channel token for testing empty-body push retry semantics cleanly
  await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "google",
      enabled: true,
      google: {
        calendar_id: "elec@example.invalid",
        channel_id: "chan-known-retry",
        resource_id: "res-known-retry",
        channel_token: "known-push-token-1234567890",
      },
    },
  });
  syncMode = "paginated_fail_page2";
  const failPush = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "google" },
    raw: "",
    headers: {
      "x-goog-channel-id": "chan-known-retry",
      "x-goog-channel-token": "known-push-token-1234567890",
      "x-goog-resource-id": "res-known-retry",
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "10",
    },
  });
  assert.equal(failPush.code, 503);
  const afterFail = await invoke(calendarApi, { method: "GET", key });
  assert.equal(afterFail.data.config.google.has_sync_token, false, "syncToken must NOT advance on incomplete pagination");

  // 5. Retry of SAME Google message-number (10) after page-2 recovers succeeds, advances checkpoint, AND detects external overlap conflict!
  syncMode = "paginated_ok";
  const retryPush = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "google" },
    raw: "",
    headers: {
      "x-goog-channel-id": "chan-known-retry",
      "x-goog-channel-token": "known-push-token-1234567890",
      "x-goog-resource-id": "res-known-retry",
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "10",
    },
  });
  assert.equal(retryPush.code, 200);
  assert.equal(retryPush.data.duplicate, undefined);
  assert.equal(retryPush.data.conflicts_detected, 1);

  // Subsequent duplicate delivery of message-number 10 IS now deduplicated
  const dupAfterSuccess = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "google" },
    raw: "",
    headers: {
      "x-goog-channel-id": "chan-known-retry",
      "x-goog-channel-token": "known-push-token-1234567890",
      "x-goog-resource-id": "res-known-retry",
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "10",
    },
  });
  assert.equal(dupAfterSuccess.code, 200);
  assert.equal(dupAfterSuccess.data.duplicate, true);

  const afterOk = await invoke(calendarApi, { method: "GET", key });
  assert.equal(afterOk.data.config.google.has_sync_token, true);
  const bConflicted = afterOk.data.bookings.find((b) => b.id === readbackOk.data.booking_id);
  assert.equal(bConflicted.sync_status, "conflict_detected");
  assert.ok(bConflicted.conflict_event_ids.includes("extwriter999"));

  // 6. 410 Gone triggers timeMin-scoped full reconciliation
  syncMode = "410_scoped";
  const res410 = await invoke(calendarApi, { method: "POST", key, body: { action: "sync" } });
  assert.equal(res410.code, 200);
  assert.equal(res410.data.recovered_from_410, true);
  assert.ok(last410FullUrl && last410FullUrl.includes("timeMin="));
});

test("Calendly official-doc acceptance: exact raw-byte HMAC, per-subscription key selection, stable event dedup across changing signatures, required email+timezone, Retell raw-body & retry read-back", async (t) => {
  setupEnv(t);
  makeMemoryBlob();

  const key = await store.connect(
    { name: "Café Verde Wellness", owner_email: "verde@example.invalid", phone_number: "+16015550777" },
    "agent_verde",
  );
  const userUri = "https://api.calendly.com/users/USER_VERDE_1";
  const eventTypeUri = "https://api.calendly.com/event_types/ET_VERDE_1";
  const subKey1 = "calendly-sub-key-alpha-1234567890";
  const subKey2 = "calendly-sub-key-beta-0987654321";

  await invoke(calendarApi, {
    method: "POST",
    key,
    body: {
      action: "configure",
      provider: "calendly",
      enabled: true,
      timezone: "America/New_York",
      duration_minutes: 30,
      calendly: {
        event_type_uri: eventTypeUri,
        user_uri: userUri,
        access_token: "verde-tok",
        webhook_subscriptions: [
          { id: "sub_alpha", signing_key: subKey1 },
          { id: "sub_beta", signing_key: subKey2 },
        ],
      },
    },
  });

  let calendlyCalls = 0;
  let forceFirstTimeout = true;
  const remoteEvents = [];
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calendlyCalls++;
    if (u.pathname === "/event_type_available_times") {
      return jsonResp(200, {
        collection: [{ status: "available", invitees_remaining: 1, start_time: "2027-01-09T15:00:00Z" }],
      });
    }
    if (u.pathname === "/invitees" && opts.method === "POST") {
      const evUri = "https://api.calendly.com/scheduled_events/EV_VERDE_1";
      const invUri = evUri + "/invitees/INV_VERDE_1";
      if (forceFirstTimeout) {
        forceFirstTimeout = false;
        // Created remotely right before network timeout
        remoteEvents.push({
          uri: evUri,
          status: "active",
          start_time: "2027-01-09T15:00:00Z",
          invitee: { uri: invUri, email: "elena@example.invalid", name: "Elena Café" },
        });
        return jsonResp(504, { message: "timeout" });
      }
      return jsonResp(201, { resource: { uri: invUri, event: evUri } });
    }
    if (u.pathname === "/scheduled_events") {
      return jsonResp(200, { collection: remoteEvents, pagination: { next_page_token: null } });
    }
    throw new Error("unexpected fetch: " + url);
  };

  const verVerde = await invoke(calendarApi, { method: "POST", key, body: { action: "verify" } });
  assert.equal(verVerde.code, 200);
  assert.equal(verVerde.data.verified, true);
  calendlyCalls = 0;

  // 1. Calendly booking requires BOTH caller_email AND caller_timezone (never invents timezone!)
  const missingTzRaw = JSON.stringify({
    name: "schedule_appointment",
    call: { call_id: "c_v1", agent_id: "agent_verde", to_number: "+16015550777", direction: "inbound" },
    args: {
      action: "book",
      start_utc: "2027-01-09T15:00:00Z",
      caller_name: "Elena Café",
      caller_email: "elena@example.invalid",
      confirmed: true,
    },
  });
  const missingTz = await invoke(retellScheduleApi, {
    method: "POST",
    raw: missingTzRaw,
    headers: { "x-retell-signature": signRetell(missingTzRaw, "retell-test-secret") },
  });
  assert.equal(missingTz.data.booked, false);
  assert.equal(missingTz.data.status, "needs_details");
  assert.ok(missingTz.data.missing.includes("caller_timezone"));
  assert.equal(calendlyCalls, 0);

  // 2. Retell raw-body verification catches even a 1-space formatting tamper with same JSON semantics
  const origRaw = JSON.stringify({
    name: "schedule_appointment",
    call: { call_id: "c_v2", agent_id: "agent_verde", to_number: "+16015550777", direction: "inbound" },
    args: {
      action: "book",
      start_utc: "2027-01-09T15:00:00Z",
      caller_name: "Elena Café",
      caller_email: "elena@example.invalid",
      caller_timezone: "America/New_York",
      confirmed: true,
    },
  });
  const tamperedWhitespace = origRaw + " ";
  const tamperRes = await invoke(retellScheduleApi, {
    method: "POST",
    raw: tamperedWhitespace,
    headers: { "x-retell-signature": signRetell(origRaw, "retell-test-secret") },
  });
  assert.equal(tamperRes.code, 401);

  // 3. First attempt times out -> uncertain; Retell retry recovers via read-back without duplicate POST /invitees!
  const firstTry = await invoke(retellScheduleApi, {
    method: "POST",
    raw: origRaw,
    headers: { "x-retell-signature": signRetell(origRaw, "retell-test-secret") },
  });
  assert.equal(firstTry.data.booked, false);
  assert.equal(firstTry.data.status, "uncertain");

  const retryRes = await invoke(retellScheduleApi, {
    method: "POST",
    raw: origRaw,
    headers: { "x-retell-signature": signRetell(origRaw, "retell-test-secret") },
  });
  assert.equal(retryRes.data.booked, true);
  assert.equal(retryRes.data.status, "confirmed");
  assert.equal(retryRes.data.replayed, true);
  assert.equal(retryRes.data.recovered_via_readback, true);

  // 4. Calendly webhook with UTF-8 multi-byte raw body, selecting sub_beta's key, and deduplicating retry with NEW timestamp & NEW signature!
  const utf8Raw = JSON.stringify({
    event: "invitee.canceled",
    created_at: "2027-01-09T12:00:00Z",
    created_by: userUri,
    payload: {
      uri: "https://api.calendly.com/scheduled_events/EV_VERDE_1/invitees/INV_VERDE_1",
      event: "https://api.calendly.com/scheduled_events/EV_VERDE_1",
      name: "Elena Café — reschedule",
      rescheduled: false,
    },
  });
  const nowSec = Math.floor(Date.now() / 1000);
  // Signing with subKey1 against ?subscription=sub_beta MUST fail (wrong subscription key!)
  const wrongSub = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "calendly", subscription: "sub_beta" },
    raw: utf8Raw,
    headers: { "calendly-webhook-signature": signCalendly(utf8Raw, subKey1, nowSec) },
  });
  assert.equal(wrongSub.code, 401);

  // Delivery 1 signed with subKey2 at t=nowSec-5 -> accepted & matched
  const sig1 = signCalendly(utf8Raw, subKey2, nowSec - 5);
  const del1 = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "calendly", subscription: "sub_beta" },
    raw: utf8Raw,
    headers: { "calendly-webhook-signature": sig1 },
  });
  assert.equal(del1.code, 200);
  assert.equal(del1.data.matched, true);

  // Delivery 2 of SAME event with DIFFERENT timestamp (nowSec) & DIFFERENT signature -> deduplicated by stable event identity!
  const sig2 = signCalendly(utf8Raw, subKey2, nowSec);
  assert.notEqual(sig1, sig2);
  const del2 = await invoke(webhookApi, {
    method: "POST",
    query: { provider: "calendly", subscription: "sub_beta" },
    raw: utf8Raw,
    headers: { "calendly-webhook-signature": sig2 },
  });
  assert.equal(del2.code, 200);
  assert.equal(del2.data.duplicate, true);
});
