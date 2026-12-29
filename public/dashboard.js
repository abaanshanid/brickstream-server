const $ = (id) => document.getElementById(id);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

let data = null;
let view = "hour";

// Text from the sensor is only ever set with textContent, never as HTML.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const round = (n) => (Math.round(n * 10) / 10).toLocaleString();
const shortDate = (s) => `${Number(s.slice(8, 10))} ${MONTHS[Number(s.slice(5, 7)) - 1]}`;
const hourLabel = (h) => `${String(h).padStart(2, "0")}:00`;

function showTooltip(event, text) {
  const tip = $("tooltip");
  const box = event.currentTarget.getBoundingClientRect();
  tip.textContent = text;
  tip.hidden = false;
  tip.style.left = `${Math.max(4, Math.min(box.left, innerWidth - tip.offsetWidth - 4))}px`;
  tip.style.top = `${Math.max(4, box.top - tip.offsetHeight - 4)}px`;
}

const hideTooltip = () => ($("tooltip").hidden = true);

// items: [{ label, title, value, text }]. `every` thins out the axis labels.
function barChart(container, items, every = 1) {
  // Leave the chart alone when nothing changed, so hovering and the open
  // table survive the 5 second refresh.
  const signature = JSON.stringify(items);
  if (container.dataset.signature === signature) return;
  container.dataset.signature = signature;

  const wasOpen = container.querySelector("details")?.open;
  const max = Math.max(1, Math.ceil(Math.max(...items.map((i) => i.value))));

  const axis = el("div", "axis");
  axis.append(el("span", "", max.toLocaleString()), el("span", "", "0"));

  const bars = el("div", "bars");
  const labels = el("div", items.length === 24 ? "labels hourly" : "labels");

  items.forEach((item, i) => {
    const slot = el("div", "slot");
    slot.tabIndex = 0;
    slot.setAttribute("aria-label", `${item.title}: ${item.text}`);
    for (const type of ["mouseenter", "focus"]) {
      slot.addEventListener(type, (e) => showTooltip(e, `${item.title}: ${item.text}`));
    }
    for (const type of ["mouseleave", "blur"]) slot.addEventListener(type, hideTooltip);

    const bar = el("div", "bar");
    bar.style.height = `${(item.value / max) * 100}%`;
    slot.append(bar);
    bars.append(slot);
    labels.append(el("span", "", i % every === 0 ? item.label : ""));
  });

  const plot = el("div", "plot");
  plot.append(bars, labels);
  const chart = el("div", "chart");
  chart.append(axis, plot);

  const details = el("details");
  details.open = wasOpen ?? false;
  const table = el("table");
  for (const item of items) {
    const row = el("tr");
    row.append(el("td", "", item.title), el("td", "", item.text));
    table.append(row);
  }
  details.append(el("summary", "", "Show as table"), table);

  container.replaceChildren(chart, details);
}

function trendItems() {
  if (view === "hour") {
    return data.day.hours.map((h, i) => ({
      label: String(i).padStart(2, "0"),
      title: hourLabel(i),
      value: h.exited,
      text: `${h.exited} visitors`,
    }));
  }

  return data[{ day: "daily", week: "weekly", month: "monthly" }[view]].map((b) => {
    const month = view === "month";
    const label = month ? MONTHS[Number(b.label.slice(5, 7)) - 1] : shortDate(b.label);
    const title = month
      ? `${label} ${b.label.slice(0, 4)}`
      : view === "week" ? `Week of ${label}` : `${WEEKDAYS[new Date(`${b.label}T00:00`).getDay()]} ${label}`;
    return {
      label,
      title,
      value: b.visitors,
      text: b.days ? `${b.visitors.toLocaleString()} visitors` : "no data",
    };
  });
}

function renderTrend() {
  $("trend-note").textContent = {
    hour: `By hour on ${shortDate(data.date)}`,
    day: `Last 14 days up to ${shortDate(data.date)}`,
    week: "Last 12 weeks, starting Sunday",
    month: "Last 12 months",
  }[view];
  barChart($("trend"), trendItems(), view === "month" || view === "hour" ? 1 : 2);
}

