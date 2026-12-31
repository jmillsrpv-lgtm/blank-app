const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const client = require("../lib/storage-client");
const store = require("../lib/store");
const core = require("../lib/core");
const signupStore = require("../lib/signup-store");
const signupRoute = require("../api/signup");
const operatorRoute = require("../api/operator");
const retellWebhook = require("../api/retell-webhook");
const pilotHook = require("../api/pilot-hook");

function makeBlobDouble() {
  const records = new Map();
  let version = 0;
  return {
    records,
    install() {
      client.put = async (p, value, opts = {}) => {
        assert.equal(opts.access, "private");
        const existing = records.get(p);
        if (existing && !opts.allowOverwrite) {
          throw new Error("blob_conflict");
        }
        if (opts.ifMatch && existing && existing.etag !== opts.ifMatch) {
          throw new client.BlobPreconditionFailedError("etag_mismatch");
        }
        version++;
        records.set(p, { body: String(value), etag: `v${version}` });
      };
      client.get = async (p, opts = {}) => {
        assert.equal(opts.access, "private");
        assert.equal(opts.useCache, false);
        const existing = records.get(p);
        if (!existing) return null;
        return {
          statusCode: 200,
          blob: { etag: existing.etag },
          stream: existing.body,
        };
      };
      client.list = async ({ prefix }) => ({
        blobs: [...records.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((pathname) => ({ pathname })),
        hasMore: false,
      });
    },
  };
}

function makeRes() {
  return {
    code: 0,
    headers: {},
    data: null,
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = v;
    },
    status(c) {
      this.code = c;
      return this;
    },
    json(v) {
      this.data = v;
      return this;
    },
    end() {
      return this;
    },
  };
}

function makeReq(method, { headers = {}, body = null, raw = "", query = {} } = {}) {
  return Object.assign(
    (async function* () {
      if (raw) yield Buffer.from(raw, "utf8");
    })(),
    { method, headers, body, query },
  );
}

function signRetell(raw, secret, tsMs) {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(raw + String(tsMs))
    .digest("hex");
  return `v=${tsMs},d=${sig}`;
}

