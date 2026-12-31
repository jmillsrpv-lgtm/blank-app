// Strict IANA timezone and DST-aware local/UTC scheduling helpers (Node.js Intl, zero external deps).
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_WITH_OFFSET_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:\d{2})$/;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const DEFAULT_HOURS = Object.freeze({
  mon: [["09:00", "17:00"]],
  tue: [["09:00", "17:00"]],
  wed: [["09:00", "17:00"]],
  thu: [["09:00", "17:00"]],
  fri: [["09:00", "17:00"]],
  sat: [],
  sun: [],
});

const SUPPORTED_ZONES = (() => {
  try {
    return new Set(Intl.supportedValuesOf("timeZone"));
  } catch {
    return null;
  }
})();

function isValidTimeZone(zone) {
  if (typeof zone !== "string" || !zone.trim()) return false;
  const z = zone.trim();
  if (z === "UTC") return true;
  if (!z.includes("/")) return false;
  if (SUPPORTED_ZONES && !SUPPORTED_ZONES.has(z)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function getZonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: map.weekday.toLowerCase().slice(0, 3),
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${map.hour}:${map.minute}`,
  };
}

function offsetMinutesAt(date, timeZone) {
  const p = getZonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const actual = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((asUtc - actual) / 60000);
}

function formatOffset(offsetMinutes) {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function formatLocalIsoWithOffset(date, timeZone) {
  const p = getZonedParts(date, timeZone);
  const off = offsetMinutesAt(date, timeZone);
  return `${p.date}T${p.time}:${String(p.second).padStart(2, "0")}${formatOffset(off)}`;
}

// Resolve a local wall-clock date+time in an IANA zone to exact UTC instant(s).
// Detects DST spring-forward gaps (0 matches) and fall-back overlaps (2 matches).
function resolveLocalDateTime(dateStr, timeStr, timeZone, preferredOffsetMinutes = null) {
  if (!isValidTimeZone(timeZone)) return { ok: false, error: "invalid_timezone" };
  const dm = DATE_RE.exec(String(dateStr || ""));
  const tm = TIME_RE.exec(String(timeStr || ""));
  if (!dm || !tm) return { ok: false, error: "invalid_datetime" };

  const y = Number(dm[1]), m = Number(dm[2]), d = Number(dm[3]);
  const hh = Number(tm[1]), mm = Number(tm[2]);
  // Verify calendar date did not roll over (e.g., 2026-02-31)
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) {
    return { ok: false, error: "invalid_date" };
  }

  const wallUtcMs = Date.UTC(y, m - 1, d, hh, mm, 0);
  // Probe offsets around wallUtcMs (-14h to +14h) at -24h, 0, +24h to discover all distinct zone offsets near this date
  const candidateOffsets = new Set();
  for (const delta of [-24, -6, 0, 6, 24]) {
    candidateOffsets.add(offsetMinutesAt(new Date(wallUtcMs + delta * 3600000), timeZone));
  }

  const matches = [];
  const seenMs = new Set();
  for (const off of [...candidateOffsets].sort((a, b) => b - a)) {
    const utcMs = wallUtcMs - off * 60000;
    if (seenMs.has(utcMs)) continue;
    const probe = new Date(utcMs);
    const p = getZonedParts(probe, timeZone);
    if (p.year === y && p.month === m && p.day === d && p.hour === hh && p.minute === mm) {
      seenMs.add(utcMs);
      const exactOff = offsetMinutesAt(probe, timeZone);
      matches.push({
        utcMs,
        utcIso: probe.toISOString(),
        offsetMinutes: exactOff,
        localIsoWithOffset: formatLocalIsoWithOffset(probe, timeZone),
      });
    }
  }

  matches.sort((a, b) => a.utcMs - b.utcMs);
  if (matches.length === 0) {
    return { ok: false, error: "dst_nonexistent_time" };
  }
  if (matches.length > 1) {
    if (Number.isInteger(preferredOffsetMinutes)) {
      const picked = matches.find((x) => x.offsetMinutes === preferredOffsetMinutes);
      if (picked) return { ok: true, ...picked };
    }
    return {
      ok: false,
      error: "dst_ambiguous_time",
      candidates: matches.map((x) => x.localIsoWithOffset),
    };
  }
  return { ok: true, ...matches[0] };
}

function parseSlotStart(input, timeZone) {
  if (!isValidTimeZone(timeZone)) return { ok: false, error: "invalid_timezone" };
  if (typeof input === "string" && ISO_WITH_OFFSET_RE.test(input.trim())) {
    const ms = Date.parse(input.trim());
    if (!Number.isFinite(ms)) return { ok: false, error: "invalid_datetime" };
    const dt = new Date(ms);
    return {
      ok: true,
      utcMs: ms,
      utcIso: dt.toISOString(),
      offsetMinutes: offsetMinutesAt(dt, timeZone),
      localIsoWithOffset: formatLocalIsoWithOffset(dt, timeZone),
    };
  }
  if (input && typeof input === "object" && input.date && input.time) {
    return resolveLocalDateTime(input.date, input.time, timeZone, input.offset_minutes ?? null);
  }
  return { ok: false, error: "invalid_datetime" };
}

function formatLocalSlot(utcIso, timeZone) {
  const dt = new Date(utcIso);
  const p = getZonedParts(dt, timeZone);
  const off = offsetMinutesAt(dt, timeZone);
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(dt);
  return {
    date: p.date,
    time: p.time,
    weekday: p.weekday,
    timezone: timeZone,
    offset: formatOffset(off),
    local_iso: formatLocalIsoWithOffset(dt, timeZone),
    label,
  };
}

function normalizeBusinessHours(raw) {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_HOURS };
  const out = {};
  for (const d of DAYS) {
    const spans = Array.isArray(raw[d]) ? raw[d] : [];
    const cleanSpans = [];
    for (const span of spans.slice(0, 4)) {
      if (!Array.isArray(span) || span.length !== 2) continue;
      if (!TIME_RE.test(String(span[0])) || !TIME_RE.test(String(span[1]))) continue;
      if (span[0] < span[1]) cleanSpans.push([String(span[0]), String(span[1])]);
    }
    out[d] = cleanSpans;
  }
  return out;
}

function mergeBusyIntervals(intervals) {
  const parsed = [];
  for (const item of intervals || []) {
    const s = Date.parse(item.start);
    const e = Date.parse(item.end);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      parsed.push([s, e]);
    }
  }
  parsed.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of parsed) {
    if (!merged.length || s > merged[merged.length - 1][1]) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }
  return merged;
}

function overlapsBusy(startMs, endMs, mergedBusy) {
  // Half-open [start, end) overlap check
  for (const [bs, be] of mergedBusy) {
    if (be <= startMs) continue;
    if (bs >= endMs) break;
    return true;
  }
  return false;
}

function nextDateString(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function generateBusinessSlots(config, rangeStartMs, rangeEndMs, busyIntervals = [], nowMs = Date.now()) {
  const timeZone = config.timezone;
  if (!isValidTimeZone(timeZone)) return [];
  const durationMs = Math.max(15, Math.min(240, Number(config.duration_minutes) || 60)) * 60000;
  const bufferMs = Math.max(0, Math.min(120, Number(config.buffer_minutes) || 0)) * 60000;
  const leadMs = Math.max(0, Math.min(1440, Number(config.lead_minutes ?? 30))) * 60000;
  const hours = normalizeBusinessHours(config.business_hours);
  const mergedBusy = mergeBusyIntervals(busyIntervals);
  const earliestMs = Math.max(rangeStartMs, nowMs + leadMs);

  const startLocal = getZonedParts(new Date(rangeStartMs), timeZone);
  const endLocal = getZonedParts(new Date(rangeEndMs), timeZone);

  const slots = [];
  let cursorDate = startLocal.date;
  let guard = 0;
  while (cursorDate <= endLocal.date && guard < 35) {
    guard++;
    const noon = resolveLocalDateTime(cursorDate, "12:00", timeZone);
    if (noon.ok) {
      const weekday = getZonedParts(new Date(noon.utcMs), timeZone).weekday;
      for (const [openStr, closeStr] of hours[weekday] || []) {
        const openRes = resolveLocalDateTime(cursorDate, openStr, timeZone);
        const closeRes = resolveLocalDateTime(cursorDate, closeStr, timeZone);
        const openMs = openRes.ok ? openRes.utcMs : null;
        const closeMs = closeRes.ok ? closeRes.utcMs : null;
        if (!openMs || !closeMs || closeMs <= openMs) continue;

        for (let t = openMs; t + durationMs <= closeMs; t += durationMs + bufferMs) {
          const end = t + durationMs;
          if (t < earliestMs || end > rangeEndMs) continue;
          const checkStart = t - bufferMs;
          const checkEnd = end + bufferMs;
          if (overlapsBusy(checkStart, checkEnd, mergedBusy)) continue;
          const startUtc = new Date(t).toISOString();
          const endUtc = new Date(end).toISOString();
          slots.push({
            start_utc: startUtc,
            end_utc: endUtc,
            ...formatLocalSlot(startUtc, timeZone),
          });
        }
      }
    }
    cursorDate = nextDateString(cursorDate);
  }
  return slots;
}

function dayWindowUtc(dateStr, timeZone, days = 1) {
  if (!isValidTimeZone(timeZone) || !DATE_RE.test(String(dateStr || ""))) return null;
  const startRes = resolveLocalDateTime(dateStr, "00:00", timeZone);
  let endDate = dateStr;
  for (let i = 0; i < Math.max(1, Math.min(7, days)); i++) endDate = nextDateString(endDate);
  const endRes = resolveLocalDateTime(endDate, "00:00", timeZone);
  if (!startRes.ok || !endRes.ok) {
    // Fallback to wide UTC bounds if midnight itself is a DST transition
    const base = Date.parse(dateStr + "T00:00:00Z");
    return { startMs: base - 14 * 3600000, endMs: base + (days * 24 + 14) * 3600000 };
  }
  return { startMs: startRes.utcMs, endMs: endRes.utcMs };
}

module.exports = {
  DEFAULT_HOURS,
  isValidTimeZone,
  getZonedParts,
  offsetMinutesAt,
  formatOffset,
  formatLocalIsoWithOffset,
  resolveLocalDateTime,
  parseSlotStart,
  formatLocalSlot,
  normalizeBusinessHours,
  mergeBusyIntervals,
  overlapsBusy,
  generateBusinessSlots,
  dayWindowUtc,
};
