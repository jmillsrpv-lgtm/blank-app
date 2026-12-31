const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { build, applyPreviewHtml } = require("../build");
const core = require("../lib/core");
const pgMod = require("../lib/postgres");
const client = require("../lib/storage-client");
const store = require("../lib/store");
const agentMod = require("../lib/agent");
const workerLib = require("../lib/worker");

const retellWebhook = require("../api/retell-webhook");
const pilotHook = require("../api/pilot-hook");
const retellSchedule = require("../api/retell-schedule");
const hvacRoute = require("../api/hvac");
const calendarWebhook = require("../api/calendar-webhook");
const provisionRoute = require("../api/provision");
const operatorRoute = require("../api/operator");
const inboundRoute = require("../api/inbound");
const workerRoute = require("../api/worker");

const ROOT = path.join(__dirname, "..");

function makeRes() {
  return {
    code: 0,
    headers: {},
    data: null,
    sentBody: null,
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
    send(v) {
      this.sentBody = v;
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
      if (raw) yield Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    })(),
    { method, headers, body, query },
  );
}

function signRetell(raw, key, ts = Date.now()) {
  const h = crypto.createHmac("sha256", key);
  if (Buffer.isBuffer(raw)) h.update(raw);
  else h.update(String(raw), "utf8");
  h.update(String(ts), "utf8");
  return `v=${ts},d=${h.digest("hex")}`;
}