// Faithful in-memory double of delivery_hardening.sql (nm_save_call + zl_worker)
function makeCoreDbDouble() {
  const businesses = new Map([
    [
      "agent_core_1",
      {
        id: "biz-uuid-1",
        name: "Northside Heating",
        owner_email: "owner@northside.invalid",
        active: true,
      },
    ],
  ]);
  const calls = new Map();
  let nextId = 1;
  let forceFinishFailCount = 0;

  return {
    calls,
    setForceFinishFailCount(n) {
      forceFinishFailCount = n;
    },
    async rpc(fn, args) {
      assert.equal(args.p_secret, "srv-secret");
      if (fn === "nm_save_call") {
        const b = businesses.get(args.p_agent_id);
        if (!b || !b.active) return null;
        const c = args.c;
        let rec = calls.get(c.retell_call_id);
        let isNew = false;
        if (!rec) {
          isNew = true;
          const hasFee =
            c.fee !== undefined &&
            c.fee !== null &&
            Number.isFinite(Number(c.fee)) &&
            Number(c.fee) >= 0;
          rec = {
            id: `call-uuid-${nextId++}`,
            business_id: b.id,
            retell_call_id: c.retell_call_id,
            from_number: c.from_number || null,
            caller_name: c.caller_name || null,
            need: c.need || null,
            urgent: Boolean(c.urgent),
            summary: c.summary || null,
            notified: false,
            notify_status: "pending",
            notify_attempts: 0,
            notify_attempted_at: null,
            notify_sent_at: null,
            notify_provider_id: null,
            notify_error: null,
            notify_payload: null,
            fee: hasFee ? Number(c.fee) : 0,
            fee_recorded: hasFee,
          };
          calls.set(c.retell_call_id, rec);
        }
        return {
          new: isNew,
          call_id: rec.id,
          business: b.name,
          owner_email: b.owner_email,
          notified: rec.notified,
          notify_status: rec.notify_status,
          notify_attempts: rec.notify_attempts,
          notify_attempted_at: rec.notify_attempted_at,
          notify_sent_at: rec.notify_sent_at,
          notify_provider_id: rec.notify_provider_id,
          notify_payload: rec.notify_payload,
          fee: rec.fee,
          fee_recorded: rec.fee_recorded,
          from_number: rec.from_number,
          caller_name: rec.caller_name,
          need: rec.need,
          urgent: rec.urgent,
          summary: rec.summary,
        };
      }
      if (fn === "zl_worker") {
        const { op, p } = args;
        if (op === "fee") {
          const rec = calls.get(p.call);
          const vFee = Number(p.fee);
          if (!rec || !Number.isFinite(vFee) || vFee < 0) return false;
          if (!rec.fee_recorded || (rec.fee === 0 && vFee > 0)) {
            rec.fee = vFee;
            rec.fee_recorded = true;
            return true;
          }
          return false;
        }
        if (op === "notify_claim") {
          const rec = calls.get(p.call);
          if (!rec) return { action: "missing" };
          if (rec.notified || rec.notify_status === "sent") {
            return {
              action: "already_sent",
              notify_status: "sent",
              notify_provider_id: rec.notify_provider_id,
            };
          }
          const nowMs = Date.parse(p.now);
          const leaseMs = (p.lease_seconds || 30) * 1000;
          const windowMs = (p.dedup_window_seconds || 72000) * 1000;
          const attemptedMs = rec.notify_attempted_at
            ? Date.parse(rec.notify_attempted_at)
            : NaN;
          if (
            rec.notify_status === "sending" &&
            Number.isFinite(attemptedMs) &&
            nowMs - attemptedMs < leaseMs
          ) {
            return {
              action: "in_flight",
              notify_status: "sending",
              notify_attempted_at: rec.notify_attempted_at,
            };
          }
          if (
            (rec.notify_status === "sending" ||
              rec.notify_status === "uncertain") &&
            Number.isFinite(attemptedMs) &&
            nowMs - attemptedMs >= windowMs
          ) {
            rec.notify_status = "uncertain";
            rec.notify_error = rec.notify_error || "dedup_window_expired";
            return {
              action: "manual_review_required",
              notify_status: "uncertain",
              notify_attempted_at: rec.notify_attempted_at,
              reason: "dedup_window_expired",
            };
          }
          const frozenPayload = rec.notify_payload || p.payload;
          const anchorIso =
            (rec.notify_status === "sending" ||
              rec.notify_status === "uncertain") &&
            Number.isFinite(attemptedMs)
              ? rec.notify_attempted_at
              : p.now;
          rec.notify_status = "sending";
          rec.notify_attempts += 1;
          rec.notify_attempted_at = anchorIso;
          rec.notify_payload = frozenPayload;
          rec.notify_error = null;
          return {
            action: "send",
            attempt: rec.notify_attempts,
            notify_attempted_at: rec.notify_attempted_at,
            payload: rec.notify_payload,
          };
        }
        if (op === "notify_finish") {
          if (forceFinishFailCount > 0) {
            forceFinishFailCount--;
            throw new Error("db_503");
          }
          const rec = calls.get(p.call);
          if (!rec) return false;
          if (p.status === "sent") {
            rec.notified = true;
            rec.notify_status = "sent";
            rec.notify_sent_at = rec.notify_sent_at || p.now;
            rec.notify_provider_id = p.provider_id || rec.notify_provider_id;
            rec.notify_error = null;
            return true;
          }
          if (!rec.notified) {
            rec.notify_status = p.status;
            rec.notify_error = p.error || null;
          }
          return true;
        }
        throw new Error("unsupported_op_" + op);
      }
      throw new Error("unknown_rpc_" + fn);
    },
  };
}

