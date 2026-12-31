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
  const m = /^v=(\d+),d=([0-9a-fA-F]{64})$/.exec(String(header || ""));
  if (!m || !apiKey || Math.abs(now - Number(m[1])) > 5 * 60 * 1000)
    return false;
  const h = crypto.createHmac("sha256", apiKey);
  if (Buffer.isBuffer(raw)) h.update(raw);
  else h.update(String(raw), "utf8");
  h.update(m[1], "utf8");
  const want = h.digest();
  return crypto.timingSafeEqual(want, Buffer.from(m[2], "hex"));
}

// Twilio X-Twilio-Signature: base64(HMAC-SHA1|SHA256(url + sorted form key/value pairs, secret))
function verifyTwilioSignature(authToken, signature, url, params = {}, algorithm = "sha1") {
  const alg = String(algorithm || "sha1").toLowerCase();
  if (
    !authToken ||
    !signature ||
    !url ||
    typeof signature !== "string" ||
    (alg !== "sha1" && alg !== "sha256")
  )
    return false;
  let data = String(url);
  if (params && typeof params === "object") {
    for (const key of Object.keys(params).sort()) {
      const val = params[key];
      if (Array.isArray(val)) {
        for (const item of val) data += key + String(item ?? "");
      } else {
        data += key + String(val ?? "");
      }
    }
  }
  const expected = crypto
    .createHmac(alg, authToken)
    .update(data, "utf8")
    .digest("base64");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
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

async function sendEmailDetailed(to, subject, text, id, fetchImpl = global.fetch) {
  const key = process.env.RESEND_API_KEY,
    from = process.env.NM_EMAIL_FROM;
  if (!key || !from) return { status: "not_configured", retryable: false };
  const safeId = id ? String(id).slice(0, 256) : "";
  let r;
  try {
    r = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        ...(safeId ? { "Idempotency-Key": safeId } : {}),
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to, subject, text }),
      signal: AbortSignal.timeout(3500),
    });
  } catch (e) {
    return {
      status: "uncertain",
      retryable: true,
      error: clean(e?.name || e?.message || "transport_error", 120),
    };
  }
  const data =
    r && typeof r.json === "function" ? await r.json().catch(() => null) : null;
  if (r && r.ok) {
    return {
      status: "sent",
      providerId: typeof data?.id === "string" ? clean(data.id, 120) : null,
      retryable: false,
    };
  }
  const status = Number(r?.status || 0);
  const name = clean(data?.name || "", 80);
  if (status === 409) {
    if (name === "invalid_idempotent_request") {
      return {
        status: "uncertain",
        retryable: false,
        code: 409,
        error: "invalid_idempotent_request",
      };
    }
    return {
      status: "uncertain",
      retryable: true,
      code: 409,
      error: name || "concurrent_idempotent_requests",
    };
  }
  if (status === 504) {
    return {
      status: "uncertain",
      retryable: true,
      code: 504,
      error: name || "http_504",
    };
  }
  return {
    status: "failed",
    retryable: true,
    code: status,
    error: name || (status ? `http_${status}` : "send_failed"),
  };
}

async function sendEmail(to, subject, text, id) {
  const res = await sendEmailDetailed(to, subject, text, id);
  return res.status === "sent";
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
  verifyTwilioSignature,
  callFromRetell,
  sendEmail,
  sendEmailDetailed,
  readRaw,
  readRawBuffer,
  body,
  bearer,
};
