import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import provision from "../api/provision.js";
import webhook from "../api/retell-webhook.js";
import dashboard from "../api/dashboard.js";
import riley from "../api/riley.js";
import billing from "../api/billing.js";

// Use actual SQL functions as the API role. No actual provider calls.
export async function checkFlow(db) {
  await db.exec("set role anon");
  await assert.rejects(db.query("select * from nm_calls"), /permission denied/);
  const savedFetch = global.fetch,
    env = process.env;
  process.env = {
    NM_ADMIN_PASSWORD: "operator",
    NM_SERVER_SECRET: "server",
    SUPABASE_URL: "https://db.invalid",
    SUPABASE_PUBLISHABLE_KEY: "local",
    NM_PUBLIC_URL: "https://example.invalid",
    RETELL_API_KEY: "fake",
  };
  global.fetch = async (url, options) => {
    if (url === "https://api.retellai.com/create-retell-llm")
      return Response.json({ llm_id: "llm1" });
    if (url === "https://api.retellai.com/create-agent")
      return Response.json({ agent_id: "agent1" });
    assert.ok(url.startsWith("https://db.invalid/rest/v1/rpc/"));
    const f = url.split("/").pop(),
      args = JSON.parse(options.body);
    assert.match(f, /^[a-z_]+$/);
    const names = Object.keys(args).map((k, i) => {
      assert.match(k, /^[a-z_]+$/);
      return k + " => $" + (i + 1);
    });
    const values = Object.values(args).map((v) =>
      typeof v === "object" ? JSON.stringify(v) : v,
    );
    const result = await db.query(
      "select public." + f + "(" + names.join(",") + ") as result",
      values,
    );
    return Response.json(result.rows[0].result);
  };
  async function invoke(fn, key, body, expected = 200) {
    const raw = JSON.stringify(body),
      t = Date.now();
    const headers = { authorization: "Bearer " + key };
    if (fn === webhook)
      headers["x-retell-signature"] =
        "v=" +
        t +
        ",d=" +
        createHmac("sha256", "fake")
          .update(raw + t)
          .digest("hex");
    const req = Object.assign(
      (async function* () {
        if (raw) yield Buffer.from(raw);
      })(),
      { method: body ? "POST" : "GET", body, headers },
    );
    const res = {
      code: 200,
      setHeader() {},
      status(n) {
        this.code = n;
        return this;
      },
      json(o) {
        this.data = o;
      },
      end() {},
    };
    await fn(req, res);
    assert.equal(res.code, expected);
    return res.data;
  }
  try {
    const owner = await invoke(provision, "operator-test-password-2026", {
      name: "Staging",
      owner_email: "test@example.com",
    });
    const key = owner.owner_link.split("#k=")[1];
    const event = {
      event: "call_analyzed",
      call: {
        agent_id: "agent1",
        call_id: "demo",
        call_cost: { combined_cost: 75 },
        call_analysis: {
          custom_analysis_data: { caller_name: "Morgan", urgent: true },
        },
      },
    };
    await invoke(webhook, "", event, 204);
    await invoke(webhook, "", event, 204);
    const view = await invoke(dashboard, key);
    assert.equal(view.calls.length, 1);
    assert.equal(view.calls[0].caller_name, "Morgan");
    assert.equal(view.calls[0].urgent, true);
    assert.equal((await invoke(billing, key)).fee, 0.75);
    await invoke(riley, key, {
      action: "apply",
      prior: {},
      rules: { interval: 7, threshold: 400 },
    });
    const c = view.calls[0];
    await invoke(dashboard, key, {
      call: c.id,
      outcome: "Paid",
      cents: 32000,
      changed: c.changed,
    });
    const updated = await invoke(dashboard, key);
    assert.equal(updated.business.rules.interval, 7);
    assert.equal(updated.calls[0].cents, 32000);
    console.log("API → anonymous Postgres role → owner flow passed");
  } finally {
    global.fetch = savedFetch;
    process.env = env;
    await db.exec("reset role");
  }
}
