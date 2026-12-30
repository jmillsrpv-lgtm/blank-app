const $ = (id) => document.getElementById(id);
const fragment = new URLSearchParams(location.hash.slice(1));
let key = fragment.get("k");
if (fragment.has("k")) {
  history.replaceState(null, "", "/app?owner");
  try { sessionStorage.setItem("nm-operator-key",key); } catch {}
} else if(location.search==="?owner"){
  key="";
  try {key=sessionStorage.getItem("nm-operator-key")||""}catch{}
}
window.addEventListener("hashchange",()=>location.reload());
const live = key !== null;
if(live){
  const exit=document.createElement('button');exit.textContent='Sign out';
  exit.onclick=()=>{try{sessionStorage.removeItem('nm-operator-key')}catch{} location.replace('/')};
  document.querySelector('header nav').append(exit);
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
}
const usd = (n) =>
  (n / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: n % 100 ? 2 : 0,
  });
const local = (t) =>
  new Date(t).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
let state,
  filter = "All calls",
  current;
function example() {
  return {
    business: { name: "Main Street Auto", rules: {} },
    calls: [
      [
        "Emma J.",
        "Overheating on the highway",
        "Waiting",
        0,
        "I pulled over. Is it safe to bring the car in?",
      ],
      [
        "Jess L.",
        "Inspection request",
        "Waiting",
        0,
        "Can you fit me in tomorrow?",
      ],
      [
        "Mark T.",
        "Oil change",
        "Scheduled",
        8500,
        "I need an oil change this week.",
      ],
      [
        "Rob K.",
        "Brake replacement",
        "Paid",
        72000,
        "My brakes are grinding. Can you replace the pads?",
      ],
      ["Kim B.", "New starter", "Paid", 48000, "Can I tow my car in?"],
      ["Alex T.", "Radiator repair", "Paid", 65000, "I have a coolant leak."],
    ].map(([caller_name, need, outcome, cents, transcript], i) => ({
      id: i,
      caller_name,
      need,
      outcome,
      cents,
      transcript,
      urgent: i === 0,
      started_at: new Date(Date.now() - 3600000 * (1 + i * 4)),
      changed: new Date(),
      appointment: i === 2 ? new Date(Date.now() + 86400000) : null,
    })),
  };
}
async function api(path, data) {
  const r = await fetch("/api/" + path, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!r.ok)
    throw Error(
      {
        401: "Open your current private owner link.",
        409: "Record changed or duplicate invoice or booking. Refresh and check.",
        503: "Service not configured yet.",
      }[r.status] || "Could not confirm. Refresh and try again.",
    );
  return r.json();
}
function render() {
  $("desk").hidden = false;
  $("business").textContent = state.business.name;
  const calls = state.calls;
  const sum = (s) =>
    calls
      .filter(
        (c) =>
          c.outcome === s &&
          (s !== "Paid" || new Date(c.changed) >= Date.now() - 30 * 86400000),
      )
      .reduce((a, c) => a + c.cents, 0);
  $("revenue").textContent = usd(sum("Paid"));
  const open = calls.filter((c) => c.outcome === "Waiting");
  $("pipeline").textContent =
    open.length +
    " waiting · " +
    open.filter((c) => c.urgent).length +
    " urgent · " +
    usd(sum("Invoiced")) +
    " outstanding";
  const list = calls.filter(
    (c) =>
      (filter === "All calls" || c.outcome === filter) &&
      [c.caller_name, c.from_number, c.need]
        .join(" ")
        .toLowerCase()
        .includes($("search").value.toLowerCase()),
  );
  const rank = (c) => (c.outcome === "Waiting" ? (c.urgent ? 0 : 1) : 2);
  list.sort((a, b) =>
    filter === "Scheduled"
      ? new Date(a.appointment) - new Date(b.appointment)
      : rank(a) - rank(b),
  );
  $("calls").replaceChildren(
    ...list.map((c) => {
      const row = document.createElement("button");
      row.className = "row";
      for (const s of [
        local(c.appointment || c.started_at),
        c.caller_name || "Unknown",
        c.need || "Message",
        c.cents ? usd(c.cents) : "—",
        rank(c) === 0 ? "Urgent ↗" : c.outcome + " ↗",
      ]) {
        const cell = document.createElement("span");
        cell.textContent = s;
        row.append(cell);
      }
      row.onclick = () => openCall(c);
      return row;
    }),
  );
  if (!list.length) $("calls").textContent = "No matching calls.";
  for (const btn of $("filters").children)
    btn.setAttribute("aria-pressed", btn.textContent === filter);
}
async function load() {
  $("status").textContent = live
    ? "Checking for calls…"
    : "Sample business · Changes reset when you refresh.";
  try {
    state = live ? await api("dashboard?days=30") : example();
    if (live) $("status").textContent = "";
    render();
  } catch (e) {
    $("desk").hidden = true;
    state = null;
    $("status").textContent = e.message;
  }
}
const form = $("edit"),
  fields = form.elements;