// Today it shows who is inside; a finished day shows its busiest hour instead.
function renderInsideTile() {
  const { day, isToday, partial } = data;
  const counts = day.hours.map((h) => h.exited);
  const most = Math.max(...counts);
  const hour = counts.indexOf(most);

  $("inside-title").textContent = isToday ? "Inside now" : "Busiest hour";
  $("inside").textContent = isToday ? day.inside : most ? hourLabel(hour) : "–";
  $("inside-note").textContent = isToday
    ? "estimate"
    : most ? `${most} visitors until ${hourLabel((hour + 1) % 24)}` : "no visitors";
  // Unlike occupancy, one entrance can still have a busiest hour.
  $("inside-tile").hidden = partial && isToday;
}

function renderBusyness() {
  const capacity = data.capacity || 1;
  const people = data.isToday ? data.day.inside : data.day.peak;
  const share = people / capacity;
  const label = share >= 0.66 ? "Very busy" : share >= 0.33 ? "A little busy" : "Not busy";

  $("busy-label").textContent = data.lastReport ? label : "No data yet";
  $("busy-detail").textContent =
    `${people} of ${capacity} (${Math.round(share * 100)}%) ${data.isToday ? "inside now" : "at the day's peak"}`;
  $("busy-fill").style.width = `${Math.min(100, share * 100)}%`;
}

function describeChange(now, before, name) {
  if (before === null) return `no data for ${name}`;
  const diff = now - before;
  if (diff === 0) return `same as ${name} (${before})`;
  return `${diff > 0 ? "▲" : "▼"} ${Math.abs(diff)} vs ${name} (${before})`;
}

// Each site, followed by its individual cameras when it has more than one.
function renderScope() {
  const select = $("scope");
  const signature = JSON.stringify(data.cameras);

  if (select.dataset.signature !== signature) {
    select.dataset.signature = signature;
    const options = [];
    for (const site of new Set(data.cameras.map((c) => c.site))) {
      const members = data.cameras.filter((c) => c.site === site);
      options.push(new Option(site, `site:${site}`));
      if (members.length > 1) {
        for (const c of members) options.push(new Option(`— ${c.name}`, `camera:${c.mac}`));
      }
    }
    select.replaceChildren(...options);
  }
  select.value = data.camera ? `camera:${data.camera}` : `site:${data.site}`;
}

function render() {
  const { day } = data;

  $("banner").hidden = !data.sample;

  // With no cameras there is nothing to chart, so ask for one instead.
  const empty = data.cameras.length === 0;
  $("empty").hidden = !empty;
  document.querySelector("main").hidden = empty;
  for (const id of ["date", "scope"]) $(id).closest("label").hidden = empty;
  $("status").hidden = empty;
  $("export").hidden = empty;
  if (empty) {
    $("pending").hidden = true;
    $("partial").hidden = true;
    $("empty-text").textContent = data.pendingCount
      ? `${data.pendingCount} camera(s) have sent data and are waiting. Register one to start counting.`
      : "No stores or cameras are set up yet. Add a camera and its store to see visitor counts here.";
    return;
  }
  $("status").textContent = data.lastReport
    ? `${data.sample ? "Last sample report" : "Last report from the sensor"}: ${data.lastReport.replace("T", " ")}`
    : "No counts saved yet for this selection.";

  $("entered").textContent = day.entered.toLocaleString();
  $("exited").textContent = day.exited.toLocaleString();
  $("average").textContent = round(day.average);
  $("peak").textContent = day.peak;

  const when = data.isToday ? "by this time " : "";
  const compare = $("compare");
  const line = (before, name) => {
    const change = before === null ? 0 : day.exited - before;
    const tone = change > 0 ? "up" : change < 0 ? "down" : "";
    return el("div", tone, describeChange(day.exited, before, name));
  };
  compare.replaceChildren(
    line(data.previousDay, `${when}the day before`),
    line(data.previousWeek, `${when}a week before`),
  );

  renderScope();
  $("title").textContent = `Performance Scorecard - ${data.site}`;
  $("partial").hidden = !data.partial;
  for (const node of document.querySelectorAll(".occupancy")) node.hidden = data.partial;
  renderInsideTile();
  $("pending").hidden = data.pendingCount === 0;
  $("pending").firstChild.textContent =
    `${data.pendingCount} camera(s) waiting for approval. Their counts are not being saved.`;
  if (!$("date").value) $("date").value = data.date;

  renderBusyness();
  renderTrend();
  updateMap(data);

  const note = `Average visitors over ${data.daysOfData} day(s) with data`;
  $("hours-note").textContent = note;
  $("weekdays-note").textContent = note;
  barChart($("hours"), data.busiestHours.map((v, i) => ({
    label: String(i).padStart(2, "0"),
    title: hourLabel(i),
    value: v,
    text: `${round(v)} visitors`,
  })));
  barChart($("weekdays"), data.busiestWeekdays.map((v, i) => ({
    label: WEEKDAYS[i],
    title: WEEKDAYS[i],
    value: v,
    text: `${round(v)} visitors`,
  })));
}

