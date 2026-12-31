// Operator only: turns a paying business into a working receptionist.
const crypto = require("crypto");
const core = require("../lib/core");
const agentMod = require("../lib/agent");

module.exports = async (req, res) => {
  if (require("../lib/preview")())
    return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false });
  }
  const admin = process.env.NM_ADMIN_PASSWORD;
  if (!admin || admin.length < 20 || !core.safeEqual(core.bearer(req), admin))
    return res.status(401).json({ ok: false, error: "Wrong password." });
  const missing = [
    "RETELL_API_KEY",
    "NM_SERVER_SECRET",
    "NM_PUBLIC_URL",
  ].filter((k) => !process.env[k]);
  if (
    !process.env.NM_DATABASE_URL &&
    !(process.env.SUPABASE_URL && process.env.SUPABASE_PUBLISHABLE_KEY)
  ) {
    missing.push("NM_DATABASE_URL");
  }
  if (missing.length)
    return res
      .status(503)
      .json({ ok: false, error: `Not connected yet: ${missing.join(", ")}` });

  if (process.env.NM_ADVANCED_SETUP !== "true")
    return res
      .status(503)
      .json({ ok: false, error: "Advanced provisioning disabled." });
  let base;
  try {
    const u = new URL(process.env.NM_PUBLIC_URL);
    if (u.protocol !== "https:") throw Error("https_required");
    base = u.origin;
  } catch {
    return res
      .status(503)
      .json({ ok: false, error: "Invalid NM_PUBLIC_URL configuration." });
  }
  const b = core.body(req) || {};
  if (b.buy_number && process.env.NM_ALLOW_NUMBER_PURCHASE !== "true")
    return res
      .status(403)
      .json({ ok: false, error: "Number purchases are disabled." });
  const biz = {
    name: core.clean(b.name, 120),
    business_type: core.clean(b.business_type, 80),
    owner_email: core.clean(b.owner_email, 200).toLowerCase(),
    owner_phone: core.clean(b.owner_phone, 40),
    hours: core.clean(b.hours, 200),
    questions: core.clean(b.questions, 600),
    ticket: Math.max(0, Math.min(1000000, parseInt(b.ticket, 10) || 150)),
  };
  if (!biz.name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(biz.owner_email))
    return res.status(422).json({
      ok: false,
      error: "Business name and owner email are required.",
    });
  const area = parseInt(b.area_code, 10);
  if (b.buy_number && !(area >= 200 && area <= 999))
    return res
      .status(422)
      .json({ ok: false, error: "Enter a 3 digit area code." });
  const suppliedPhone = core.clean(b.phone_number, 20);
  if (!b.buy_number && suppliedPhone && !/^\+[1-9]\d{7,14}$/.test(suppliedPhone))
    return res
      .status(422)
      .json({ ok: false, error: "Phone number must be E.164 format (+1...)." });

  let createdLlmId = null;
  let createdAgentId = null;
  let purchasedPhone = null;
  try {
    const created = await agentMod.createAgent(
      biz,
      `${base}/api/retell-webhook`,
    );
    createdLlmId = created.llm_id;
    createdAgentId = created.agent_id;
    let phone = suppliedPhone;
    if (b.buy_number) {
      purchasedPhone = await agentMod.buyNumber(
        createdAgentId,
        area,
        biz.name.slice(0, 60),
      );
      phone = purchasedPhone;
    }
    const key = crypto.randomBytes(24).toString("base64url");
    await core.rpc("nm_add_business", {
      p_secret: process.env.NM_SERVER_SECRET,
      p: {
        ...biz,
        retell_llm_id: createdLlmId,
        retell_agent_id: createdAgentId,
        phone_number: phone,
        access_key_sha256: core.sha256(key),
      },
    });
    return res.status(200).json({
      ok: true,
      phone_number: phone,
      agent_id: createdAgentId,
      owner_link: `${base}/app#k=${key}`,
    });
  } catch (e) {
    // Best-effort rollback of ONLY resources newly created by this failed request.
    // Pre-existing phone numbers or unrelated RPV resources are never touched.
    if (purchasedPhone) {
      await agentMod.deletePhoneNumber(purchasedPhone).catch(() => {});
    }
    if (createdAgentId) {
      await agentMod.deleteAgent(createdAgentId).catch(() => {});
    }
    if (createdLlmId) {
      await agentMod.deleteRetellLlm(createdLlmId).catch(() => {});
    }
    console.error("provision_failed");
    const isConflict =
      e?.code === "23505" || /db_409|duplicate|unique/i.test(e?.message || "");
    return res.status(isConflict ? 409 : 502).json({
      ok: false,
      error: isConflict
        ? "Agent or phone number is already bound to another business."
        : "Verify Retell and database setup before another attempt.",
    });
  }
};
