// What the receptionist says and collects, and the Retell calls that create it.
const RETELL = "https://api.retellai.com";

function prompt(b) {
  return `You are the receptionist answering the phone for ${b.name}${b.business_type ? `, a ${b.business_type} business` : ""}.
You answer when the owner cannot. Be warm, plain spoken and brief. Ask one question at a time and let the caller finish.

Collect, in this order:
1. Their name.
2. The best number to call back. Read it back to confirm it.
3. What they need.
4. How soon they need it.
${b.questions ? `Also ask: ${b.questions}\n` : ""}
${b.hours ? `Business hours: ${b.hours}.` : ""}

Rules:
- If asked, say honestly that you are an automated assistant.
- Never quote a price, promise an arrival time or book an appointment. Say the owner will call them back.
- If there is danger to life, fire, gas smell or a medical emergency, tell them to hang up and call 911 first.
- When you have what you need, repeat it back in one sentence, then end the call politely.`;
}

const greeting = (b) =>
  `Thanks for calling ${b.name}. I'm the automated assistant and this call is recorded. Who am I speaking with?`;

const ANALYSIS = [
  {
    type: "string",
    name: "caller_name",
    description: "Name the caller gave. Empty if none.",
  },
  {
    type: "string",
    name: "callback_number",
    description:
      "Number they asked to be called back on. Empty if they gave none.",
  },
  {
    type: "string",
    name: "need",
    description: "What the caller needs, in under fifteen words.",
  },
  {
    type: "boolean",
    name: "urgent",
    description:
      "True only if it cannot wait until tomorrow (active leak, no heat or AC, severe pain, safety).",
  },
];

async function retell(path, payload, method) {
  const m =
    method ||
    (path.startsWith("/update-")
      ? "PATCH"
      : path.startsWith("/delete-")
        ? "DELETE"
        : "POST");
  const r = await fetch(RETELL + path, {
    method: m,
    headers: {
      Authorization: `Bearer ${process.env.RETELL_API_KEY}`,
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok)
    throw new Error(
      `Retell ${path} ${r.status}: ${j.message || j.error_message || "request failed"}`,
    );
  return j;
}

async function deleteRetellLlm(llmId) {
  if (!llmId) return;
  await retell("/delete-retell-llm/" + encodeURIComponent(llmId), undefined, "DELETE");
}

async function deleteAgent(agentId) {
  if (!agentId) return;
  await retell("/delete-agent/" + encodeURIComponent(agentId), undefined, "DELETE");
}

async function deletePhoneNumber(phoneNumber) {
  if (!phoneNumber) return;
  await retell("/delete-phone-number/" + encodeURIComponent(phoneNumber), undefined, "DELETE");
}

async function createAgent(b, webhookUrl) {
  const llm = await retell("/create-retell-llm", {
    general_prompt: prompt(b),
    begin_message: greeting(b),
    general_tools: [
      {
        type: "end_call",
        name: "end_call",
        description:
          "End the call once details are confirmed or the caller says goodbye.",
      },
    ],
  });
  try {
    const agent = await retell("/create-agent", {
      agent_name: `ZeroLost OS - ${b.name}`,
      response_engine: { type: "retell-llm", llm_id: llm.llm_id },
      voice_id: process.env.NM_VOICE_ID || "retell-Cimo",
      language: "en-US",
      webhook_url: webhookUrl,
      webhook_events: ["call_analyzed"],
      post_call_analysis_data: ANALYSIS,
      max_call_duration_ms: 600000,
    });
    return { llm_id: llm.llm_id, agent_id: agent.agent_id };
  } catch (err) {
    await deleteRetellLlm(llm.llm_id).catch(() => {});
    throw err;
  }
}

async function buyNumber(agentId, areaCode, nickname) {
  const n = await retell("/create-phone-number", {
    area_code: areaCode,
    nickname,
    inbound_agents: [{ agent_id: agentId, weight: 1 }],
  });
  return n.phone_number;
}

module.exports = {
  retell,
  prompt,
  greeting,
  ANALYSIS,
  createAgent,
  buyNumber,
  deleteRetellLlm,
  deleteAgent,
  deletePhoneNumber,
};