// Simulated Resend provider enforcing real 24h Idempotency-Key TTL & byte-identical body check
function makeResendDouble(getNowMs) {
  const sentEmails = [];
  const idemCache = new Map(); // key -> { body, createdMs, id }
  let nextMode = { type: "ok" };
  let callCount = 0;

  return {
    sentEmails,
    get callCount() {
      return callCount;
    },
    setNextMode(mode) {
      nextMode = mode;
    },
    async fetch(url, opts) {
      assert.equal(url, "https://api.resend.com/emails");
      callCount++;
      const nowMs = getNowMs();
      const key = opts.headers["Idempotency-Key"] || "";
      const body = String(opts.body || "");

      const mode = nextMode;
      nextMode = { type: "ok" };

      if (mode.type === "http_error") {
        return {
          ok: false,
          status: mode.status,
          async json() {
            return { name: mode.name || "application_error" };
          },
        };
      }

      // Check Resend 24h idempotency cache
      const cached = key ? idemCache.get(key) : null;
      if (cached && nowMs - cached.createdMs < 24 * 3600 * 1000) {
        if (cached.body !== body) {
          return {
            ok: false,
            status: 409,
            async json() {
              return { name: "invalid_idempotent_request" };
            },
          };
        }
        if (mode.type === "timeout_after_accept") {
          throw Object.assign(new Error("The operation timed out"), {
            name: "TimeoutError",
          });
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { id: cached.id };
          },
        };
      }

      if (mode.type === "timeout_before_accept") {
        throw Object.assign(new Error("The operation timed out"), {
          name: "TimeoutError",
        });
      }

      // Deliver a new email
      const id = `re_${sentEmails.length + 1}`;
      sentEmails.push({ id, key, body, atMs: nowMs });
      if (key) idemCache.set(key, { body, createdMs: nowMs, id });

      if (mode.type === "timeout_after_accept") {
        throw Object.assign(new Error("The operation timed out"), {
          name: "TimeoutError",
        });
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { id };
        },
      };
    },
  };
}

