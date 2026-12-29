const $ = (id) => document.getElementById(id);
const BEFORE = { day: "Last week", week: "Previous week", month: "Last month", year: "Last year" };

let data = null;
let period = "day";
// Leaving the date alone keeps the page following today past midnight.
let pickedDate = "";
let latestRequest = 0;

function cell(text, className) {
  const td = document.createElement("td");
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

const count = (n) => (n === null ? "N/A" : n.toLocaleString());

function change(now, before) {
  if (!before) return { text: "N/A", tone: "" };
  const percent = ((now - before) / before) * 100;
  return { text: `${percent.toFixed(2)}%`, tone: percent > 0 ? "up" : percent < 0 ? "down" : "" };
}

function storeLink(site) {
  const query = new URLSearchParams({ site });
  if (pickedDate) query.set("date", pickedDate);
  return `store.html?${query}`;
}

function matchingStores() {
  const wanted = $("search").value.trim().toLowerCase();
  return data.stores.filter((s) => s.site.toLowerCase().includes(wanted));
}

// The table as it is on screen, with a total when no store is filtered out.
function exportStores() {
  const percent = (now, before) =>
    before ? Math.round(((now - before) / before) * 10000) / 100 : null;
  const row = (name, s, updated) =>
    [name, s.visitors, updated, s.previous, percent(s.visitors, s.previous), s.entries];

  const stores = matchingStores();
  const rows = [
    ["STORES", "VISITORS", "Traffic Updated", BEFORE[data.period].toUpperCase(), "CHANGE %", "ENTRIES"],
    ...stores.map((s) => row(s.site, s, s.lastReport?.replace("T", " ") ?? "No data yet")),
  ];
  const total = stores.length === data.stores.length;
  if (total) rows.push(row("Total", data, "N/A"));

  const dates = data.from === data.to ? data.from : `${data.from} to ${data.to}`;
  downloadExcel(`${data.sample ? "Sample " : ""}All stores ${dates}.xlsx`,
    [{ name: "Stores", rows, total }]);
}

function renderRows() {
  const rows = matchingStores()
    .map((s) => {
      const link = document.createElement("a");
      link.href = storeLink(s.site);
      link.textContent = s.site;
      const name = document.createElement("td");
      name.append(link);
      const difference = change(s.visitors, s.previous);
      const row = document.createElement("tr");
      row.append(
        name,
        cell(count(s.visitors)),
        cell(count(s.previous)),
        cell(difference.text, difference.tone),
        cell(count(s.entries)),
        cell(s.lastReport ? s.lastReport.replace("T", " ") : "No data yet"),
      );
      return row;
    });
  $("rows").replaceChildren(...rows);
}

function render() {
  const empty = data.stores.length === 0;
  $("banner").hidden = !data.sample;
  $("empty").hidden = !empty;
  document.querySelector("main").hidden = empty;
  $("status").hidden = true;
  $("pending").hidden = data.pendingCount === 0 || empty;
  $("pending").firstChild.textContent =
    `${data.pendingCount} camera(s) waiting for approval. Their counts are not being saved.`;
  if (empty) {
    $("empty-text").textContent = data.pendingCount
      ? `${data.pendingCount} camera(s) have sent data and are waiting. Register one to start counting.`
      : "No stores or cameras are set up yet. Add a camera and its store to see visitor counts here.";
    return;
  }

  if (!pickedDate) $("date").value = data.date;
  $("range").textContent = data.period === "day" ? "" : ` ${data.from} to ${data.to}`;
  for (const node of document.querySelectorAll(".before-name")) node.textContent = BEFORE[data.period];

  const difference = change(data.visitors, data.previous);
  $("visitors").textContent = count(data.visitors);
  $("previous").textContent = count(data.previous);
  $("change").textContent = difference.text;
  $("change").className = difference.tone;
  $("entries").textContent = count(data.entries);
  renderRows();
}

async function load() {
  const request = ++latestRequest;
  const query = new URLSearchParams({ period });
  if (pickedDate) query.set("date", pickedDate);

  try {
    const response = await fetch(`/api/scorecard?${query}`);
    if (!response.ok) throw new Error(response.status);
    const result = await response.json();
    if (request !== latestRequest) return;
    data = result;
    render();
  } catch (err) {
    console.error(err);
    $("status").hidden = false;
    $("status").textContent = "Can't reach the server. Retrying…";
  }
}

$("periods").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  period = button.dataset.period;
  for (const other of $("periods").children) {
    other.setAttribute("aria-pressed", String(other === button));
  }
  load();
});
$("date").addEventListener("change", () => {
  pickedDate = $("date").value;
  load();
});
$("export").addEventListener("click", () => data && exportStores());
$("search").addEventListener("input", () => data && renderRows());

load();
setInterval(load, 5000);
