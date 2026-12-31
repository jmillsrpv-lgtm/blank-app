// Shared durable email-alert delivery state machine for Retell webhooks.
// Coordinates atomic claim -> Resend send (with frozen canonical payload & Idempotency-Key)
// -> durable finish across both Postgres (api/retell-webhook.js) and private Blob (api/pilot-hook.js).
//
// Resend keeps Idempotency-Key entries for 24 hours. We use a conservative 20-hour
// safe-retry window (72,000s) for uncertain/crashed-in-flight deliveries so:
// - Confirmed sent alerts are NEVER re-sent (even >24h later).
// - Definite rejections ('failed') retry safely even past 24h without losing the alert.
// - Uncertain/crashed-in-flight attempts retry inside 20h using the frozen byte-identical
//   payload and same Idempotency-Key, and stop at 'uncertain' (manual review) once past 20h.

const DEFAULT_LEASE_SECONDS = 30;
const DEFAULT_DEDUP_WINDOW_SECONDS = 20 * 3600; // 20h conservative margin inside Resend's 24h TTL

async function deliverCallAlert({
  claim,
  finish,
  sendEmailImpl,
  payload,
  retryHttpStatus = 500,
}) {
  const claimed = await claim(payload);
  if (!claimed || typeof claimed !== "object") {
    return { outcome: "claim_error", httpStatus: retryHttpStatus };
  }
  if (claimed.action === "already_sent") {
    return {
      outcome: "already_sent",
      providerId: claimed.notify_provider_id || null,
      httpStatus: 204,
    };
  }
  if (claimed.action === "manual_review_required") {
    return {
      outcome: "manual_review_required",
      reason: claimed.reason || "dedup_window_expired",
      httpStatus: 204,
    };
  }
  if (claimed.action === "in_flight") {
    return { outcome: "in_flight", httpStatus: 503 };
  }
  if (claimed.action !== "send") {
    return { outcome: claimed.action || "unknown", httpStatus: retryHttpStatus };
  }

  const canonical = claimed.payload || payload;
  const result = await sendEmailImpl(
    canonical.to,
    canonical.subject,
    canonical.text,
    canonical.idempotency_key,
  );

  if (result.status === "not_configured") {
    await finish({ status: "failed", error: "email_not_configured" }).catch(() => {});
    return { outcome: "not_configured", httpStatus: 204 };
  }

  if (result.status === "sent") {
    // Retry finalization once immediately on transient storage error to minimize uncertain-sent window.
    let persisted = false;
    for (let i = 0; i < 2; i++) {
      try {
        const ok = await finish({
          status: "sent",
          providerId: result.providerId || null,
        });
        if (ok !== false) {
          persisted = true;
          break;
        }
      } catch {}
    }
    if (!persisted) {
      return {
        outcome: "sent_unpersisted",
        providerId: result.providerId || null,
        httpStatus: retryHttpStatus,
      };
    }
    return {
      outcome: "sent",
      providerId: result.providerId || null,
      httpStatus: 204,
    };
  }

  if (result.status === "failed") {
    await finish({
      status: "failed",
      error: result.error || "send_failed",
    }).catch(() => {});
    return {
      outcome: "failed",
      error: result.error || "send_failed",
      httpStatus: retryHttpStatus,
    };
  }

  // result.status === "uncertain" (transport error, timeout, 504, 409)
  await finish({
    status: "uncertain",
    error: result.error || "uncertain_delivery",
  }).catch(() => {});

  if (result.retryable === false) {
    return {
      outcome: "manual_review_required",
      reason: result.error || "invalid_idempotent_request",
      httpStatus: 204,
    };
  }
  return {
    outcome: "uncertain_retryable",
    error: result.error || "uncertain_delivery",
    httpStatus: retryHttpStatus,
  };
}

module.exports = {
  DEFAULT_LEASE_SECONDS,
  DEFAULT_DEDUP_WINDOW_SECONDS,
  deliverCallAlert,
};
