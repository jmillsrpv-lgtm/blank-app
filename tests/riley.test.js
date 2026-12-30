const { test } = require("node:test");
const assert = require("node:assert/strict");
const { validate } = require("../lib/riley");
test("only safe structured settings can be applied", () => {
  for (const r of [
    { interval: 0 },
    { limit: 100 },
    { threshold: -2 },
    { zone: "bad" },
    { start: "2027-01-01" },
    { enabled: "false" },
    { sendNow: true },
  ])
    assert.throws(() => validate(r));
  assert.equal(validate({ interval: 7 }).enabled, false);
});