test("Signup storage selection is explicit, fails closed on ambiguity, and preserves core Supabase and pilot Blob paths", async () => {
  const prevEnv = { ...process.env };
  const prevFetch = global.fetch;
  const blobDouble = makeBlobDouble();
  blobDouble.install();
  const supabaseCalls = [];
  let failBlob = false;
  let failSupabase = false;

  const basePut = client.put;
  client.put = async (...args) => {
    if (failBlob) throw new Error("blob_down");
    return basePut(...args);
  };

  global.fetch = async (url, opts) => {
    assert.ok(url.endsWith("/rest/v1/rpc/zm_capture_signup"));
    supabaseCalls.push(JSON.parse(opts.body));
    if (failSupabase) return { ok: false, status: 502, async json() { return false; } };
    return { ok: true, status: 200, async json() { return true; } };
  };

  try {
    delete process.env.NM_SIGNUP_STORAGE;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_PUBLISHABLE_KEY;
    delete process.env.BLOB_READ_WRITE_TOKEN;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.PILOT_EMAIL;
    process.env.NM_ADMIN_PASSWORD = "operator-secret-password-2026";

    const postSignup = async (payload, extraHeaders = {}) => {
      const res = makeRes();
      await signupRoute(
        makeReq("POST", {
          headers: {
            "content-type": "application/json",
            "x-real-ip": `10.0.0.${Math.floor(Math.random() * 200) + 1}`,
            ...extraHeaders,
          },
          body: payload,
        }),
        res,
      );
      return res;
    };

    // 1. Unconfigured fails closed
    let r = await postSignup({ email: "a@example.invalid" });
    assert.equal(r.code, 503);
    assert.equal(r.data.error, "signup_storage_not_configured");
    assert.equal(supabaseCalls.length, 0);
    assert.equal(blobDouble.records.size, 0);

    // 2. Both Supabase and Blob configured without explicit NM_SIGNUP_STORAGE -> FAIL CLOSED (no silent switch!)
    process.env.SUPABASE_URL = "https://db.invalid";
    process.env.SUPABASE_PUBLISHABLE_KEY = "sb_pub_test";
    process.env.BLOB_READ_WRITE_TOKEN = "blob_rw_test";
    r = await postSignup({ email: "both@example.invalid" });
    assert.equal(r.code, 503);
    assert.equal(r.data.error, "signup_storage_ambiguous");
    assert.equal(supabaseCalls.length, 0);
    assert.equal(blobDouble.records.size, 0);

    // Operator endpoint surfaces the ambiguity explicitly
    const opAmbig = makeRes();
    await operatorRoute(
      makeReq("GET", {
        headers: { authorization: `Bearer ${process.env.NM_ADMIN_PASSWORD}` },
      }),
      opAmbig,
    );
    assert.equal(opAmbig.code, 200);
    assert.equal(opAmbig.data.signup_storage.error, "signup_storage_ambiguous");

    // 3. Invalid NM_SIGNUP_STORAGE fails closed
    process.env.NM_SIGNUP_STORAGE = "unknown_backend";
    r = await postSignup({ email: "bad@example.invalid" });
    assert.equal(r.code, 503);
    assert.equal(r.data.error, "signup_storage_invalid");

    // 4. Core-only Supabase env (NM_SIGNUP_STORAGE unset) preserves core Supabase path
    delete process.env.NM_SIGNUP_STORAGE;
    delete process.env.BLOB_READ_WRITE_TOKEN;
    r = await postSignup({
      email: "core@example.invalid",
      business_name: "Core Plumbing",
      missed: 14,
    });
    assert.equal(r.code, 201);
    assert.equal(supabaseCalls.length, 1);
    assert.equal(supabaseCalls[0].p_email, "core@example.invalid");
    assert.equal(supabaseCalls[0].p_utm, "missed/week 14");
    assert.equal(blobDouble.records.size, 0);

    // 5. Explicit NM_SIGNUP_STORAGE=supabase with Blob also present stays on Supabase
    process.env.BLOB_READ_WRITE_TOKEN = "blob_rw_test";
    process.env.NM_SIGNUP_STORAGE = "supabase";
    r = await postSignup({ email: "stay-sb@example.invalid" });
    assert.equal(r.code, 201);
    assert.equal(supabaseCalls.length, 2);
    assert.equal(blobDouble.records.size, 0);

    // 6. Explicit NM_SIGNUP_STORAGE=dual writes BOTH Supabase and private Blob, fails closed on partial failure
    process.env.NM_SIGNUP_STORAGE = "dual";
    r = await postSignup({ email: "dual-ok@example.invalid", business_name: "Dual Co" });
    assert.equal(r.code, 201);
    assert.equal(supabaseCalls.length, 3);
    assert.equal(blobDouble.records.size, 1);
    const dualSaved = (await store.listRequests()).rows[0];
    assert.equal(dualSaved.origin_backend, "dual");

    // Dual: Supabase failure writes nothing to Blob and returns 503
    failSupabase = true;
    r = await postSignup({ email: "dual-sb-fail@example.invalid" });
    assert.equal(r.code, 503);
    assert.equal(blobDouble.records.size, 1);
    failSupabase = false;

    // Dual: Blob secondary failure never falsely claims success (returns 503)
    failBlob = true;
    r = await postSignup({ email: "dual-blob-fail@example.invalid" });
    assert.equal(r.code, 503);
    failBlob = false;

    // 7. Explicit NM_SIGNUP_STORAGE=blob writes ONLY to private Blob & supports Idempotency-Key
    process.env.NM_SIGNUP_STORAGE = "blob";
    const beforeSb = supabaseCalls.length;
    r = await postSignup(
      { email: "blob-only@example.invalid" },
      { "idempotency-key": "req-blob-1" },
    );
    assert.equal(r.code, 201);
    const rDup = await postSignup(
      { email: "blob-only@example.invalid" },
      { "idempotency-key": "req-blob-1" },
    );
    assert.equal(rDup.code, 201);
    assert.equal(supabaseCalls.length, beforeSb);
    assert.equal((await store.listRequests()).rows.length, 2); // dual-ok + blob-only (deduped)

    // 8. Preview isolation still blocks /api/signup before touching storage
    process.env.VERCEL_ENV = "preview";
    r = await postSignup({ email: "preview@example.invalid" });
    assert.equal(r.code, 403);
    assert.equal(r.data.error, "preview_only");
  } finally {
    global.fetch = prevFetch;
    process.env = prevEnv;
  }
});

