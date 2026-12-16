const $ = (id) => document.getElementById(id);
const form = $("form");

// Text from cameras is only ever set with textContent, never as HTML.
function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function button(label, onClick) {
  const node = el("button", label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function table(headings, rows, empty) {
  if (!rows.length) return el("p", empty);
  const result = el("table");
  const head = el("tr");
  head.append(...headings.map((h) => el("th", h)));
  result.append(head);
  for (const cells of rows) {
    const row = el("tr");
    for (const cell of cells) {
      const td = el("td");
      td.append(cell ?? "–");
      row.append(td);
    }
    result.append(row);
  }
  return result;
}

const seen = (stamp) => (stamp ? stamp.replace("T", " ") : "never");

function edit(camera, title) {
  form.reset();
  for (const field of ["mac", "name", "site", "capacity"]) {
    form.elements[field].value = camera[field] ?? "";
  }
  $("form-title").textContent = title;
  $("message").textContent = "";
  form.elements.name.focus();
  form.scrollIntoView({ block: "nearest" });
}

async function remove(camera) {
  if (!confirm(`Remove "${camera.name}"? Its saved counts are kept.`)) return;
  const response = await fetch(`/api/cameras/${encodeURIComponent(camera.mac)}`, { method: "DELETE" });
  if (!response.ok) $("message").textContent = "Could not remove the camera.";
  load();
}

let shown = "";

async function load() {
  try {
    const data = await (await fetch("/api/cameras")).json();
    // Only redraw on change, so buttons don't move under the pointer.
    const signature = JSON.stringify(data);
    if (signature === shown) return;
    shown = signature;

    $("banner").hidden = !data.sample;

    $("pending").replaceChildren(table(
      ["MAC address", "Host name", "IP address", "Last report", ""],
      data.pending.map((c) => [
        c.mac, c.hostname, c.ip, seen(c.last_seen),
        button("Register", () => edit(c, `Register ${c.hostname || c.mac}`)),
      ]),
      "No cameras are waiting.",
    ));

    $("cameras").replaceChildren(table(
      ["Site", "Camera", "MAC address", "Capacity", "Last report", ""],
      data.cameras.map((c) => {
        const actions = el("span");
        actions.append(
          button("Edit", () => edit(c, `Edit ${c.name}`)),
          " ",
          button("Remove", () => remove(c)),
        );
        return [c.site, c.name, c.mac, c.capacity, seen(c.last_seen), actions];
      }),
      "No cameras registered yet.",
    ));

    $("sites").replaceChildren(
      ...[...new Set(data.cameras.map((c) => c.site))].map((s) => new Option(s)),
    );
  } catch (err) {
    console.error(err);
    $("message").textContent = "Can't reach the server. Retrying…";
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const response = await fetch("/api/cameras", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    if (!response.ok) {
      $("message").textContent = await response.text();
      return;
    }
    form.reset();
    $("message").textContent = "Saved.";
    load();
  } catch (err) {
    console.error(err);
    $("message").textContent = "Can't reach the server.";
  }
});

form.addEventListener("reset", () => {
  $("form-title").textContent = "Add a camera";
  $("message").textContent = "";
});

load();
setInterval(load, 5000);
