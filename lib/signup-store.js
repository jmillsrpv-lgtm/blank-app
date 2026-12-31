// Explicit signup storage selection, preservation, migration, and rollback
// between core's Supabase RPC (public.zm_capture_signup -> public.zm_business_signups)
// and pilot's private Vercel Blob store (requests/<reverseTime>-<id>.json).
// Never silently switches backends when both Supabase and Blob credentials exist.
const { randomUUID } = require("node:crypto");
const { clean, sha256 } = require("./core");
const defaultStore = require("./store");

const VALID_MODES = new Set(["supabase", "blob", "dual"]);
const CORE_FIELDS = [
  "name",
  "business_name",
  "business_type",
  "phone",
  "hours",
  "booking_tool",
  "source",
  "page",
  "utm",
];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function storageError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function resolveSignupStorage(env = process.env) {
  const raw = String(env.NM_SIGNUP_STORAGE || "")
    .trim()
    .toLowerCase();
  const hasSupabase = Boolean(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY);
  const hasBlob = Boolean(env.BLOB_READ_WRITE_TOKEN);

  if (raw) {
    if (!VALID_MODES.has(raw)) {
      throw storageError(
        "signup_storage_invalid",
        `Unsupported NM_SIGNUP_STORAGE value: ${raw}`,
      );
    }
    if ((raw === "supabase" || raw === "dual") && !hasSupabase) {
      throw storageError(
        "signup_storage_not_configured",
        "Supabase URL and publishable key are required for this signup storage mode.",
      );
    }
    return { mode: raw, explicit: true, hasSupabase, hasBlob };
  }

  if (hasSupabase && hasBlob) {
    throw storageError(
      "signup_storage_ambiguous",
      "Both Supabase and Vercel Blob are configured; set NM_SIGNUP_STORAGE=supabase|blob|dual explicitly.",
    );
  }
  if (hasSupabase) {
    return { mode: "supabase", explicit: false, hasSupabase: true, hasBlob: false };
  }
  if (hasBlob) {
    return { mode: "blob", explicit: false, hasSupabase: false, hasBlob: true };
  }
  throw storageError(
    "signup_storage_not_configured",
    "Configure NM_SIGNUP_STORAGE and backing store credentials before accepting signups.",
  );
}

function normalizeSignupRecord(data) {
  if (!data || typeof data !== "object") return null;
  const email = clean(data.email, 240).toLowerCase();
  if (!EMAIL_RE.test(email)) return null;
  const record = { email };
  for (const k of CORE_FIELDS) {
    if (typeof data[k] === "string") {
      const v = clean(data[k], 300);
      if (v) record[k] = v;
    }
  }
  if (
    data.missed !== undefined &&
    data.missed !== null &&
    data.missed !== "" &&
    Number.isInteger(Number(data.missed)) &&
    Number(data.missed) >= 0
  ) {
    record.missed = Number(data.missed);
  }
  return record;
}

function toSupabaseRpcArgs(record) {
  const args = { p_email: clean(record.email, 200).toLowerCase() };
  for (const f of CORE_FIELDS) {
    const v = clean(record[f], 400);
    if (v) args["p_" + f] = v;
  }
  if (record.missed !== undefined && !args.p_utm) {
    args.p_utm = clean(`missed/week ${record.missed}`, 400);
  }
  return args;
}

async function saveSignupToSupabase(
  record,
  { env = process.env, fetchImpl = global.fetch } = {},
) {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) {
    throw storageError("signup_storage_not_configured");
  }
  const args = toSupabaseRpcArgs(record);
  const r = await fetchImpl(
    `${url.replace(/\/$/, "")}/rest/v1/rpc/zm_capture_signup`,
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
  const ok = r.ok && (await r.json().catch(() => false)) === true;
  if (!ok) {
    throw storageError(`supabase_signup_${r.status}`, `Supabase signup failed (${r.status})`);
  }
  return { backend: "supabase", args };
}

function reverseTime(ms = Date.now()) {
  const clamped = Math.max(0, Math.min(9999999999999, Math.floor(ms)));
  return String(9999999999999 - clamped).padStart(13, "0");
}