test("Signup migration (Supabase -> Blob) and rollback (Blob -> Supabase) are idempotent and preserve existing leads", async () => {
  const blobDouble = makeBlobDouble();
  blobDouble.install();
  const replayedToSupabase = [];
  const fakeFetch = async (url, opts) => {
    assert.ok(url.endsWith("/rest/v1/rpc/zm_capture_signup"));
    replayedToSupabase.push(JSON.parse(opts.body));
    return { ok: true, status: 200, async json() { return true; } };
  };
  const fakeEnv = {
    SUPABASE_URL: "https://db.invalid",
    SUPABASE_PUBLISHABLE_KEY: "sb_pub_test",
    BLOB_READ_WRITE_TOKEN: "blob_rw_test",
  };

  const exportedSupabaseLeads = [
    {
      id: "sb-101",
      email: "existing1@example.invalid",
      name: "Sam",
      business_name: "Sam Electric",
      created_at: "2026-12-20T15:00:00.000Z",
    },
    {
      id: "sb-102",
      email: "existing2@example.invalid",
      name: "Pat",
      business_name: "Pat Roofing",
      created_at: "2026-12-25T18:30:00.000Z",
    },
  ];

  // Dry run does not write
  const dry = await signupStore.migrateSupabaseLeadsToBlob(exportedSupabaseLeads, {
    store,
    dryRun: true,
  });
  assert.equal(dry.migrated, 2);
  assert.equal(blobDouble.records.size, 0);

  // First real migration writes both leads into private Blob
  const run1 = await signupStore.migrateSupabaseLeadsToBlob(exportedSupabaseLeads, {
    store,
  });
  assert.deepEqual(
    { total: run1.total, migrated: run1.migrated, skipped: run1.skipped, failed: run1.failed.length },
    { total: 2, migrated: 2, skipped: 0, failed: 0 },
  );

  // Re-running migration is 100% idempotent
  const run2 = await signupStore.migrateSupabaseLeadsToBlob(exportedSupabaseLeads, {
    store,
  });
  assert.equal(run2.migrated, 0);
  assert.equal(run2.skipped, 2);

  // Add 1 dual lead (already in Supabase) and 2 Blob-only leads during cutover window
  await signupStore.saveSignupToBlob(
    { email: "dual-lead@example.invalid", business_name: "Dual HVAC" },
    { store, originBackend: "dual", nowMs: Date.parse("2026-12-29T10:00:00Z") },
  );
  await signupStore.saveSignupToBlob(
    { email: "blob-new-1@example.invalid", business_name: "Blob Locksmith" },
    { store, originBackend: "blob", nowMs: Date.parse("2026-12-30T10:00:00Z") },
  );
  await signupStore.saveSignupToBlob(
    { email: "blob-new-2@example.invalid", business_name: "Blob Glass", missed: 9 },
    { store, originBackend: "blob", nowMs: Date.parse("2026-12-30T11:00:00Z") },
  );

  const allBlobRows = (await store.listRequests()).rows;
  assert.equal(allBlobRows.length, 5);

  // Rollback backfills ONLY the 2 Blob-only leads into Supabase (skips 2 migrated + 1 dual)
  const rb1 = await signupStore.rollbackBlobLeadsToSupabase(allBlobRows, {
    env: fakeEnv,
    fetchImpl: fakeFetch,
    store,
  });
  assert.equal(rb1.replayed, 2);
  assert.equal(rb1.skipped_already_in_supabase, 3);
  assert.equal(rb1.skipped_already_rolled_back, 0);
  assert.equal(replayedToSupabase.length, 2);
  assert.deepEqual(
    replayedToSupabase.map((x) => x.p_email).sort(),
    ["blob-new-1@example.invalid", "blob-new-2@example.invalid"],
  );

  // Re-running rollback skips already-rolled-back rows via private markers (zero duplicates!)
  const rb2 = await signupStore.rollbackBlobLeadsToSupabase(allBlobRows, {
    env: fakeEnv,
    fetchImpl: fakeFetch,
    store,
  });
  assert.equal(rb2.replayed, 0);
  assert.equal(rb2.skipped_already_in_supabase, 3);
  assert.equal(rb2.skipped_already_rolled_back, 2);
  assert.equal(replayedToSupabase.length, 2);
});

