const { bearer, body, rpc, sha256 } = require("../lib/core");
async function issue(stripe, account, input, billing) {
  const options = { stripeAccount: account };
  const customer = await stripe.customers.retrieve(input.customer, {}, options);
  if (
    customer.deleted ||
    customer.email?.toLowerCase() !== input.email.toLowerCase()
  )
    return false;
  const reservation = await billing("reserve", {
    id: input.id,
    version: input.version,
  });
  if (!reservation) return false;
  const trace = sha256(input.id + reservation.version);
  const opts = (k) => ({ ...options, idempotencyKey: trace + k });
  const invoice = await stripe.invoices.create(
    {
      customer: customer.id,
      collection_method: "send_invoice",
      auto_advance: false,
      pending_invoice_items_behavior: "exclude",
      days_until_due: 7,
      currency: "usd",
      metadata: { call: input.id },
    },
    opts("create"),
  );
  await stripe.invoiceItems.create(
    {
      customer: customer.id,
      invoice: invoice.id,
      amount: reservation.amount,
      currency: "usd",
      description: input.description,
    },
    opts("item"),
  );
  const draft = await stripe.invoices.retrieve(invoice.id, {}, options);
  if (draft.total !== reservation.amount || draft.status !== "draft")
    return false;
  if (
    !(await billing("link", {
      id: input.id,
      version: reservation.version,
      invoice: invoice.id,
    }))
  )
    return false;
  await stripe.invoices.finalizeInvoice(
    invoice.id,
    { auto_advance: false },
    opts("finalize"),
  );
  await stripe.invoices.sendInvoice(invoice.id, {}, opts("send"));
  return true;
}
module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  const key = bearer(req);
  if (key.length < 32) return res.status(401).end();
  const billing = (op, p = {}) =>
    rpc("zl_billing", {
      p_secret: process.env.NM_SERVER_SECRET,
      p_key: key,
      op,
      p,
    });
  try {
    const b = await billing("account");
    if (!b) return res.status(401).end();
    const env = process.env;
    const enabled = !!env.STRIPE_SECRET_KEY && env.BILLING_ENABLED === "true";
    if (req.method === "GET")
      return res.json({
        fee: b.fee,
        canIssue: !!b.account && enabled,
        canSubscribe: !!b.customer && enabled && !!env.STRIPE_PRICE_ID,
      });
    if (!enabled || req.method !== "POST") return res.status(503).end();
    const stripe = require("stripe")(env.STRIPE_SECRET_KEY);
    const input = body(req) || {};
    if (
      input.action === "issue" &&
      b.account &&
      /^cus_[a-zA-Z0-9]+$/.test(input.customer) &&
      typeof input.email === "string" &&
      input.email.includes("@") &&
      typeof input.description === "string" &&
      input.description.trim() &&
      input.description.length <= 200
    ) {
      const ok = await issue(stripe, b.account, input, billing);
      return res.status(ok ? 200 : 409).json({ ok });
    }
    if (input.action === "subscription" && b.customer && env.STRIPE_PRICE_ID) {
      const root = new URL(env.NM_PUBLIC_URL).origin + "/billing";
      const subs = await stripe.subscriptions.list({
        customer: b.customer,
        status: "all",
        limit: 100,
      });
      const active = subs.data.some(
        (s) => !["canceled", "incomplete_expired"].includes(s.status),
      );
      if (active) {
        const portal = await stripe.billingPortal.sessions.create({
          customer: b.customer,
          return_url: root,
        });
        return res.json({ url: portal.url });
      }
      const session = await stripe.checkout.sessions.create(
        {
          customer: b.customer,
          mode: "subscription",
          line_items: [{ price: env.STRIPE_PRICE_ID, quantity: 1 }],
          success_url: root,
          cancel_url: root,
        },
        {
          idempotencyKey: sha256(
            b.customer + env.STRIPE_PRICE_ID + Math.floor(Date.now() / 1800000),
          ),
        },
      );
      return res.json({ url: session.url });
    }
    return res.status(400).end();
  } catch (e) {
    console.error("billing", e.type || "failed");
    return res.status(502).end();
  }
};
module.exports.issue = issue;
