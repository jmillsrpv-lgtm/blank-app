const { rpc, sendEmail, sha256 } = require("./core");
const { retell, prompt, greeting } = require("./agent");
const { validate } = require("./riley");
const work = (op, p = {}) =>
  rpc("zl_worker", { op, p, p_secret: process.env.NM_SERVER_SECRET });
const day = 86400000;
const digits = (n) => String(n || "").replace(/\D/g, "");
const clock = (date, zone) => ({
  date: date.toLocaleDateString("sv-SE", { timeZone: zone }),
  hour: Number(
    date.toLocaleTimeString("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      hourCycle: "h23",
    }),
  ),
});
function script(b, r, date) {
  const away = !!r.start && date >= r.start && date <= r.end;
  const extra = away
    ? "Take messages only. No dispatch or appointments. Inform callers: " +
      r.message
    : "";
  return {
    general_prompt:
      prompt(b) + "\nApproved business information: " + r.facts + "\n" + extra,
    begin_message: away
      ? greeting(b).replace(
          "Who am I speaking with?",
          r.message + " Who am I speaking with?",
        )
      : greeting(b),
  };
}
function decision(c, inv, r, hour, now) {
  if (inv.currency !== "usd" || inv.id !== c.invoice) return "review";
  if (inv.status === "paid" && inv.amount_paid > 0) return "paid";
  if (
    inv.status !== "open" ||
    !inv.due_date ||
    inv.amount_remaining !== c.cents ||
    digits(inv.customer_phone) !== digits(c.from_number) ||
    !/^1\d{10}$/.test(digits(c.from_number))
  )
    return "review";
  if (
    !r.enabled ||
    c.blocked ||
    !c.consent_at ||
    c.escalated ||
    c.cents < 100 * r.threshold ||
    now < inv.due_date * 1000 ||
    hour < 10 ||
    hour >= 17
  )
    return "wait";
  if (c.last_sent && now - new Date(c.last_sent) < r.interval * day)
    return "wait";
  if (c.sent >= r.limit) return "escalate";
  return /^https:\/\/invoice\.stripe\.com\//.test(inv.hosted_invoice_url)
    ? "send"
    : "review";
}
async function syncInvoice(b, c, r, hour) {
  const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
  const inv = await stripe.invoices.retrieve(
    c.invoice,
    {},
    { stripeAccount: b.stripe_account },
  );
  const action = decision(c, inv, r, hour, Date.now());
  const ref = { id: c.id, version: c.changed };
  if (action === "paid") {
    if (await work("paid", { ...ref, amount: inv.amount_paid })) {
      c.outcome = "Paid";
      c.cents = inv.amount_paid;
      c.changed = new Date();
    }
  } else if (action === "escalate" || (action === "review" && !c.escalated)) {
    if (
      await sendEmail(
        b.owner_email,
        "Please check invoice " + c.invoice,
        "Automated reminders paused. Check the invoice in Stripe and follow up manually.",
        "invoice-" + sha256(c.id + c.changed),
      )
    )
      await work("escalate", ref);
  } else if (action === "send" && process.env.SMS_ENABLED === "true") {
    const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM } = process.env;
    if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM)
      throw Error("sms_config");
    const client = require("twilio")(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
    const phone = digits(c.from_number);
    if (await work("claim", { ...ref, phone, rules: b.rules })) {
      try {
        await client.messages.create({
          from: TWILIO_FROM,
          to: "+" + phone,
          body:
            b.name +
            ": Your invoice is past due. Review and pay securely: " +
            inv.hosted_invoice_url +
            " Reply STOP to opt out.",
        });
      } catch {
        await work("escalate", ref);
        await sendEmail(
          b.owner_email,
          "Check SMS delivery",
          "Could not confirm delivery for " +
            c.invoice +
            ". Check Twilio before resending.",
        );
        throw Error("sms_failed");
      }
    }
  }
}
async function runBusiness(b) {
  const r = validate(b.rules),
    now = new Date(),
    local = clock(now, r.zone),
    business = b.id,
    errors = [];
  if (b.retell_llm_id && Object.keys(b.rules).length) {
    const payload = script(b, r, local.date),
      hash = sha256(JSON.stringify(payload));
    if (hash !== b.published)
      try {
        await retell(
          "/update-retell-llm/" + encodeURIComponent(b.retell_llm_id),
          payload,
        );
        await work("published", { business, hash });
      } catch {
        errors.push("receptionist");
      }
  }
  const calls = await work("calls", { business });
  for (const c of calls)
    if (c.outcome === "Invoiced" && b.stripe_account && c.invoice) {
      try {
        await syncInvoice(b, c, r, local.hour);
      } catch {
        errors.push("invoice");
      }
    }
  if (local.hour >= 8 && b.digest_day !== local.date) {
    const list = calls.filter((c) =>
      ["Waiting", "Disputed", "Invoiced"].includes(c.outcome),
    );
    const paid = calls
      .filter(
        (c) => c.outcome === "Paid" && now - new Date(c.changed) < 7 * day,
      )
      .reduce((n, c) => n + c.cents, 0);
    const cost = calls
      .filter(
        (c) =>
          clock(new Date(c.started_at), r.zone).date.slice(0, 7) ===
          local.date.slice(0, 7),
      )
      .reduce((n, c) => n + Number(c.fee), 0);
    const text = [
      "Last 7 days: $" + (paid / 100).toFixed(2) + " confirmed paid.",
      "This month: $" +
        cost.toFixed(2) +
        " recorded call costs. " +
        (cost >= 16 ? "Approaching or above the $20 allowance." : ""),
      "Follow up: " + list.length,
      ...list.map((c) =>
        [
          c.caller_name || "Caller",
          c.outcome,
          c.invoice || "",
          c.cents ? "$" + (c.cents / 100).toFixed(2) : "",
          c.escalated || c.blocked ? "Manual review" : "",
        ].join(" "),
      ),
    ].join("\n");
    if (
      await sendEmail(
        b.owner_email,
        b.name + " · Daily check-in",
        text,
        "digest-" + business + "-" + local.date,
      )
    )
      await work("digest", { business, day: local.date });
    else errors.push("digest");
  }
  return errors;
}
module.exports = { work, runBusiness, decision, script, clock, digits };