test("Core retell-webhook durable delivery: >24h duplicate suppression, failed-alert retry, timeout/crash recovery, 409 guard, concurrency, and fee immutability", async () => {
  const prevEnv = { ...process.env };
  const prevFetch = global.fetch;
  const prevRpc = core.rpc;
  const prevDateNow = Date.now;

  let clockMs = Date.parse("2026-12-31T10:00:00.000Z");
  Date.now = () => clockMs;

  const dbDouble = makeCoreDbDouble();
  const resendDouble = makeResendDouble(() => clockMs);
  core.rpc = (fn, args) => dbDouble.rpc(fn, args);
  global.fetch = (url, opts) => resendDouble.fetch(url, opts);

  process.env.RETELL_API_KEY = "retell-secret";
  delete process.env.RETELL_WEBHOOK_SECRET;
  process.env.NM_SERVER_SECRET = "srv-secret";
  process.env.RESEND_API_KEY = "re_test_key";
  process.env.NM_EMAIL_FROM = "alerts@nevermiss.invalid";
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  async function sendWebhook(call) {
    const raw = JSON.stringify({ event: "call_analyzed", call });
    const sig = signRetell(raw, "retell-secret", clockMs);
    const res = makeRes();
    await retellWebhook(
      makeReq("POST", { headers: { "x-retell-signature": sig }, raw }),
      res,
    );
    return res;
  }

  try {
    // --- A: Normal delivery + immediate duplicate + +48h duplicate (beyond Resend 24h TTL) ---
    const callA = {
      call_id: "call_dup_48h",
      agent_id: "agent_core_1",
      from_number: "+15550001111",
      call_cost: { combined_cost: 75 },
      call_analysis: {
        call_summary: "Furnace not heating",
        custom_analysis_data: { caller_name: "Jordan", urgent: true, need: "No heat" },
      },
    };
    assert.equal((await sendWebhook(callA)).code, 204);
    assert.equal(resendDouble.sentEmails.length, 1);
    assert.equal(dbDouble.calls.get("call_dup_48h").notified, true);
    assert.equal(dbDouble.calls.get("call_dup_48h").fee, 0.75);

    // Immediate duplicate
    assert.equal((await sendWebhook(callA)).code, 204);
    assert.equal(resendDouble.callCount, 1);

    // +48h late duplicate (past Resend's 24h dedup window!) + attempts to overwrite fee with 0 or -50
    clockMs += 48 * 3600 * 1000;
    assert.equal(
      (await sendWebhook({ ...callA, call_cost: { combined_cost: 0 } })).code,
      204,
    );
    assert.equal(
      (await sendWebhook({ ...callA, call_cost: { combined_cost: -50 } })).code,
      204,
    );
    assert.equal(resendDouble.callCount, 1); // ZERO Resend calls past 24h!
    assert.equal(resendDouble.sentEmails.length, 1);
    assert.equal(dbDouble.calls.get("call_dup_48h").fee, 0.75); // Fee preserved!

    // --- B: Definite Resend 503 failure on Attempt 1 -> Retry on new=false recovers alert ---
    resendDouble.setNextMode({ type: "http_error", status: 503, name: "service_unavailable" });
    const callB = {
      call_id: "call_failed_retry",
      agent_id: "agent_core_1",
      call_analysis: { call_summary: "Water heater leak", custom_analysis_data: { caller_name: "Casey" } },
    };
    assert.equal((await sendWebhook(callB)).code, 500);
    assert.equal(dbDouble.calls.get("call_failed_retry").notified, false);
    assert.equal(dbDouble.calls.get("call_failed_retry").notify_status, "failed");

    // Retry +5m (nm_save_call returns new=false, plus call_cost arrives late)
    clockMs += 5 * 60 * 1000;
    assert.equal(
      (await sendWebhook({ ...callB, call_cost: { combined_cost: 125 } })).code,
      204,
    );
    assert.equal(dbDouble.calls.get("call_failed_retry").notified, true);
    assert.equal(dbDouble.calls.get("call_failed_retry").notify_status, "sent");
    assert.equal(dbDouble.calls.get("call_failed_retry").fee, 1.25);
    assert.equal(resendDouble.sentEmails.length, 2);

    // Definite 429 failure still recovers even after +30h (beyond 24h) because Resend definitely rejected Attempt 1
    resendDouble.setNextMode({ type: "http_error", status: 429, name: "rate_limit_exceeded" });
    const callB2 = {
      call_id: "call_failed_30h",
      agent_id: "agent_core_1",
      call_analysis: { call_summary: "Quote request" },
    };
    assert.equal((await sendWebhook(callB2)).code, 500);
    clockMs += 30 * 3600 * 1000;
    assert.equal((await sendWebhook(callB2)).code, 204);
    assert.equal(dbDouble.calls.get("call_failed_30h").notified, true);
    assert.equal(resendDouble.sentEmails.length, 3);

    // --- C: Uncertain timeout after Resend accepted -> retry inside 20h with mutated summary uses frozen payload (no 409, no duplicate!) ---
    resendDouble.setNextMode({ type: "timeout_after_accept" });
    const callC = {
      call_id: "call_uncertain_in_window",
      agent_id: "agent_core_1",
      call_analysis: { call_summary: "Original summary v1", custom_analysis_data: { caller_name: "Taylor" } },
    };
    assert.equal((await sendWebhook(callC)).code, 500);
    assert.equal(dbDouble.calls.get("call_uncertain_in_window").notify_status, "uncertain");
    assert.equal(resendDouble.sentEmails.length, 4); // Resend accepted before timeout

    // +2h retry arrives with slightly mutated summary: frozen payload ensures byte-identical Resend body!
    clockMs += 2 * 3600 * 1000;
    assert.equal(
      (
        await sendWebhook({
          ...callC,
          call_analysis: { call_summary: "Mutated summary v2", custom_analysis_data: { caller_name: "Taylor" } },
        })
      ).code,
      204,
    );
    assert.equal(dbDouble.calls.get("call_uncertain_in_window").notified, true);
    assert.equal(dbDouble.calls.get("call_uncertain_in_window").notify_status, "sent");
    assert.equal(resendDouble.sentEmails.length, 4); // Still 1 email for callC (deduped by Resend!)

    // --- D: Uncertain timeout whose retry arrives PAST 20h safe dedup window -> stops at manual_review_required (zero duplicate!) ---
    resendDouble.setNextMode({ type: "timeout_after_accept" });
    const callD = {
      call_id: "call_uncertain_past_window",
      agent_id: "agent_core_1",
      call_analysis: { call_summary: "AC outage" },
    };
    assert.equal((await sendWebhook(callD)).code, 500);
    assert.equal(resendDouble.sentEmails.length, 5);

    clockMs += 26 * 3600 * 1000; // Past 20h safe margin AND past Resend 24h TTL
    const callsBefore = resendDouble.callCount;
    assert.equal((await sendWebhook(callD)).code, 204);
    assert.equal(resendDouble.callCount, callsBefore); // Did NOT call Resend!
    assert.equal(resendDouble.sentEmails.length, 5); // Zero duplicate email!
    assert.equal(dbDouble.calls.get("call_uncertain_past_window").notified, false);
    assert.equal(dbDouble.calls.get("call_uncertain_past_window").notify_status, "uncertain");

    // --- E: Crash / DB failure AFTER Resend returned 200, BEFORE notify_finish persisted ---
    dbDouble.setForceFinishFailCount(2); // Both initial + immediate retry of notify_finish fail
    const callE = {
      call_id: "call_crash_post_send",
      agent_id: "agent_core_1",
      call_analysis: { call_summary: "Emergency drain clog" },
    };
    assert.equal((await sendWebhook(callE)).code, 500);
    assert.equal(resendDouble.sentEmails.length, 6);
    assert.equal(dbDouble.calls.get("call_crash_post_send").notify_status, "sending");

    // Concurrent webhook 5s later (inside 30s lease) gets 503 in_flight without calling Resend
    clockMs += 5 * 1000;
    const beforeInFlight = resendDouble.callCount;
    assert.equal((await sendWebhook(callE)).code, 503);
    assert.equal(resendDouble.callCount, beforeInFlight);

    // Retry 60s later (past 30s lease, inside 20h window) reclaims, gets Resend cached 200, persists sent!
    clockMs += 60 * 1000;
    assert.equal((await sendWebhook(callE)).code, 204);
    assert.equal(resendDouble.sentEmails.length, 6); // Zero duplicate email!
    assert.equal(dbDouble.calls.get("call_crash_post_send").notified, true);
    assert.equal(dbDouble.calls.get("call_crash_post_send").notify_status, "sent");

    // --- F: Non-retryable Resend 409 invalid_idempotent_request stops infinite 500 loop ---
    resendDouble.setNextMode({ type: "http_error", status: 409, name: "invalid_idempotent_request" });
    const callF = {
      call_id: "call_409_mismatch",
      agent_id: "agent_core_1",
      call_analysis: { call_summary: "Payload mismatch test" },
    };
    assert.equal((await sendWebhook(callF)).code, 204);
    assert.equal(dbDouble.calls.get("call_409_mismatch").notify_status, "uncertain");
    assert.equal(dbDouble.calls.get("call_409_mismatch").notify_error, "invalid_idempotent_request");
  } finally {
    Date.now = prevDateNow;
    core.rpc = prevRpc;
    global.fetch = prevFetch;
    process.env = prevEnv;
  }
});

