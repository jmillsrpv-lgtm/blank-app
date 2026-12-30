const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
test("all API routes reject preview traffic before reading credentials", async t => {
  const old = process.env.VERCEL_ENV;
  t.after(() => {
    if (old === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = old;
  });
  process.env.VERCEL_ENV = "preview";
  for (const file of fs.readdirSync("api").filter(f=>f.endsWith(".js"))) {
    const response = {
      status(code) { assert.equal(code,403,file); return this; },
      json(data) { return data.error; }
    };
    assert.equal(await require("../api/"+file)({}, response), "preview_only",file);
  }
});