function buildRequestPath(suffix, createdMs = Date.now()) {
  return `requests/${reverseTime(createdMs)}-${suffix}.json`;
}

async function saveSignupToBlob(
  record,
  {
    store = defaultStore,
    nowMs = Date.now(),
    originBackend = "blob",
    idempotencyKey = "",
  } = {},
) {
  const created = record.created || new Date(nowMs).toISOString();
  const createdMs = Number.isFinite(Date.parse(created)) ? Date.parse(created) : nowMs;
  const payload = {
    ...record,
    created,
    origin_backend: record.origin_backend || originBackend,
  };
  if (idempotencyKey) {
    const idemIndexPath = `requests-idem/${sha256(idempotencyKey)}.json`;
    let indexed = await store.read(idemIndexPath);
    if (indexed && indexed.path) {
      const existingReq = await store.read(indexed.path);
      if (existingReq) {
        return { backend: "blob", path: indexed.path, deduplicated: true };
      }
    }
    const path =
      indexed?.path ||
      buildRequestPath(`idem-${sha256(idempotencyKey).slice(0, 32)}`, createdMs);
    if (!indexed) {
      try {
        await store.put(idemIndexPath, { path, created }, false);
      } catch (err) {
        indexed = await store.read(idemIndexPath);
        if (indexed && indexed.path) {
          const racedReq = await store.read(indexed.path);
          if (racedReq) {
            return { backend: "blob", path: indexed.path, deduplicated: true };
          }
        } else {
          throw err;
        }
      }
    }
    const targetPath = indexed?.path || path;
    try {
      await store.put(targetPath, payload, false);
    } catch (err) {
      const raced = await store.read(targetPath);
      if (raced) return { backend: "blob", path: targetPath, deduplicated: true };
      throw err;
    }
    return { backend: "blob", path: targetPath, deduplicated: false };
  }
  const path = buildRequestPath(randomUUID(), createdMs);
  await store.put(path, payload, false);
  return { backend: "blob", path, deduplicated: false };
}

async function saveSignup(
  record,
  {
    env = process.env,
    fetchImpl = global.fetch,
    store = defaultStore,
    nowMs = Date.now(),
    idempotencyKey = "",
  } = {},
) {
  const cfg = resolveSignupStorage(env);
  if (cfg.mode === "supabase") {
    await saveSignupToSupabase(record, { env, fetchImpl });
    return { mode: "supabase", backends: ["supabase"] };
  }
  if (cfg.mode === "blob") {
    const res = await saveSignupToBlob(record, {
      store,
      nowMs,
      originBackend: "blob",
      idempotencyKey,
    });
    return { mode: "blob", backends: ["blob"], path: res.path };
  }
  // Explicit dual-write cutover/soak mode: write authoritative Supabase first,
  // then private Blob marked with origin_backend='dual'. Fail closed if either fails.
  try {
    await saveSignupToSupabase(record, { env, fetchImpl });
  } catch (err) {
    const wrapped = storageError(
      "dual_signup_supabase_failed",
      `Dual-write failed on Supabase primary: ${err.message}`,
    );
    wrapped.cause = err;
    throw wrapped;
  }
  try {
    const res = await saveSignupToBlob(record, {
      store,
      nowMs,
      originBackend: "dual",
      idempotencyKey: idempotencyKey || undefined,
    });
    return { mode: "dual", backends: ["supabase", "blob"], path: res.path };
  } catch (err) {
    const wrapped = storageError(
      "dual_signup_blob_failed",
      `Dual-write saved to Supabase but failed on private Blob secondary: ${err.message}`,
    );
    wrapped.supabaseSaved = true;
    wrapped.cause = err;
    throw wrapped;
  }
}

function buildSupabaseLeadMigrationPath(row) {
  const createdIso = row.created_at || row.created || new Date(0).toISOString();
  const createdMs = Number.isFinite(Date.parse(createdIso))
    ? Date.parse(createdIso)
    : 0;
  const identity =
    row.id != null && String(row.id).trim()
      ? `id:${String(row.id).trim()}`
      : `email:${clean(row.email, 240).toLowerCase()}|at:${createdIso}`;
  return {
    path: buildRequestPath(`sb-${sha256(identity).slice(0, 32)}`, createdMs),
    createdIso,
    identity,
  };
}