function options() {
  const s = fields.outcome.value;
  for (const [field, visible] of Object.entries({
    appointment: s === "Scheduled",
    amount: ["Scheduled", "Completed", "Invoiced", "Paid"].includes(s),
    invoice: ["Invoiced", "Paid", "Disputed"].includes(s),
    consent:
      s === "Invoiced" && state.business.connected && !!fields.invoice.value,
  })) {
    fields[field].closest("label").hidden = !visible;
    fields[field].disabled = !visible;
  }
  fields.amount.required = ["Paid", "Invoiced"].includes(s);
  fields.appointment.required = s === "Scheduled";
  $("hint").textContent =
    s === "Paid"
      ? "Record actual payment only once per job. Mark duplicate calls Handled."
      : s === "Invoiced"
        ? "Only linked invoices with consent and enabled reminders are eligible for texts."
        : "";
}
function openCall(c) {
  current = c;
  $("issue").hidden = !(
    canIssue &&
    c.outcome === "Completed" &&
    c.cents > 0 &&
    !c.invoice
  );
  $("issue").reset();
  $("issue").querySelector("button").disabled = false;
  $("issue").querySelector("output").value = "";
  $("caller").textContent = c.caller_name || "Unknown caller";
  $("priority").textContent =
    (c.urgent ? "Urgent · " : "") + local(c.started_at);
  $("need").textContent = c.need;
  $("summary").textContent = c.summary || "";
  $("transcript").textContent = c.transcript || "No transcript available";
  const number = (c.from_number || "").replace(/[^+0-9]/g, "");
  $("dial").textContent = number
    ? "Call " + number + " ↗"
    : live
      ? "No callback number"
      : "Sample · calling disabled";
  $("dial").removeAttribute("href");
  if (live && /^\+?\d{7,15}$/.test(number)) $("dial").href = "tel:" + number;
  fields.outcome.value = c.outcome;
  fields.amount.value = c.cents ? c.cents / 100 : "";
  fields.invoice.value = c.invoice || "";
  fields.consent.checked = !!c.consent;
  const d = new Date(c.appointment);
  fields.appointment.value = c.appointment
    ? new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : "";
  form.querySelector("output").value = "";
  options();
  $("detail").showModal();
}
fields.outcome.onchange = options;
fields.invoice.oninput = () => {
  fields.consent.checked = false;
  options();
};
form.onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(form));
  const change = {
    call: current.id,
    changed: current.changed,
    outcome: f.outcome,
    cents: Math.round(Number(f.amount || 0) * 100),
    invoice: f.invoice || null,
    consent: !!f.consent,
    appointment: f.appointment ? new Date(f.appointment).toISOString() : null,
  };
  const btn = form.querySelector("button");
  btn.disabled = true;
  try {
    if (live) {
      await api("dashboard", change);
      await load();
    } else {
      Object.assign(current, change, { changed: new Date() });
      render();
    }
    $("detail").close();
  } catch (e) {
    form.querySelector("output").value = e.message;
  } finally {
    btn.disabled = false;
  }
};
$("filters").onclick = (e) => {
  if (e.target.tagName === "BUTTON") {
    filter = e.target.textContent;
    render();
  }
};
$("search").oninput = render;
$("reload").onclick = load;
document.querySelector(".close").onclick = () => $("detail").close();
$("assistant").hidden = true;
load();

let canIssue = false;
async function getBilling() {
  if (!live) return;
  try {
    const data = await api("billing");
    canIssue = data.canIssue;
    $("usage").textContent =
      "Recorded call costs this month · " +
      usd(Math.round(data.fee * 100)) +
      " of $20 included. " +
      (data.fee >= 16 ? "Near or over the included allowance. " : "") +
      "No automatic overage charge during the pilot.";
    $("subscribe").hidden = !data.canSubscribe;
  } catch {
    $("usage").textContent = "Usage report unavailable.";
  }
}
$("subscribe").onclick = async () => {
  const tab = window.open("about:blank", "_blank");
  if (!tab) {
    $("usage").textContent = "Allow pop-ups to open Stripe.";
    return;
  }
  tab.opener = null;
  try {
    const result = await api("billing", { action: "subscription" });
    tab.location.href = result.url;
  } catch {
    tab.close();
    $("usage").textContent =
      "Could not open Stripe. Check the billing connection.";
  }
};
$("issue").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.currentTarget,
    data = Object.fromEntries(new FormData(f));
  if (
    !confirm(
      "Email " + data.email + " an invoice for " + usd(current.cents) + "?",
    )
  )
    return;
  f.querySelector("button").disabled = true;
  try {
    await api("billing", {
      action: "issue",
      id: current.id,
      version: current.changed,
      ...data,
    });
    $("detail").close();
    await load();
    $("status").textContent = "Stripe accepted the invoice send request.";
  } catch {
    f.querySelector("output").value =
      "Send not confirmed. Check the customer and Stripe invoice history before retrying.";
  }
};
getBilling();