test("Pilot private-Blob webhook enforces durable dedup window, frozen payload retry, and crash/timeout safety", async () => {
  const prevEnv = { ...process.env };
  const prevFetch = global.fetch;
  const prevDateNow = Date.now;

  let clockMs = Date.parse("2026-12-31T12:00:00.000Z");
  Date.now = () => clockMs;

  const blobDouble = makeBlobDouble();
  blobDouble.install();
  const resendDouble = makeResendDouble(() => clockMs);
  global.fetch = (url, opts) => resendDouble.fetch(url, opts);

  process.env.RETELL_WEBHOOK_SECRET = "pilot-secret";
  process.env.NM_EMAIL_FROM = "alerts@nevermiss.invalid";
  process.env.RESEND_API_KEY = "re_pilot_key";
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  await store.connect(
    { name: "Pilot Roofers", owner_email: "owner@pilot.invalid", phone_number: "+15551112222" },
    "agent_pilot_1",
  );

  async function sendPilot(call) {
    const raw = JSON.stringify({ event: "call_analyzed", call });
    const sig = signRetell(raw, "pilot-secret", clockMs);
    const res = makeRes();
    await pilotHook(
      makeReq("POST", { headers: { "x-retell-signature": sig }, raw }),
      res,
    );
    return res;
  }

  try {
    // Timeout after accept -> retry within 20h deduplicates cleanly
    resendDouble.setNextMode({ type: "timeout_after_accept" });
    const c1 = {
      agent_id: "agent_pilot_1",
      call_id: "pilot_c1",
      to_number: "+15551112222",
      direction: "inbound",
      call_analysis: { call_summary: "Shingle repair" },
    };
    assert.equal((await sendPilot(c1)).code, 503);
    assert.equal(resendDouble.sentEmails.length, 1);

    clockMs += 3600 * 1000;
    assert.equal((await sendPilot(c1)).code, 204);
    assert.equal(resendDouble.sentEmails.length, 1);

    // Late duplicate +48h does not call Resend
    clockMs += 48 * 3600 * 1000;
    const countAfterSent = resendDouble.callCount;
    assert.equal((await sendPilot(c1)).code, 204);
    assert.equal(resendDouble.callCount, countAfterSent);

    // Timeout after accept -> retry past 20h stops at manual_review_required without blind resend
    resendDouble.setNextMode({ type: "timeout_after_accept" });
    const c2 = {
      agent_id: "agent_pilot_1",
      call_id: "pilot_c2_late",
      to_number: "+15551112222",
      direction: "inbound",
      call_analysis: { call_summary: "Gutter leak" },
    };
    assert.equal((await sendPilot(c2)).code, 503);
    assert.equal(resendDouble.sentEmails.length, 2);

    clockMs += 25 * 3600 * 1000;
    const beforeLate = resendDouble.callCount;
    assert.equal((await sendPilot(c2)).code, 204);
    assert.equal(resendDouble.callCount, beforeLate);
    assert.equal(resendDouble.sentEmails.length, 2);
  } finally {
    Date.now = prevDateNow;
    global.fetch = prevFetch;
    process.env = prevEnv;
  }
});

