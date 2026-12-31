const el = (id) => document.getElementById(id);
const money = (n) => "$" + n.toLocaleString("en-US");
const selector = el("industry");
for (const b of ZM_BUSINESSES) selector.add(new Option(b.label, b.id));
selector.value = "auto";
function show() {
  const b = ZM_BUSINESSES.find((x) => x.id === selector.value);
  const jobs =
    b.id === "auto"
      ? [
          ["Brake replacement", 720, b.quote],
          [
            "New starter",
            480,
            "“The car won’t start. Could I get it towed in?”",
          ],
          [
            "Radiator repair",
            650,
            "“My engine keeps overheating. Can you fit me in?”",
          ],
        ]
      : [[b.service, b.ticket, b.quote]];
  el("total").textContent = money(jobs.reduce((s, j) => s + j[1], 0));
  el("caption").textContent =
    "Sample paid work from " +
    jobs.length +
    (jobs.length === 1 ? " call" : " calls") +
    " this week";
  el("rows").replaceChildren(
    ...jobs.map(([title, value, quote], i) => {
      const row = document.createElement("button");
      row.className = "row";
      const name = [b.who, "Jess L.", "Alex T."][i];
      for (const t of [
        [b.time, "6:40 PM", "7:05 AM"][i],
        name,
        title,
        money(value),
        "View call ↗",
      ]) {
        const s = document.createElement("span");
        s.textContent = t;
        row.append(s);
      }
      row.onclick = () => {
        el("who").textContent = name;
        el("quote").textContent = quote;
        el("summary").textContent =
          title + " · " + money(value) + " marked paid by " + b.biz;
        el("detail").showModal();
      };
      return row;
    }),
  );
}
selector.onchange = show;
show();
document
  .querySelectorAll(".close")
  .forEach((x) => (x.onclick = () => x.parentElement.close()));
document.querySelectorAll("[data-pilot]").forEach(
  (x) =>
    (x.onclick = () => {
      el("detail").close();
      if(el("signup").hidden){el("signup").reset();el("signup").hidden=false;el("message").textContent=""}
      el("signup").elements.business_type.value =
        selector.selectedOptions[0].text;
      el("pilot").showModal();
    }),
);
el("signup").onsubmit = async (e) => {
  e.preventDefault();
  if (e.target.hasAttribute("data-preview")) {
    el("message").textContent = "Preview complete. No information was sent.";
    e.target.reset();
    return;
  }
  const f = e.target,
    button = f.querySelector("button"),
    data = Object.fromEntries(new FormData(f));
  button.disabled = true;
  el("message").textContent = "Saving…";
  try {
    const r = await fetch("/api/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...data,
        source: "guided-pilot",
        page: "/",
        utm: "missed/week " + data.missed,
      }),
    });
    if (!r.ok || !(await r.json()).ok) throw Error();
    f.hidden = true;
    el("message").textContent =
      "Request saved. Jake will follow up about your pilot.";
  } catch {
    el("message").textContent =
      "We couldn’t confirm your request. Try again or ";
    const link = document.createElement("a");
    link.href = "mailto:jake@rpvdeals.com";
    link.textContent = "email Jake at jake@rpvdeals.com";
    el("message").append(link);
  } finally {
    button.disabled = false;
  }
};
