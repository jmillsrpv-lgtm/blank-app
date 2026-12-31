// Shared server helpers. Files outside api/ are not exposed as routes.
const crypto = require("crypto");

const sha256 = (s) =>
  crypto.createHash("sha256").update(String(s)).digest("hex");
const clean = (v, n) =>
  String(v == null ? "" : v)
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, n);
const safeEqual = (a, b) => {
  const x = Buffer.from(sha256(a)),
    y = Buffer.from(sha256(b));
  return crypto.timingSafeEqual(x, y);
};

async function rpc(fn, args) {
  if (process.env.NM_DATABASE_URL) {
    return require("./postgres").rpc(fn, args);
  }
  const url = process.env.SUPABASE_URL,
    key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("database_not_configured");
  const r = await fetch(
    `${url.replace(/\/$/, "")}/rest/v1/rpc/${encodeURIComponent(fn)}`,
    {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(4500),
    },
  );
  const text = await r.text();
  if (!r.ok) throw new Error(`db_${r.status}`);
  return text ? JSON.parse(text) : null;
}

// X-Retell-Signature is "v=<ms>,d=<hmac-sha256 of body+ms>", keyed with the API key.
function verifyRetell(raw, header, apiKey, now = Date.now()) {
  const m = /^v=(\d+),d=([0-9a-f]{64})$/.exec(String(header || ""));
  if (!m || !apiKey || Math.abs(now - Number(m[1])) > 5 * 60 * 1000)
    return false;
  const h = crypto.createHmac("sha256", apiKey);
  if (Buffer.isBuffer(raw)) h.update(raw);
  else h.update(String(raw), "utf8");
  h.update(m[1], "utf8");
  const want = h.digest();
  return crypto.timingSafeEqual(want, Buffer.from(m[2], "hex"));
}

function callFromRetell(call) {
  const a = call.call_analysis || {},
    d = a.custom_analysis_data || {};
  return {
    retell_call_id: clean(call.call_id, 100),
    from_number: clean(d.callback_number || call.from_number, 40),
    caller_name: clean(d.caller_name, 120),
    need: clean(d.need, 400),
    urgent: d.urgent === true || d.urgent === "true",
    summary: clean(a.call_summary, 2000),
    transcript: clean(call.transcript, 20000),
    started_at: call.start_timestamp
      ? new Date(call.start_timestamp).toISOString()
      : null,
    duration_seconds:
      call.start_timestamp && call.end_timestamp
        ? Math.round((call.end_timestamp - call.start_timestamp) / 1000)
        : null,
  };
}

async function sendEmail(to, subject, text, id) {
  const key = process.env.RESEND_API_KEY,
    from = process.env.NM_EMAIL_FROM;
  if (!key || !from) return false;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      ...(id ? { "Idempotency-Key": id } : {}),
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to, subject, text }), signal: AbortSignal.timeout(3500),
  });
  return r.ok;
}

async function readRawBuffer(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8");
    n += buf.length;
    if (n > 1_000_000) throw new Error("too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readRaw(req) {
  return (await readRawBuffer(req)).toString("utf8");
}

const body = (req) => {
  let b = req.body;
  if (typeof b === "string") {
    try {
      b = JSON.parse(b);
    } catch (_) {
      return null;
    }
  }
  return b && typeof b === "object" ? b : null;
};
const bearer = (req) =>
  (/^Bearer (.+)$/.exec(req.headers.authorization || "") || [])[1] || "";

module.exports = {
  sha256,
  clean,
  safeEqual,
  rpc,
  verifyRetell,
  callFromRetell,
  sendEmail,
  readRaw,
  readRawBuffer,
  body,
  bearer,
};
