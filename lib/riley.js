const defaults = {
  interval: 3,
  limit: 3,
  threshold: 500,
  enabled: false,
  start: "",
  end: "",
  message: "",
  facts: "",
  zone: "America/Chicago",
};
function validate(input) {
  const r = { ...defaults, ...input };
  if (
    Object.keys(r).some((k) => !Object.hasOwn(defaults, k)) ||
    ![1, 3, 7].includes(r.interval) ||
    !Number.isInteger(r.limit) ||
    r.limit < 1 ||
    r.limit > 10 ||
    !Number.isInteger(r.threshold) ||
    r.threshold < 0 ||
    r.threshold > 1000000 ||
    typeof r.enabled !== "boolean"
  )
    throw Error("Invalid reminder settings");
  for (const k of ["message", "facts", "zone", "start", "end"])
    if (typeof r[k] !== "string" || r[k].length > 600)
      throw Error("Invalid text");
  new Intl.DateTimeFormat("en-US", { timeZone: r.zone });
  if (r.start || r.end) {
    for (const date of [r.start, r.end])
      if (
        !/^\d{4}-\d\d-\d\d$/.test(date) ||
        new Date(date).toISOString().slice(0, 10) !== date
      )
        throw Error("Check dates");
    if (r.end < r.start || !r.message.trim()) throw Error("Check away message");
  }
  return r;
}
async function propose(text, existing) {
  const {
    BedrockRuntimeClient,
    ConverseCommand,
  } = require("@aws-sdk/client-bedrock-runtime");
  const r = validate(existing);
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: r.zone });
  const client = new BedrockRuntimeClient({
    region: process.env.BEDROCK_REGION || "us-east-1",
  });
  const response = await client.send(
    new ConverseCommand({
      modelId: process.env.BEDROCK_MODEL_ID,
      system: [
        {
          text:
            "You are Riley. Return only a JSON object with changed keys for this business. Today " +
            today +
            ". Current settings " +
            JSON.stringify(r) +
            '. interval is 1,3,7 days between reminders. limit is max texts per invoice (1-10). threshold in whole dollars, smaller invoices appear in email only. enabled boolean must only change on explicit request for SMS. start and end are inclusive YYYY-MM-DD for message-only coverage. Include message for closure in plain language. To clear coverage use empty dates. facts are approved public FAQ answers. Never modify zone. For unclear requests or unsupported operations return {"question":"one short question"}. Never claim an action was taken.',
        },
      ],
      messages: [{ role: "user", content: [{ text }] }],
      inferenceConfig: { maxTokens: 600, temperature: 0 },
    }),
  );
  const patch = JSON.parse(response.output.message.content[0].text);
  if (typeof patch.question === "string")
    return { question: patch.question.slice(0, 240) };
  if (
    !patch ||
    Array.isArray(patch) ||
    typeof patch !== "object" ||
    "zone" in patch
  )
    throw Error();
  return { rules: validate({ ...r, ...patch }) };
}
module.exports = { defaults, validate, propose };