test("0006_delivery_hardening.sql defines required durable delivery constraints, locks, least-privilege grants, and postgres.mjs applies sorted migrations", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "supabase", "migrations", "0006_delivery_hardening.sql"),
    "utf8",
  );
  assert.match(sql, /^begin;/m);
  assert.match(sql, /^commit;/m);
  assert.match(sql, /nm_businesses_phone_unique/);
  assert.match(sql, /notify_status text not null default 'pending'/);
  assert.match(sql, /notify_payload jsonb/);
  assert.match(sql, /fee_recorded boolean not null default false/);
  assert.match(sql, /nm_calls_fee_nonnegative check \(fee >= 0\)/);
  assert.match(sql, /nm_calls_notify_unresolved/);
  assert.match(sql, /for update;/);
  assert.match(sql, /dedup_window_expired/);
  assert.match(sql, /security definer set search_path = ''/);
  assert.match(sql, /revoke all on function public\.nm_save_call\(text, text, jsonb\) from public;/);
  assert.match(sql, /grant execute on function public\.zl_worker\(text, text, jsonb\) to anon;/);

  const pgHarness = fs.readFileSync(path.join(__dirname, "postgres.mjs"), "utf8");
  assert.match(pgHarness, /readdirSync\("supabase\/migrations"\)/);
  assert.match(pgHarness, /\.sort\(\)/);
});
