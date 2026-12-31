// Operator only: turns a paying business into a working receptionist.
const crypto = require("crypto");
const { sha256, clean, safeEqual, rpc, body, bearer } = require("../lib/core");
const { createAgent, buyNumber } = require("../lib/agent");

module.exports = async (req, res) => {
  if (require("../lib/preview")()) return res.status(403).json({ error: "preview_only" });
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false });
  }
  const admin = process.env.NM_ADMIN_PASSWORD;
  if (!admin || admin.length<20 || !safeEqual(bearer(req), admin))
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

  if(process.env.NM_ADVANCED_SETUP!=="true")return res.status(503).json({ok:false,error:"Advanced provisioning disabled."});
  const b = body(req) || {};
  if(b.buy_number && process.env.NM_ALLOW_NUMBER_PURCHASE!=="true")return res.status(403).json({ok:false,error:"Number purchases are disabled."});
  const biz = {
    name: clean(b.name, 120),
    business_type: clean(b.business_type, 80),
    owner_email: clean(b.owner_email, 200).toLowerCase(),
    owner_phone: clean(b.owner_phone, 40),
    hours: clean(b.hours, 200),
    questions: clean(b.questions, 600),
    ticket: Math.max(0, Math.min(1000000, parseInt(b.ticket, 10) || 150)),
  };
  if (!biz.name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(biz.owner_email))
    return res
      .status(422)
      .json({
        ok: false,
        error: "Business name and owner email are required.",
      });
  const area = parseInt(b.area_code, 10);
  if (b.buy_number && !(area >= 200 && area <= 999))
    return res
      .status(422)
      .json({ ok: false, error: "Enter a 3 digit area code." });

  try {
    const base = new URL(process.env.NM_PUBLIC_URL).origin;
    const { llm_id, agent_id } = await createAgent(
      biz,
      `${base}/api/retell-webhook`,
    );
    const phone = b.buy_number
      ? await buyNumber(agent_id, area, biz.name.slice(0, 60))
      : clean(b.phone_number, 20);
    const key = crypto.randomBytes(24).toString("base64url");
    await rpc("nm_add_business", {
      p_secret: process.env.NM_SERVER_SECRET,
      p: {
        ...biz,
        retell_llm_id: llm_id,
        retell_agent_id: agent_id,
        phone_number: phone,
        access_key_sha256: sha256(key),
      },
    });
    return res
      .status(200)
      .json({
        ok: true,
        phone_number: phone,
        agent_id,
        owner_link: `${base}/app#k=${key}`,
      });
  } catch (e) {
    console.error("provision_failed");
    return res.status(502).json({ ok: false, error: "Verify Retell and database setup before another attempt." });
  }
};