// Idempotently backfill exported Supabase zm_business_signups rows into private Blob
// before switching NM_SIGNUP_STORAGE from 'supabase'/'dual' to 'blob'.
async function migrateSupabaseLeadsToBlob(
  rows,
  { store = defaultStore, dryRun = false } = {},
) {
  const report = {
    total: Array.isArray(rows) ? rows.length : 0,
    migrated: 0,
    skipped: 0,
    failed: [],
    dryRun: Boolean(dryRun),
  };
  for (let i = 0; i < report.total; i++) {
    const row = rows[i];
    const normalized = normalizeSignupRecord(row);
    if (!normalized) {
      report.failed.push({ index: i, reason: "invalid_email" });
      continue;
    }
    const { path, createdIso } = buildSupabaseLeadMigrationPath(row);
    const existing = await store.read(path);
    if (existing) {
      report.skipped++;
      continue;
    }
    if (dryRun) {
      report.migrated++;
      continue;
    }
    const payload = {
      ...normalized,
      created: createdIso,
      origin_backend: "supabase",
      migrated_from: "supabase",
      source_id: row.id != null ? String(row.id) : null,
    };
    try {
      await store.put(path, payload, false);
      report.migrated++;
    } catch (err) {
      const raced = await store.read(path).catch(() => null);
      if (raced) {
        report.skipped++;
      } else {
        report.failed.push({
          index: i,
          source_id: payload.source_id,
          reason: err?.message || "blob_write_failed",
        });
      }
    }
  }
  return report;
}

// Idempotently replay Blob-only leads back to Supabase zm_capture_signup during a
// rollback from 'blob' -> 'supabase'/'dual'. Skips rows already originated in Supabase
// or 'dual' mode, and records private rollback markers so re-runs do not duplicate.
async function rollbackBlobLeadsToSupabase(
  blobRows,
  {
    env = process.env,
    fetchImpl = global.fetch,
    store = defaultStore,
    dryRun = false,
    nowMs = Date.now(),
  } = {},
) {
  const report = {
    total: Array.isArray(blobRows) ? blobRows.length : 0,
    replayed: 0,
    skipped_already_in_supabase: 0,
    skipped_already_rolled_back: 0,
    failed: [],
    dryRun: Boolean(dryRun),
  };
  for (let i = 0; i < report.total; i++) {
    const row = blobRows[i];
    if (!row || typeof row !== "object") {
      report.failed.push({ index: i, reason: "invalid_row" });
      continue;
    }
    if (
      row.origin_backend === "supabase" ||
      row.origin_backend === "dual" ||
      row.migrated_from === "supabase"
    ) {
      report.skipped_already_in_supabase++;
      continue;
    }
    const normalized = normalizeSignupRecord(row);
    if (!normalized) {
      report.failed.push({ index: i, reason: "invalid_email" });
      continue;
    }
    const markerKey = sha256(
      `${row._path || ""}|${normalized.email}|${row.created || ""}|${normalized.phone || ""}`,
    );
    const markerPath = `migrations/signup-rollback/${markerKey}.json`;
    const already = await store.read(markerPath);
    if (already) {
      report.skipped_already_rolled_back++;
      continue;
    }
    if (dryRun) {
      report.replayed++;
      continue;
    }
    try {
      await saveSignupToSupabase(normalized, { env, fetchImpl });
      await store.put(
        markerPath,
        {
          rolled_back_at: new Date(nowMs).toISOString(),
          email_sha256: sha256(normalized.email),
          created: row.created || null,
        },
        true,
      );
      report.replayed++;
    } catch (err) {
      report.failed.push({
        index: i,
        reason: err?.code || err?.message || "supabase_replay_failed",
      });
    }
  }
  return report;
}

module.exports = {
  VALID_MODES,
  CORE_FIELDS,
  resolveSignupStorage,
  normalizeSignupRecord,
  toSupabaseRpcArgs,
  saveSignupToSupabase,
  saveSignupToBlob,
  saveSignup,
  buildSupabaseLeadMigrationPath,
  migrateSupabaseLeadsToBlob,
  rollbackBlobLeadsToSupabase,
};
