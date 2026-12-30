const test = require("node:test");
const assert = require("node:assert/strict");
const { script, decision } = require("../lib/worker");
const { defaults } = require("../lib/riley");
const c = {
  invoice: "in_12345",
  from_number: "+15555550123",
  consent_at: "2026-01-01",
  cents: 50000,
  sent: 0,
};
const invoice = {
  id: c.invoice,
  customer_phone: c.from_number,
  currency: "usd",
  status: "open",
  due_date: 100,
  amount_remaining: 50000,
  hosted_invoice_url: "https://invoice.stripe.com/abc",
};
const decide = (call = {}, inv = {}, rules = {}, hour = 12) =>
  decision(
    { ...c, ...call },
    { ...invoice, ...inv },
    { ...defaults, enabled: true, ...rules },
    hour,
    Date.now(),
  );
test("reminders require matched outstanding invoice, time and consent", () => {
  assert.equal(decide(), "send");
  for (const args of [
    [{ blocked: true }],
    [{ consent_at: null }],
    [{ escalated: true }],
    [{ last_sent: new Date() }],
    [{}, {}, { threshold: 501 }],
    [{}, {}, { enabled: false }],
    [{}, {}, {}, 19],
  ])
    assert.equal(decide(...args), "wait");
  for (const inv of [
    { currency: "cad" },
    { customer_phone: "+15555550111" },
    { status: "void" },
    { hosted_invoice_url: "https://fake.invalid" },
  ])
    assert.equal(decide({}, inv), "review");
  assert.equal(decide({ sent: 3 }), "escalate");
  assert.equal(
    decide({ blocked: true }, { status: "paid", amount_paid: 50000 }),
    "paid",
  );
});
test("message only mode includes end day and reverts", () => {
  const r = {
    ...defaults,
    start: "2027-01-02",
    end: "2027-01-04",
    message: "Back Tuesday",
  };
  const greeting = (d) => script({ name: "Test" }, r, d).begin_message;
  assert.match(greeting(r.end), /Back Tuesday/);
  assert.doesNotMatch(greeting("2027-01-05"), /Back Tuesday/);
});
