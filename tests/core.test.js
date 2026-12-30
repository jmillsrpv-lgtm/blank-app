const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { verifyRetell, callFromRetell, safeEqual } = require('../lib/core');
const hook = require('../api/retell-webhook');
const dashboard = require('../api/dashboard');
const provision = require('../api/provision');

const sign = (raw, key, t) => `v=${t},d=${crypto.createHmac('sha256', key).update(raw + t).digest('hex')}`;
const res = () => ({ code: 0, out: null, setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.out = o; return this; }, end() { return this; } });
const req = (method, headers, raw, extra) => Object.assign((async function* () { if (raw) yield Buffer.from(raw); })(), { method, headers }, extra);

test('retell signature: good, tampered, wrong key, stale', () => {
  const now = Date.now(), raw = '{"a":1}';
  assert.ok(verifyRetell(raw, sign(raw, 'k', now), 'k', now));
  assert.ok(!verifyRetell(raw + ' ', sign(raw, 'k', now), 'k', now));
  assert.ok(!verifyRetell(raw, sign(raw, 'x', now), 'k', now));
  assert.ok(!verifyRetell(raw, sign(raw, 'k', now - 600000), 'k', now));
});

test('call mapping prefers the callback number the caller gave', () => {
  const c = callFromRetell({ call_id: 'c1', from_number: '+1', start_timestamp: 1000, end_timestamp: 61000,
    call_analysis: { call_summary: 's', custom_analysis_data: { callback_number: '+2', urgent: true, need: 'leak' } } });
  assert.equal(c.from_number, '+2'); assert.equal(c.urgent, true); assert.equal(c.duration_seconds, 60);
});

test('webhook rejects unsigned and saves signed calls once analyzed', async () => {
  process.env.RETELL_API_KEY = 'k'; process.env.NM_SERVER_SECRET = 's';
  process.env.SUPABASE_URL = 'http://db'; process.env.SUPABASE_PUBLISHABLE_KEY = 'p';
  const sent = [];
  global.fetch = async (u, o) => { sent.push([u, JSON.parse(o.body)]); return { ok: true, text: async () => '{"new":true,"business":"B","owner_email":"o@x.co"}' }; };
  const raw = JSON.stringify({ event: 'call_analyzed', call: { call_id: 'c1', agent_id: 'a1' } });
  let r = res(); await hook(req('POST', {}, raw), r); assert.equal(r.code, 401); assert.equal(sent.length, 0);
  r = res(); await hook(req('POST', { 'x-retell-signature': sign(raw, 'k', Date.now()) }, raw), r);
  assert.equal(r.code, 204); assert.equal(sent[0][0], 'http://db/rest/v1/rpc/nm_save_call'); assert.equal(sent[0][1].p_agent_id, 'a1');
});

test('dashboard and provisioning refuse strangers', async () => {
  let r = res(); await dashboard(req('GET', {}, null), r); assert.equal(r.code, 401);
  process.env.NM_ADMIN_PASSWORD = 'right';
  r = res(); await provision(req('POST', { authorization: 'Bearer wrong' }, null, { body: {} }), r); assert.equal(r.code, 401);
  assert.ok(safeEqual('a', 'a') && !safeEqual('a', 'b'));
});