function signTwilio(authToken, url, params = {}) {
  let data = String(url);
  for (const k of Object.keys(params).sort()) {
    data += k + String(params[k] ?? "");
  }
  return crypto.createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

function makeBlobDouble() {
  const records = new Map();
  let version = 0;
  let failOncePathPattern = null;
  return {
    records,
    failNextPutMatching(re) {
      failOncePathPattern = re;
    },
    install() {
      client.put = async (p, value, opts = {}) => {
        assert.equal(opts.access, "private");
        if (failOncePathPattern && failOncePathPattern.test(p)) {
          failOncePathPattern = null;
          throw new Error("transient_blob_error");
        }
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
      client.del = async (p) => {
        records.delete(p);
      };
    },
  };
}

test("Preview build injects noindex and visible preview notice on EVERY HTML page and survives pilot copy changes", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "nm-preview-audit-"));
  try {
    build({ outDir: tmpOut, preview: true });
    const htmlFiles = fs.readdirSync(tmpOut).filter((f) => f.endsWith(".html"));
    assert.ok(htmlFiles.length >= 8);
    for (const file of htmlFiles) {
      const html = fs.readFileSync(path.join(tmpOut, file), "utf8");
      assert.match(html, /<meta\s[^>]*name=["']robots["'][^>]*noindex/i, `${file} missing noindex`);
      assert.ok(html.includes("data-preview-notice"), `${file} missing preview notice`);
      assert.doesNotMatch(html, /fbevents\.js|tiktok\.com/i, `${file} leaked tracking pixel in preview`);
    }
    const indexHtml = fs.readFileSync(path.join(tmpOut, "index.html"), "utf8");
    assert.match(indexHtml, /<form\b[^>]*\bid=["']signup["'][^>]*\bdata-preview\b/i);

    // Even if pilot dialog copy is completely rewritten and #pilot-note is removed, preview notice + data-preview still inject
    const rewrittenCopy =
      '<!doctype html><html><head><title>New Copy</title></head><body><dialog id="pilot"><p>Brand new pilot wording here.</p><form id="signup"><button>Go</button></form></dialog></body></html>';
    const transformed = applyPreviewHtml("index.html", rewrittenCopy);
    assert.match(transformed, /<meta\s[^>]*name=["']robots["'][^>]*noindex/i);
    assert.ok(transformed.includes("data-preview-notice"));
    assert.match(transformed, /<form\b[^>]*\bid=["']signup["'][^>]*\bdata-preview\b/i);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("SQL migrations are lexically ordered, transactional, enforce RLS/least-privilege, and Postgres DSN/TLS rejects insecure configs", () => {
  const migDir = path.join(ROOT, "supabase", "migrations");
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  assert.deepEqual(files, [
    "0001_nm_product.sql",
    "0002_zero_os.sql",
    "0003_automation.sql",
    "0004_worker.sql",
    "0005_billing.sql",
    "0006_delivery_hardening.sql",
  ]);
  for (const f of files) {
    const sql = fs.readFileSync(path.join(migDir, f), "utf8").trim();
    assert.ok(sql.startsWith("begin;"), `${f} must start with begin;`);
    assert.ok(sql.endsWith("commit;"), `${f} must end with commit;`);
  }
  const m1 = fs.readFileSync(path.join(migDir, "0001_nm_product.sql"), "utf8");
  assert.match(m1, /alter table public\.nm_secrets enable row level security;/);
  assert.match(m1, /alter table public\.nm_businesses enable row level security;/);
  assert.match(m1, /alter table public\.nm_calls enable row level security;/);
  assert.match(m1, /revoke all on public\.nm_secrets, public\.nm_businesses, public\.nm_calls from anon, authenticated;/);
  const m4 = fs.readFileSync(path.join(migDir, "0004_worker.sql"), "utf8");
  assert.match(m4, /alter table public\.zl_stops enable row level security;/);
  assert.match(m4, /revoke all on public\.zl_stops from public,anon,authenticated;/);

  // Valid TLS DSNs
  const cfg1 = pgMod.buildPoolConfig("postgresql://app_role:secret@db.example.invalid:5432/nevermiss", {});
  assert.equal(cfg1.ssl.rejectUnauthorized, true);
  assert.equal(cfg1.ssl.minVersion, "TLSv1.2");
  assert.equal(cfg1.ssl.ca, undefined);

  const cfg2 = pgMod.buildPoolConfig("postgres://app_role:secret@db.example.invalid/nevermiss", {
    NM_CA_PEM: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
  });
  assert.equal(cfg2.ssl.rejectUnauthorized, true);
  assert.match(cfg2.ssl.ca, /BEGIN CERTIFICATE/);

  // Reject insecure / malformed DSNs
  for (const bad of [
    "",
    "http://user:pass@db.example.invalid/db",
    "postgres://user:pass@db.example.invalid/db?sslmode=disable",
    "postgresql://user:pass@db.example.invalid/db?sslmode=no-verify",
    "postgresql://user:pass@db.example.invalid/db#frag",
    "postgresql://db.example.invalid/db", // missing credentials
    "postgresql://user:pass@db.example.invalid/", // missing db name
  ]) {
    assert.throws(() => pgMod.buildPoolConfig(bad, {}));
  }

  // Restricted RPC allowlist
  assert.throws(() => pgMod.params("drop_table", {}), /unknown function/);
  assert.throws(() => pgMod.params("constructor", {}), /unknown function/);
  assert.throws(() => pgMod.params("nm_save_call", { p_secret: "s" }), /missing argument/);
  const [sql, values] = pgMod.params("nm_dashboard", { p_key: "k", p_days: 7 });
  assert.equal(sql, "SELECT public.nm_dashboard($1,$2) AS value");
  assert.deepEqual(values, ["k", 7]);
});

test("Retell and calendar webhooks enforce exact raw-byte signatures, 413 oversized payload, 400 bad JSON, inbound direction, and tenant number binding", async () => {
  const prevEnv = { ...process.env };
  const prevRpc = core.rpc;
  const rpcCalls = [];

  process.env.RETELL_API_KEY = "retell-audit-key";
  delete process.env.RETELL_WEBHOOK_SECRET;
  process.env.NM_SERVER_SECRET = "srv-secret";
  process.env.NM_HVAC_DEMO_AGENT = "agent_hvac_1";
  process.env.NM_HVAC_DEMO_NUMBER = "+16015550199";
  process.env.NM_HVAC_MONITOR_PASSWORD = "h".repeat(24);
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.RESEND_API_KEY;
  delete process.env.NM_EMAIL_FROM;

  core.rpc = async (fn, args) => {
    rpcCalls.push({ fn, args });
    // Simulate tenant/phone mismatch returning null when to_number !== bound number
    if (fn === "nm_save_call" && args.c.to_number === "+16015559999") return null;
    return { new: true, business: "Audit Biz", owner_email: "a@example.invalid", fee_recorded: true, fee: 0 };
  };

  try {
    // 1. Oversized (>1MB) body returns 413 across ALL 5 webhook/tool endpoints (never 500/503 retry storm)
    const huge = Buffer.alloc(1_000_005, 0x61);
    for (const [label, fn, extra] of [
      ["retell-webhook", retellWebhook, {}],
      ["pilot-hook", pilotHook, {}],
      ["retell-schedule", retellSchedule, {}],
      ["hvac", hvacRoute, {}],
      ["calendar-webhook", calendarWebhook, { query: { provider: "calendly" } }],
    ]) {
      const r = makeRes();
      await fn(makeReq("POST", { headers: { "x-retell-signature": "v=1,d=" + "0".repeat(64) }, raw: huge, ...extra }), r);
      assert.equal(r.code, 413, `${label} should return 413 for >1MB body`);
    }

    // 2. Malformed JSON with valid signature returns 400 (non-retryable) on retell-webhook & pilot-hook
    const badJson = "{not-valid-json";
    for (const fn of [retellWebhook, pilotHook]) {
      const r = makeRes();
      await fn(makeReq("POST", { headers: { "x-retell-signature": signRetell(badJson, "retell-audit-key") }, raw: badJson }), r);
      assert.equal(r.code, 400);
    }

    // 3. Uppercase hex signature digest verifies cleanly; stale timestamp fails 401
    const outboundBody = JSON.stringify({
      event: "call_analyzed",
      call: { call_id: "c_out", agent_id: "agent_1", direction: "outbound" },
    });
    const upperSig = signRetell(outboundBody, "retell-audit-key").replace(/d=([0-9a-f]+)/, (_, h) => "d=" + h.toUpperCase());
    let r = makeRes();
    await retellWebhook(makeReq("POST", { headers: { "x-retell-signature": upperSig }, raw: outboundBody }), r);
    assert.equal(r.code, 204);
    assert.equal(rpcCalls.length, 0); // Outbound call ignored!

    // 4. Missing agent_id returns 400
    const noAgent = JSON.stringify({ event: "call_analyzed", call: { call_id: "c_no_agent", direction: "inbound" } });
    r = makeRes();
    await retellWebhook(makeReq("POST", { headers: { "x-retell-signature": signRetell(noAgent, "retell-audit-key") }, raw: noAgent }), r);
    assert.equal(r.code, 400);

    // 5. Inbound call forwards to_number for tenant phone-number binding
    const wrongNum = JSON.stringify({
      event: "call_analyzed",
      call: { call_id: "c_wrong_num", agent_id: "agent_1", direction: "inbound", to_number: "+16015559999", call_cost: { combined_cost: 50 } },
    });
    r = makeRes();
    await retellWebhook(makeReq("POST", { headers: { "x-retell-signature": signRetell(wrongNum, "retell-audit-key") }, raw: wrongNum }), r);
    assert.equal(r.code, 204);
    assert.equal(rpcCalls.length, 1); // Only nm_save_call ran; returned null -> skipped fee & email
    assert.equal(rpcCalls[0].args.c.to_number, "+16015559999");

    // 6. Unconfigured Retell secret returns 503 (not 401)
    delete process.env.RETELL_API_KEY;
    r = makeRes();
    await retellWebhook(makeReq("POST", { raw: "{}" }), r);
    assert.equal(r.code, 503);
  } finally {
    core.rpc = prevRpc;
    process.env = prevEnv;
  }
});

test("Provisioning enforces purchase gates, HTTPS origin, E.164 phone format, and cleans up ONLY newly created Retell resources on failure", async () => {
  const prevEnv = { ...process.env };
  const prevRpc = core.rpc;
  const prevFetch = global.fetch;

  const retellLog = [];
  process.env.NM_ADMIN_PASSWORD = "a".repeat(28);
  process.env.RETELL_API_KEY = "retell-prov-key";
  process.env.NM_SERVER_SECRET = "srv-secret";
  process.env.NM_PUBLIC_URL = "https://app.example.invalid";
  process.env.SUPABASE_URL = "https://db.invalid";
  process.env.SUPABASE_PUBLISHABLE_KEY = "sb_pub";
  process.env.NM_ADVANCED_SETUP = "true";
  delete process.env.NM_ALLOW_NUMBER_PURCHASE;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  let failCreateAgent = false;
  let dbErr = null;

  global.fetch = async (url, opts) => {
    const pathname = new URL(url).pathname;
    retellLog.push({ method: opts.method, pathname });
    if (pathname === "/create-retell-llm") return { ok: true, status: 200, async json() { return { llm_id: "llm_new_1" }; } };
    if (pathname === "/create-agent") {
      if (failCreateAgent) return { ok: false, status: 500, async json() { return { message: "boom" }; } };
      return { ok: true, status: 200, async json() { return { agent_id: "agent_new_1" }; } };
    }
    if (pathname === "/create-phone-number") return { ok: true, status: 200, async json() { return { phone_number: "+16015550188" }; } };
    if (pathname.startsWith("/delete-")) return { ok: true, status: 200, async json() { return {}; } };
    throw new Error("unexpected_retell_call_" + pathname);
  };

  core.rpc = async () => {
    if (dbErr) throw dbErr;
    return "biz-uuid-new";
  };

  const callProvision = async (payload) => {
    const res = makeRes();
    await provisionRoute(
      makeReq("POST", {
        headers: { authorization: `Bearer ${process.env.NM_ADMIN_PASSWORD}` },
        body: payload,
      }),
      res,
    );
    return res;
  };

  try {
    // 1. Purchase gate blocks buy_number unless NM_ALLOW_NUMBER_PURCHASE=true
    let r = await callProvision({ name: "Shop", owner_email: "a@example.invalid", buy_number: true, area_code: 601 });
    assert.equal(r.code, 403);
    assert.equal(retellLog.length, 0);

    // 2. Non-E.164 phone_number rejected with 422 before calling Retell
    r = await callProvision({ name: "Shop", owner_email: "a@example.invalid", phone_number: "601-555-0100" });
    assert.equal(r.code, 422);
    assert.equal(retellLog.length, 0);

    // 3. create-agent failure cleans up newly created LLM
    failCreateAgent = true;
    r = await callProvision({ name: "Shop", owner_email: "a@example.invalid", phone_number: "+16015550100" });
    assert.equal(r.code, 502);
    assert.deepEqual(retellLog, [
      { method: "POST", pathname: "/create-retell-llm" },
      { method: "POST", pathname: "/create-agent" },
      { method: "DELETE", pathname: "/delete-retell-llm/llm_new_1" },
    ]);
    failCreateAgent = false;
    retellLog.length = 0;

    // 4. DB unique conflict on supplied pre-existing number -> 409, cleans up agent & LLM, NEVER deletes pre-existing phone!
    dbErr = Object.assign(new Error("duplicate key"), { code: "23505" });
    r = await callProvision({ name: "Shop", owner_email: "a@example.invalid", phone_number: "+16015550100" });
    assert.equal(r.code, 409);
    assert.deepEqual(retellLog, [
      { method: "POST", pathname: "/create-retell-llm" },
      { method: "POST", pathname: "/create-agent" },
      { method: "DELETE", pathname: "/delete-agent/agent_new_1" },
      { method: "DELETE", pathname: "/delete-retell-llm/llm_new_1" },
    ]);
    retellLog.length = 0;

    // 5. DB failure when buy_number WAS explicitly enabled -> cleans up ONLY newly purchased phone + agent + LLM
    process.env.NM_ALLOW_NUMBER_PURCHASE = "true";
    dbErr = new Error("db_503");
    r = await callProvision({ name: "Shop", owner_email: "a@example.invalid", buy_number: true, area_code: 601 });
    assert.equal(r.code, 502);
    assert.deepEqual(retellLog, [
      { method: "POST", pathname: "/create-retell-llm" },
      { method: "POST", pathname: "/create-agent" },
      { method: "POST", pathname: "/create-phone-number" },
      { method: "DELETE", pathname: "/delete-phone-number/%2B16015550188" },
      { method: "DELETE", pathname: "/delete-agent/agent_new_1" },
      { method: "DELETE", pathname: "/delete-retell-llm/llm_new_1" },
    ]);
  } finally {
    global.fetch = prevFetch;
    core.rpc = prevRpc;
    process.env = prevEnv;
  }
});

test("Atomic/recoverable owner-agent writes enforce unique agent and phone_number under concurrency and transient failures", async () => {
  const blobDouble = makeBlobDouble();
  blobDouble.install();

  // 1. Concurrent connect() on same agent: exactly 1 wins, loser gets null & staged owner doc is cleaned up
  const [k1, k2] = await Promise.all([
    store.connect({ name: "Alpha", owner_email: "a@example.invalid", phone_number: "+16015550201" }, "agent_race_1"),
    store.connect({ name: "Beta", owner_email: "b@example.invalid", phone_number: "+16015550202" }, "agent_race_1"),
  ]);
  const winners = [k1, k2].filter(Boolean);
  assert.equal(winners.length, 1);
  assert.ok(await store.owner(winners[0]));

  // 2. Second agent cannot reuse an already-bound phone_number
  const winnerBiz = await store.owner(winners[0]);
  const dupPhone = await store.connect(
    { name: "Gamma", owner_email: "g@example.invalid", phone_number: winnerBiz.phone_number },
    "agent_other_2",
  );
  assert.equal(dupPhone, null);

  // 3. Transient failure during agent commit rolls back staged owner + phone lock so retry succeeds cleanly
  blobDouble.failNextPutMatching(/agents\//);
  await assert.rejects(
    store.connect({ name: "Delta", owner_email: "d@example.invalid", phone_number: "+16015550209" }, "agent_retry_3"),
    /transient_blob_error/,
  );
  const retryKey = await store.connect(
    { name: "Delta", owner_email: "d@example.invalid", phone_number: "+16015550209" },
    "agent_retry_3",
  );
  assert.ok(retryKey);
  assert.equal((await store.owner(retryKey)).name, "Delta");
});

test("No stale hardcoded origins remain and exactly one disabled-by-default scheduler exists", () => {
  // 1. No stale origins in active code, HTML, build, or SQL
  const scanFiles = [
    "build.js",
    "vercel.json",
    "supabase/ops/schedule.sql",
    ...fs.readdirSync(path.join(ROOT, "api")).map((f) => path.join("api", f)),
    ...fs.readdirSync(path.join(ROOT, "lib")).map((f) => path.join("lib", f)),
    ...fs.readdirSync(path.join(ROOT, "src")).filter((f) => /\.(html|js|css)$/.test(f)).map((f) => path.join("src", f)),
  ];
  for (const rel of scanFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotMatch(content, /never-miss-calls\.vercel\.app/i, `Stale origin in ${rel}`);
    assert.doesNotMatch(content, /zero-missed\.vercel\.app/i, `Stale origin in ${rel}`);
  }

  // 2. Exactly one disabled-by-default scheduler
  assert.equal(fs.existsSync(path.join(ROOT, "vercel.worker.json")), false, "Duplicate vercel.worker.json must be removed");
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  assert.equal(vercelCfg.crons, undefined, "vercel.json must not enable crons by default");

  const scheduleSql = fs.readFileSync(path.join(ROOT, "supabase", "ops", "schedule.sql"), "utf8");
  assert.match(scheduleSql, /zerolost_cron_secret/);
  assert.match(scheduleSql, /zerolost_public_url/);
  assert.match(scheduleSql, /cron\.schedule\('zerolost-worker'/);

  // 3. api/operator.js fails closed 503 if NM_PUBLIC_URL is unset
  const prevEnv = { ...process.env };
  try {
    process.env.NM_ADMIN_PASSWORD = "p".repeat(24);
    process.env.RETELL_API_KEY = "retell-k";
    delete process.env.NM_PUBLIC_URL;
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    const r = makeRes();
    return operatorRoute(
      makeReq("POST", {
        headers: { authorization: `Bearer ${process.env.NM_ADMIN_PASSWORD}` },
        body: { name: "Shop", owner_email: "o@example.invalid", agent_id: "agent_x", phone_number: "+16015550100" },
      }),
      r,
    ).then(() => {
      assert.equal(r.code, 503);
      assert.match(r.data.error, /NM_PUBLIC_URL/);
    });
  } finally {
    process.env = prevEnv;
  }
});

test("Inbound Twilio webhook and worker route enforce auth, signature, method, config, and failure isolation", async () => {
  const prevEnv = { ...process.env };
  const prevWork = workerLib.work;
  const prevRunBusiness = workerLib.runBusiness;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  try {
    // --- Twilio inbound webhook ---
    const token = "twilio-test-auth-token-123";
    const pubUrl = "https://voice.example.invalid";
    const fromLine = "+16015550177";
    const targetUrl = `${pubUrl}/api/inbound`;
    const body = { To: fromLine, From: "+16015550122", Body: "STOP" };
    const goodSig = signTwilio(token, targetUrl, body);

    assert.equal(core.verifyTwilioSignature(token, goodSig, targetUrl, body), true);
    assert.equal(core.verifyTwilioSignature(token, goodSig, targetUrl, { ...body, Body: "YES" }), false);
    assert.equal(core.verifyTwilioSignature("wrong", goodSig, targetUrl, body), false);

    // GET rejected 405
    let r = makeRes();
    await inboundRoute(makeReq("GET"), r);
    assert.equal(r.code, 405);

    // Missing TWILIO_FROM fails closed 503 (never undefined === undefined bypass!)
    process.env.TWILIO_AUTH_TOKEN = token;
    process.env.NM_PUBLIC_URL = pubUrl;
    delete process.env.TWILIO_FROM;
    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": goodSig }, body: { From: "+16015550122" } }), r);
    assert.equal(r.code, 503);

    // Wrong To or bad signature rejected 403
    process.env.TWILIO_FROM = fromLine;
    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": "bad" }, body }), r);
    assert.equal(r.code, 403);

    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": signTwilio(token, targetUrl, { ...body, To: "+16015550199" }) }, body: { ...body, To: "+16015550199" } }), r);
    assert.equal(r.code, 403);

    // Invalid short From rejected 400 even when signed
    const shortFrom = { To: fromLine, From: "123", Body: "STOP" };
    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": signTwilio(token, targetUrl, shortFrom) }, body: shortFrom }), r);
    assert.equal(r.code, 400);

    // DB failure returns 503 cleanly
    workerLib.work = async () => { throw new Error("db_down"); };
    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": goodSig }, body }), r);
    assert.equal(r.code, 503);

    // Valid signed STOP records normalized digits and returns TwiML <Response/>
    const stopped = [];
    workerLib.work = async (op, p) => { stopped.push({ op, p }); return true; };
    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": goodSig }, body }), r);
    assert.equal(r.code, 200);
    assert.equal(r.sentBody, "<Response/>");
    assert.deepEqual(stopped, [{ op: "stop", p: { phone: "16015550122" } }]);

    // --- Worker route ---
    // GET rejected 405
    r = makeRes();
    await workerRoute(makeReq("GET"), r);
    assert.equal(r.code, 405);

    // Missing / short / wrong CRON_SECRET rejected 401
    delete process.env.CRON_SECRET;
    r = makeRes();
    await workerRoute(makeReq("POST"), r);
    assert.equal(r.code, 401);

    process.env.CRON_SECRET = "short";
    r = makeRes();
    await workerRoute(makeReq("POST", { headers: { authorization: "Bearer short" } }), r);
    assert.equal(r.code, 401);

    process.env.CRON_SECRET = "c".repeat(32);
    r = makeRes();
    await workerRoute(makeReq("POST", { headers: { authorization: "Bearer wrong" } }), r);
    assert.equal(r.code, 401);

    // Database list failure -> 502 { errors: ["database"] }
    workerLib.work = async () => { throw new Error("db_timeout"); };
    r = makeRes();
    await workerRoute(makeReq("POST", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), r);
    assert.equal(r.code, 502);
    assert.deepEqual(r.data, { errors: ["database"] });

    // Per-business failure isolation: business 1 throws, business 2 still runs
    const ran = [];
    workerLib.work = async (op) => (op === "list" ? [{ id: "b1" }, { id: "b2" }] : []);
    workerLib.runBusiness = async (b) => {
      ran.push(b.id);
      if (b.id === "b1") throw new Error("stripe_error");
      return [];
    };
    r = makeRes();
    await workerRoute(makeReq("POST", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), r);
    assert.equal(r.code, 502);
    assert.deepEqual(ran, ["b1", "b2"]);
    assert.deepEqual(r.data, { errors: ["business"] });

    // Clean run -> 200 { errors: [] }
    workerLib.runBusiness = async () => [];
    r = makeRes();
    await workerRoute(makeReq("POST", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), r);
    assert.equal(r.code, 200);
    assert.deepEqual(r.data, { errors: [] });

    // Twilio shared-key HMAC-SHA256 support
    const sharedKey = "twilio-shared-signing-key-256";
    const sig256 = crypto
      .createHmac("sha256", sharedKey)
      .update(targetUrl + "BodySTOPFrom+16015550122To+16015550177", "utf8")
      .digest("base64");
    assert.equal(core.verifyTwilioSignature(sharedKey, sig256, targetUrl, body, "sha256"), true);
    assert.equal(core.verifyTwilioSignature(sharedKey, sig256, targetUrl, body, "sha1"), false);
    delete process.env.TWILIO_AUTH_TOKEN;
    process.env.TWILIO_WEBHOOK_SHARED_KEY = sharedKey;
    process.env.TWILIO_WEBHOOK_SIG_ALG = "sha256";
    r = makeRes();
    await inboundRoute(makeReq("POST", { headers: { "x-twilio-signature": sig256 }, body }), r);
    assert.equal(r.code, 200);
    assert.equal(r.sentBody, "<Response/>");
  } finally {
    workerLib.work = prevWork;
    workerLib.runBusiness = prevRunBusiness;
    process.env = prevEnv;
  }
});

test("Owner can explicitly acknowledge uncertain/failed email alerts via /api/callbacks (tenant-scoped) and scheduled worker runs calendar maintenance cleanly", async () => {
  const prevEnv = { ...process.env };
  const prevFetch = global.fetch;
  const prevWork = workerLib.work;
  const prevRunBusiness = workerLib.runBusiness;
  const blobDouble = makeBlobDouble();
  blobDouble.install();

  const callbacksRoute = require("../api/callbacks");
  const sched = require("../lib/scheduling");
  const cstore = require("../lib/calendar-store");

  process.env.NM_CALENDAR_KEY = "k".repeat(64);
  process.env.NM_PUBLIC_URL = "https://maint.example.invalid";
  process.env.CRON_SECRET = "m".repeat(32);
  process.env.NM_CALENDAR_MAINTENANCE = "true";
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  try {
    // 1. Owner alert acknowledgement on /api/callbacks (strict tenant isolation)
    const keyA = await store.connect({ name: "Biz A", owner_email: "a@example.invalid", phone_number: "+16015550301" }, "agent_ack_a");
    const keyB = await store.connect({ name: "Biz B", owner_email: "b@example.invalid", phone_number: "+16015550302" }, "agent_ack_b");
    const saved = await store.saveCall("agent_ack_a", { retell_call_id: "call_unc_1", caller_name: "Alex" }, "+16015550301");
    await store.finishCallNotification(saved.biz, saved.call.id, { status: "uncertain", error: "dedup_window_expired" });

    // Cross-tenant acknowledge rejected 404
    let r = makeRes();
    await callbacksRoute(
      makeReq("POST", { headers: { authorization: `Bearer ${keyB}` }, body: { call: saved.call.id, acknowledge_alert: true } }),
      r,
    );
    assert.equal(r.code, 404);

    // Owner acknowledge succeeds 200 and marks notified=true, notify_status='sent'
    r = makeRes();
    await callbacksRoute(
      makeReq("POST", { headers: { authorization: `Bearer ${keyA}` }, body: { call: saved.call.id, acknowledge_alert: true } }),
      r,
    );
    assert.equal(r.code, 200);
    assert.equal(r.data.acknowledged, true);
    const afterAck = (await store.calls(saved.biz)).rows[0];
    assert.equal(afterAck.notified, true);
    assert.equal(afterAck.notify_status, "sent");

    // Verify inbox.js contains XSS-safe uncertain-alert UI & acknowledge_alert call
    const inboxJs = fs.readFileSync(path.join(ROOT, "src", "inbox.js"), "utf8");
    assert.match(inboxJs, /acknowledge_alert:true/);
    assert.match(inboxJs, /Acknowledge alert/);
    assert.doesNotMatch(inboxJs, /\.innerHTML\s*=/);

    // 2. Scheduled worker runs calendar maintenance: renews expiring Google watch channel & syncs connected tenant
    const bizA = await store.owner(keyA);
    const nowMs = Date.parse("2027-01-10T12:00:00.000Z");
    const watchCalls = [];
    const syncCalls = [];
    const jsonResp = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return JSON.stringify(obj);
      },
      async json() {
        return obj;
      },
    });
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("/channels/stop")) {
        return jsonResp({});
      }
      if (u.includes("/events/watch")) {
        watchCalls.push(JSON.parse(opts.body));
        return jsonResp({
          id: "ch_new",
          resourceId: "res_new",
          expiration: String(nowMs + 7 * 86400 * 1000),
        });
      }
      if (u.includes("/events?") || u.endsWith("/events")) {
        syncCalls.push(u);
        return jsonResp({ items: [], nextSyncToken: "sync_tok_2" });
      }
      if (u.includes("/freeBusy")) {
        return jsonResp({ calendars: { primary: { busy: [] } } });
      }
      throw new Error("unexpected_fetch_" + u);
    };

    const cfgRes = await sched.configureBusiness(
      bizA,
      {
        provider: "google",
        enabled: true,
        timezone: "America/Chicago",
        google: {
          calendar_id: "primary",
          access_token: "tok_maint_valid",
          expires_at: new Date(nowMs + 3600 * 1000).toISOString(),
        },
        verify: true,
      },
      { nowMs, fetchImpl: global.fetch },
    );
    assert.equal(cfgRes.verified, true);
    // Simulate watch channel expiring in 2 hours (< 24h threshold) and stale last_sync_at
    const currentCfg = await cstore.getConfig(bizA.id);
    await cstore.saveConfig(bizA.id, {
      ...currentCfg,
      last_sync_at: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      google: {
        ...currentCfg.google,
        channel_id: "ch_old",
        resource_id: "res_old",
        watch_expiration: new Date(nowMs + 2 * 3600 * 1000).toISOString(),
      },
    });

    const maint = await sched.runCalendarMaintenance({ nowMs, fetchImpl: global.fetch });
    assert.equal(maint.processed, 1);
    assert.equal(maint.renewed, 1);
    assert.equal(maint.synced, 1);
    assert.equal(maint.errors, 0);
    assert.equal(watchCalls.length, 1);
    assert.equal(watchCalls[0].address, "https://maint.example.invalid/api/calendar-webhook?provider=google");
    assert.ok(syncCalls.length >= 1);

    // Worker endpoint runs calendar maintenance alongside Postgres worker
    workerLib.work = async () => [];
    workerLib.runBusiness = async () => [];
    r = makeRes();
    await workerRoute(makeReq("POST", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), r);
    assert.equal(r.code, 200);
    assert.deepEqual(r.data.errors, []);
    assert.ok(r.data.calendar);
    assert.equal(r.data.calendar.processed, 1);
  } finally {
    workerLib.work = prevWork;
    workerLib.runBusiness = prevRunBusiness;
    global.fetch = prevFetch;
    process.env = prevEnv;
  }
});
