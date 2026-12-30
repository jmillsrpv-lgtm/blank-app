const rulesForm = $("rules"),
  controls = rulesForm.elements;
const baseRules = {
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
for (const z of Intl.supportedValuesOf("timeZone"))
  controls.zone.add(new Option(z, z));
const fill = (r) => {
  for (const [k, v] of Object.entries({ ...baseRules, ...r }))
    controls[k][k === "enabled" ? "checked" : "value"] = v;
};
const draft = () => {
  const r = Object.fromEntries(new FormData(rulesForm));
  for (const k of ["threshold", "interval", "limit"]) r[k] = Number(r[k]);
  r.enabled = controls.enabled.checked;
  return r;
};
const greeting = (r) =>
  "Thanks for calling " +
  state.business.name +
  ". I'm the automated assistant and this call is recorded. " +
  (r.start ? r.message + " " : "") +
  "Who am I speaking with?";
$("assistant").hidden = false;
$("assistant").onclick = () => {
  if (!state) return;
  fill(state.business.rules);
  $("reply").textContent = live
    ? ""
    : "Sample mode · Try “every seven days for invoices over $400”.";
  $("undo").hidden = !state.business.previous;
  rulesForm.querySelector("output").value = "";
  $("settings").showModal();
};
$("settings").querySelector(".close").onclick = () => $("settings").close();
$("undo").onclick = () => fill(state.business.previous);
$("hear").onclick = () => {
  if (!window.speechSynthesis) {
    $("reply").textContent = greeting(draft());
    return;
  }
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(greeting(draft())));
};
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
$("listen").hidden = !Recognition;
$("listen").onclick = () => {
  const speech = new Recognition();
  speech.lang = "en-US";
  speech.onresult = (e) => {
    $("request").value = e.results[0][0].transcript;
    $("draft").click();
  };
  speech.onerror = () =>
    ($("reply").textContent = "Couldn’t hear you. Please type instead.");
  speech.start();
};
$("draft").onclick = async () => {
  const text = $("request").value.trim();
  if (!text) return;
  $("draft").disabled = true;
  try {
    if (!live) {
      const match = text
        .toLowerCase()
        .match(/every (1|3|7|one|three|seven) days?/);
      if (!match) {
        $("reply").textContent =
          "Sample mode supports reminder intervals. Edit any other fields directly.";
        return;
      }
      controls.interval.value =
        { one: 1, three: 3, seven: 7 }[match[1]] || match[1];
      const money = text.match(/\$(\d+)/);
      if (money) controls.threshold.value = money[1];
    } else {
      const result = await api("riley", { action: "preview", text });
      if (result.question) {
        $("reply").textContent = result.question;
        return;
      }
      fill(result.rules);
    }
    $("reply").textContent =
      "Draft ready. Check the settings below. Nothing saved yet.";
  } catch {
    $("reply").textContent =
      "Voice assistant unavailable. You can still edit the settings below.";
  } finally {
    $("draft").disabled = false;
  }
};
rulesForm.onsubmit = async (e) => {
  e.preventDefault();
  const rules = draft(),
    prior = state.business.rules,
    out = rulesForm.querySelector("output");
  if (
    (rules.start || rules.end) &&
    (!rules.start ||
      !rules.end ||
      rules.start > rules.end ||
      !rules.message.trim())
  ) {
    out.value = "Enter both dates and an away greeting.";
    return;
  }
  const changes = Object.keys(rules)
    .filter((k) => rules[k] !== { ...baseRules, ...prior }[k])
    .map((k) => k + ": " + (rules[k] === "" ? "clear" : rules[k]));
  if (!changes.length) {
    out.value = "No changes.";
    return;
  }
  if (
    !confirm(
      (live
        ? "Save these settings for the next sync?"
        : "Apply in sample mode?") +
        "\n" +
        changes.join("\n") +
        "\n\n" +
        greeting(rules),
    )
  )
    return;
  try {
    if (live) await api("riley", { action: "apply", prior, rules });
    state.business.previous = prior;
    state.business.rules = rules;
    $("settings").close();
    $("status").textContent = live
      ? "Settings saved. Receptionist changes pending sync."
      : "Sample rules updated for this session.";
  } catch (e) {
    out.value =
      e.message + " Texting needs a connected Stripe account and enabled SMS.";
  }
};
