const { issue } = require("../api/billing");
const test = require("node:test");
const assert = require("node:assert/strict");
test("customer match and reservation precede invoice, link before send", async () => {
  const events = [];
  const stripe = {
    customers: {
      retrieve: async () => ({ id: "cus_123", email: "owner@example.com" }),
    },
    invoices: {
      create: async () => ({ id: "in_123" }),
      retrieve: async () => ({ status: "draft", total: 1500 }),
      finalizeInvoice: async () => events.push("finalize"),
      sendInvoice: async () => events.push("send"),
    },
    invoiceItems: { create: async () => events.push("item") },
  };
  const billing = async (op) => {
    events.push(op);
    return { amount: 1500, version: "a" };
  };
  assert.equal(
    await issue(stripe, "acct", { email: "wrong@example.com" }, billing),
    false,
  );
  assert.deepEqual(events, []);
  assert.equal(
    await issue(
      stripe,
      "acct",
      { email: "owner@example.com", id: "a" },
      billing,
    ),
    true,
  );
  assert.deepEqual(events, ["reserve", "item", "link", "finalize", "send"]);
});