// "09 AM - 10 AM", the way Shopper Value writes an hour.
function hourRange(h) {
  const name = (n) => `${String(n % 12 || 12).padStart(2, "0")} ${n % 24 < 12 ? "AM" : "PM"}`;
  return `${name(h)} - ${name(h + 1)}`;
}

// Everything on the page as figures, one sheet for each way of looking at it.
function exportStore() {
  const { day } = data;
  const camera = data.cameras.find((c) => c.mac === data.camera);
  // As in Shopper Value: only the hours with counts, the latest first.
  const hours = day.hours
    .map((h, i) => [hourRange(i), h.exited, h.entered])
    .filter(([, visitors, entries]) => visitors || entries)
    .reverse();
  const summary = [
    ["ITEM", "VALUE"],
    ["Store", data.site],
    ...(camera ? [["Camera", camera.name]] : []),
    ["Date", data.date],
    ["Visitors", day.exited],
    ["Entries", day.entered],
    // One entrance of several cannot say how many people are inside.
    ...(data.partial ? [] : [
      ["Average occupancy (estimate)", Math.round(day.average * 10) / 10],
      ["Peak occupancy (estimate)", day.peak],
    ]),
  ];
  const periods = (name, heading, buckets) => ({
    name,
    rows: [[heading, "VISITORS"], ...buckets.map((b) => [b.label, b.days ? b.visitors : null])],
  });

  downloadExcel(`${data.sample ? "Sample " : ""}${camera ? camera.name : data.site} ${data.date}.xlsx`, [
    {
      name: "By hour",
      rows: [["HOUR", "VISITORS", "ENTRIES"], ...hours, ["Total", day.exited, day.entered]],
      total: true,
    },
    { name: "Summary", rows: summary },
    periods("By day", "DATE", data.daily),
    periods("By week", "WEEK STARTING", data.weekly),
    periods("By month", "MONTH", data.monthly),
  ]);
}

// Leaving the date on today keeps the page following today past midnight.
let pickedDate = "";
let latestRequest = 0;
// The scorecard links here with the store, and the date if it isn't today.
const opened = new URLSearchParams(location.search);
let scope = opened.has("site") ? `site:${opened.get("site")}` : localStorage.getItem("scope") || "";
if (opened.get("date")) {
  pickedDate = opened.get("date");
  $("date").value = pickedDate;
}

async function load() {
  const request = ++latestRequest;
  const query = new URLSearchParams();
  if (pickedDate) query.set("date", pickedDate);
  if (scope) {
    const split = scope.indexOf(":");
    query.set(scope.slice(0, split), scope.slice(split + 1));
  }

  try {
    const response = await fetch(`/api/dashboard?${query}`);
    if (!response.ok) throw new Error(response.status);
    const result = await response.json();
    if (request !== latestRequest) return;
    data = result;
    if (!pickedDate) $("date").value = data.date;
    render();
  } catch (err) {
    console.error(err);
    $("status").textContent = "Can't reach the server. Retrying…";
  }
}

$("date").addEventListener("change", () => {
  pickedDate = $("date").value;
  load();
});
$("scope").addEventListener("change", () => {
  scope = $("scope").value;
  localStorage.setItem("scope", scope);
  load();
});

$("export").addEventListener("click", () => data && exportStore());
$("tabs").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  view = button.dataset.view;
  for (const other of $("tabs").children) {
    other.setAttribute("aria-pressed", String(other === button));
  }
  if (data) renderTrend();
});

addEventListener("scroll", hideTooltip);

load();
setInterval(load, 5000);
