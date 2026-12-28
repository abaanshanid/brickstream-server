// Stores sensor reports in SQLite and turns them into dashboard figures.
//
// Timestamps are the sensor's local time as "YYYY-MM-DDTHH:mm:ss", so they
// sort correctly as text and the first 10 characters are the date.

const { DatabaseSync } = require("node:sqlite");
const { openTracks } = require("./trackdata");

const pad = (n) => String(n).padStart(2, "0");

const toDate = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const toStamp = (d) =>
  `${toDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// Calendar arithmetic is done in UTC so daylight saving never shifts a date.
const parseDate = (s) => new Date(`${s}T00:00:00Z`);

function addDays(date, n) {
  const d = parseDate(date);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const weekday = (date) => parseDate(date).getUTCDay(); // 0 = Sunday

const seconds = (stamp) =>
  Number(stamp.slice(11, 13)) * 3600 +
  Number(stamp.slice(14, 16)) * 60 +
  Number(stamp.slice(17, 19));

// Accepts 00:b0:9d:..., 00-B0-9D-... or 00b09d...
function normaliseMac(mac) {
  const hex = String(mac ?? "").replace(/[:\-\s]/g, "").toLowerCase();
  return /^[0-9a-f]{12}$/.test(hex) ? hex.match(/../g).join(":") : null;
}

// A mistake in what someone typed, safe to show back to them.
class InputError extends Error {}

function openStore(file) {
  const db = new DatabaseSync(file);

  db.exec(`
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY,
      ts TEXT NOT NULL,
      sensor TEXT NOT NULL,
      zone TEXT NOT NULL,
      total_enters INTEGER NOT NULL,
      total_exits INTEGER NOT NULL,
      entered INTEGER NOT NULL,
      exited INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reports_zone ON reports (sensor, zone, id);

    CREATE INDEX IF NOT EXISTS reports_time ON reports (sensor, ts);

    -- Running totals per hour, so the dashboard never re-adds the whole history.
    CREATE TABLE IF NOT EXISTS hourly (
      sensor TEXT NOT NULL,
      hour TEXT NOT NULL, -- "YYYY-MM-DDTHH"
      entered INTEGER NOT NULL,
      exited INTEGER NOT NULL,
      PRIMARY KEY (sensor, hour)
    );

    CREATE TABLE IF NOT EXISTS cameras (
      mac TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      site TEXT NOT NULL,
      hostname TEXT,
      ip TEXT,
      last_seen TEXT
    );
    CREATE TABLE IF NOT EXISTS sites (
      name TEXT PRIMARY KEY,
      capacity INTEGER NOT NULL
    );
    -- Cameras that have sent data but have not been approved yet.
    CREATE TABLE IF NOT EXISTS pending (
      mac TEXT PRIMARY KEY,
      hostname TEXT,
      ip TEXT,
      last_seen TEXT
    );
  `);

  // Databases from before hourly totals existed are filled in once.
  if (db.prepare("PRAGMA user_version").get().user_version < 1) {
    db.exec(`
      BEGIN;
      DELETE FROM hourly;
      INSERT INTO hourly
        SELECT sensor, substr(ts, 1, 13), SUM(entered), SUM(exited)
        FROM reports GROUP BY 1, 2;
      PRAGMA user_version = 1;
      COMMIT;
    `);
  }

  const addToHour = db.prepare(`
    INSERT INTO hourly VALUES (?, ?, ?, ?)
    ON CONFLICT (sensor, hour) DO UPDATE SET
      entered = entered + excluded.entered,
      exited = exited + excluded.exited
  `);

  const lastReport = db.prepare(
    "SELECT * FROM reports WHERE sensor = ? AND zone = ? ORDER BY id DESC LIMIT 1",
  );
  const insert = db.prepare(`
    INSERT INTO reports
      (ts, sensor, zone, total_enters, total_exits, entered, exited)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  // The sensor sends running totals, so store the change since the last report.
  function record({ timestamp, sensor, zone, enters, exits }) {
    if (!timestamp || !Number.isFinite(enters) || !Number.isFinite(exits)) {
      throw new Error("Report is missing a timestamp or counts");
    }

    const last = lastReport.get(String(sensor), String(zone));
    let entered = 0; // the first report is only a starting point
    let exited = 0;

    if (last) {
      // A late copy of an old report must not look like a counter reset.
      const stale =
        timestamp < last.ts &&
        enters <= last.total_enters &&
        exits <= last.total_exits;
      if (stale) return;

      // A total that went down means the sensor's counter was reset.
      entered = enters >= last.total_enters ? enters - last.total_enters : enters;
      exited = exits >= last.total_exits ? exits - last.total_exits : exits;
    }

    // The report and its hourly total are saved together or not at all.
    db.exec("SAVEPOINT report");
    try {
      insert.run(
        timestamp,
        String(sensor),
        String(zone),
        enters,
        exits,
        entered,
        exited,
      );
      addToHour.run(String(sensor), timestamp.slice(0, 13), entered, exited);
      db.exec("RELEASE report");
    } catch (err) {
      db.exec("ROLLBACK TO report; RELEASE report");
      throw err;
    }
  }

  const findCamera = db.prepare("SELECT * FROM cameras WHERE mac = ?");

  // Reports saved before cameras were registered are filed under the host name.
  const moveReports = db.prepare("UPDATE reports SET sensor = ? WHERE sensor = ?");
  const moveHours = db.prepare(`
    INSERT INTO hourly SELECT ?, hour, entered, exited FROM hourly WHERE sensor = ?
    ON CONFLICT (sensor, hour) DO UPDATE SET
      entered = entered + excluded.entered,
      exited = exited + excluded.exited
  `);
  const dropHours = db.prepare("DELETE FROM hourly WHERE sensor = ?");

  function adopt(mac, hostname) {
    if (moveReports.run(mac, hostname).changes === 0) return;
    moveHours.run(mac, hostname);
    dropHours.run(hostname);
  }

  // Only approved cameras are counted. Others are listed for approval.
  function sensorReport({ mac, hostname, ip }, readings, now = new Date()) {
    const id = normaliseMac(mac);
    if (!id) throw new Error("Report has no valid MAC address");
    const info = [String(hostname ?? ""), String(ip ?? ""), toStamp(now)];

    if (!findCamera.get(id)) {
      const known = db.prepare("SELECT 1 FROM pending WHERE mac = ?").get(id);
      const { n } = db.prepare("SELECT COUNT(*) AS n FROM pending").get();
      if (known || n < 50) {
        db.prepare("INSERT OR REPLACE INTO pending VALUES (?, ?, ?, ?)").run(id, ...info);
      }
      return false;
    }

    db.prepare("UPDATE cameras SET hostname = ?, ip = ?, last_seen = ? WHERE mac = ?")
      .run(...info, id);
    if (info[0]) adopt(id, info[0]);
    for (const reading of readings) record({ ...reading, sensor: id });
    return true;
  }

  // Adds a camera, or updates it if the MAC address is already registered.
  function saveCamera({ mac, name, site, capacity }) {
    const id = normaliseMac(mac);
    const cleanName = String(name ?? "").trim().slice(0, 60);
    const cleanSite = String(site ?? "").trim().slice(0, 60);
    if (!id) throw new InputError("Enter a MAC address such as 00:b0:9d:32:8a:6e");
    if (!cleanName || !cleanSite) throw new InputError("Enter a name and a site");

    const hasCapacity = capacity !== undefined && capacity !== null && capacity !== "";
    const size = Number(capacity);
    if (hasCapacity && !(Number.isInteger(size) && size > 0)) {
      throw new InputError("Capacity must be a whole number above zero");
    }

    const seen = db.prepare("SELECT * FROM pending WHERE mac = ?").get(id);
    db.prepare(`
      INSERT INTO cameras (mac, name, site, hostname, ip, last_seen)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (mac) DO UPDATE SET name = excluded.name, site = excluded.site
    `).run(id, cleanName, cleanSite, seen?.hostname ?? null, seen?.ip ?? null, seen?.last_seen ?? null);
    db.prepare("DELETE FROM pending WHERE mac = ?").run(id);
    if (seen?.hostname) adopt(id, seen.hostname);

    db.prepare("INSERT OR IGNORE INTO sites VALUES (?, 20)").run(cleanSite);
    if (hasCapacity) {
      db.prepare("UPDATE sites SET capacity = ? WHERE name = ?").run(size, cleanSite);
    }
  }

  // Saved counts are kept, so adding the camera again brings them back.
  function removeCamera(mac) {
    db.prepare("DELETE FROM cameras WHERE mac = ?").run(normaliseMac(mac) ?? "");
  }

  function cameras() {
    return {
      cameras: db.prepare(`
        SELECT c.*, s.capacity FROM cameras c JOIN sites s ON s.name = c.site
        ORDER BY c.site, c.name
      `).all(),
      pending: db.prepare("SELECT * FROM pending ORDER BY last_seen DESC").all(),
    };
  }

  const tracks = openTracks(db, toDate);

  // Like counts, walks are only saved for approved cameras.
  function saveWalks(mac, frames) {
    const id = normaliseMac(mac);
    if (!id || !findCamera.get(id)) return false;
    tracks.save(id, frames);
    return true;
  }

  function walks({ camera, date, now = new Date() }) {
    return tracks.walksOn(normaliseMac(camera) ?? "", date || toDate(now));
  }

  // Occupancy starts at zero each day and is never allowed to go below it.
  function summariseDay(rows, date, endSecond) {
    const hours = Array.from({ length: 24 }, () => ({ entered: 0, exited: 0 }));
    let inside = 0;
    let peak = 0;
    let area = 0; // people x seconds, for a time-weighted average
    let previous = null;
    let entered = 0;
    let exited = 0;

    for (const row of rows) {
      const at = seconds(row.ts);
      if (previous !== null) area += inside * Math.max(0, at - previous);
      previous = previous === null ? at : Math.max(previous, at);

      inside = Math.max(0, inside + row.entered - row.exited);
      peak = Math.max(peak, inside);
      entered += row.entered;
      exited += row.exited;

      const hour = hours[Number(row.ts.slice(11, 13))];
      hour.entered += row.entered;
      hour.exited += row.exited;
    }

    let average = 0;
    if (rows.length) {
      const first = seconds(rows[0].ts);
      const end = Math.max(endSecond ?? previous, previous);
      area += inside * (end - previous);
      average = end > first ? area / (end - first) : inside;
    }

    return { date, entered, exited, inside, peak, average, hours };
  }

  // Shows one camera, or all the cameras of a site added together.
  function dashboard({ date, site, camera, now = new Date() }) {
    const registered = cameras().cameras;
    const one = registered.find((c) => c.mac === camera);
    const selectedSite = one?.site
      ?? registered.find((c) => c.site === site)?.site
      ?? registered[0]?.site
      ?? null;
    const inSite = registered.filter((c) => c.site === selectedSite);
    const macs = one ? [one.mac] : inSite.map((c) => c.mac);
    const list = macs.map(() => "?").join(",") || "NULL";
    const nowStamp = toStamp(now);
    const today = nowStamp.slice(0, 10);
    const day = date || today;
    const isToday = day === today;

    const dayRows = db
      .prepare(`SELECT ts, entered, exited FROM reports
                WHERE sensor IN (${list}) AND ts >= ? AND ts < ? ORDER BY ts, id`)
      .all(...macs, day, addDays(day, 1));
    const hours = db
      .prepare(`SELECT hour, SUM(exited) AS visitors FROM hourly
                WHERE sensor IN (${list}) GROUP BY hour`)
      .all(...macs);
    const latest = db.prepare("SELECT MAX(ts) AS ts FROM reports WHERE sensor = ?");
    const lastSeen = macs.map((mac) => latest.get(mac).ts).filter(Boolean).sort().at(-1);

    // A visitor is counted when they leave (an exit), as Shopper Value does.
    const totals = new Map(); // date -> visitors
    for (const { hour, visitors } of hours) {
      const key = hour.slice(0, 10);
      totals.set(key, (totals.get(key) ?? 0) + visitors);
    }

    // Compare like with like: for today, only count up to the current time.
    const visitorsBetween = db.prepare(`SELECT SUM(exited) AS n FROM reports
      WHERE sensor IN (${list}) AND ts >= ? AND ts <= ?`);
    const compare = (daysBack) => {
      const other = addDays(day, -daysBack);
      if (!totals.has(other)) return null;
      if (!isToday) return totals.get(other);
      return visitorsBetween.get(...macs, other, `${other}T${nowStamp.slice(11)}`).n ?? 0;
    };

    // Visitors for each period; `days` is how many of its days have any data.
    const bucket = (label, from, to) => {
      let visitors = 0;
      let days = 0;
      for (const [key, total] of totals) {
        if (key >= from && key <= to) {
          visitors += total;
          days += 1;
        }
      }
      return { label, visitors, days };
    };

    const daily = [];
    for (let i = 13; i >= 0; i--) {
      const d = addDays(day, -i);
      daily.push(bucket(d, d, d));
    }

    const weekly = [];
    const weekStart = addDays(day, -weekday(day)); // weeks start on Sunday
    for (let i = 11; i >= 0; i--) {
      const from = addDays(weekStart, -7 * i);
      weekly.push(bucket(from, from, addDays(from, 6)));
    }

    const monthly = [];
    const month = parseDate(`${day.slice(0, 7)}-01`);
    for (let i = 11; i >= 0; i--) {
      const m = new Date(month);
      m.setUTCMonth(m.getUTCMonth() - i);
      const key = m.toISOString().slice(0, 7);
      monthly.push(bucket(key, `${key}-01`, `${key}-31`));
    }

    // Typical pattern, averaged over the days that have data.
    const hourSums = Array(24).fill(0);
    const weekdaySums = Array(7).fill(0);
    const weekdayDays = Array(7).fill(0);
    for (const { hour, visitors } of hours) hourSums[Number(hour.slice(11, 13))] += visitors;
    for (const [key, total] of totals) {
      weekdaySums[weekday(key)] += total;
      weekdayDays[weekday(key)] += 1;
    }

    return {
      cameras: registered.map(({ mac, name, site }) => ({ mac, name, site })),
      pendingCount: cameras().pending.length,
      site: selectedSite,
      camera: one?.mac ?? null,
      capacity: inSite[0]?.capacity ?? null,
      // One entrance of several cannot say how many people are inside.
      partial: Boolean(one) && inSite.length > 1,
      date: day,
      isToday,
      lastReport: lastSeen ?? null,
      day: summariseDay(
        dayRows,
        day,
        isToday ? seconds(nowStamp) : null,
      ),
      previousDay: compare(1),
      previousWeek: compare(7),
      daily,
      weekly,
      monthly,
      busiestHours: hourSums.map((n) => (totals.size ? n / totals.size : 0)),
      busiestWeekdays: weekdaySums.map((n, i) =>
        weekdayDays[i] ? n / weekdayDays[i] : 0,
      ),
      daysOfData: totals.size,
    };
  }

  // The first day of the day, week, month or year that `date` falls in, moved
  // `step` periods forwards or backwards.
  function periodStart(period, date, step) {
    if (period === "day") return addDays(date, step);
    if (period === "week") return addDays(date, 7 * step - weekday(date));
    const d = parseDate(period === "month" ? `${date.slice(0, 7)}-01` : `${date.slice(0, 4)}-01-01`);
    if (period === "month") d.setUTCMonth(d.getUTCMonth() + step);
    else d.setUTCFullYear(d.getUTCFullYear() + step);
    return d.toISOString().slice(0, 10);
  }

  // Every site side by side, each compared with the period before it.
  // A single day is compared with the same weekday a week earlier.
  function scorecard({ period = "day", date, now = new Date() }) {
    const day = date || toDate(now);
    const nowStamp = toStamp(now);
    const from = periodStart(period, day, 0);
    const end = periodStart(period, day, 1); // the first day after the period
    const before = period === "day" ? addDays(day, -7) : periodStart(period, day, -1);
    const beforeEnd = period === "day" ? addDays(before, 1) : from;

    // A period still running is compared only up to the same point in the last one.
    let cut = null;
    if (nowStamp >= from && nowStamp < end) {
      const time = nowStamp.slice(10);
      if (period === "day") cut = before + time;
      else if (period === "week") cut = addDays(nowStamp.slice(0, 10), -7) + time;
      else if (period === "month") cut = before.slice(0, 7) + nowStamp.slice(7);
      else cut = before.slice(0, 4) + nowStamp.slice(4);
    }

    const hourSum = db.prepare(`SELECT SUM(entered) AS entered, SUM(exited) AS visitors,
      COUNT(*) AS hours FROM hourly WHERE sensor = ? AND hour >= ? AND hour < ?`);
    const partHour = db.prepare(
      "SELECT SUM(exited) AS visitors FROM reports WHERE sensor = ? AND ts >= ? AND ts <= ?");
    const latest = db.prepare("SELECT MAX(ts) AS ts FROM reports WHERE sensor = ?");

    const registered = cameras().cameras;
    const stores = [...new Set(registered.map((c) => c.site))].map((site) => {
      const row = { site, visitors: 0, entries: 0, previous: null, lastReport: null };
      for (const { mac } of registered.filter((c) => c.site === site)) {
        const current = hourSum.get(mac, from, end);
        row.visitors += current.visitors ?? 0;
        row.entries += current.entered ?? 0;

        const earlier = hourSum.get(mac, before, beforeEnd);
        if (earlier.hours) {
          let visitors = earlier.visitors;
          if (cut) {
            const hour = cut.slice(0, 13); // whole hours, then the part hour
            visitors = (hourSum.get(mac, before, hour).visitors ?? 0)
              + (partHour.get(mac, hour, cut).visitors ?? 0);
          }
          row.previous = (row.previous ?? 0) + visitors;
        }

        const seen = latest.get(mac).ts;
        if (seen && (!row.lastReport || seen > row.lastReport)) row.lastReport = seen;
      }
      return row;
    });

    const sum = (key) => stores.reduce((total, s) => total + (s[key] ?? 0), 0);
    // A total is only comparable if every store that counted now counted before.
    const comparable = stores.some((s) => s.previous !== null)
      && stores.every((s) => s.previous !== null || s.visitors === 0);

    return {
      period,
      date: day,
      from,
      to: addDays(end, -1),
      partial: cut !== null,
      pendingCount: cameras().pending.length,
      stores,
      visitors: sum("visitors"),
      entries: sum("entries"),
      previous: comparable ? sum("previous") : null,
    };
  }

  return { db, record, saveWalks, walks, sensorReport, saveCamera, removeCamera, cameras, dashboard, scorecard };
}

// Invented traffic for trying the dashboard out. Only used with --sample.
function addSampleData(store, now = new Date()) {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const shape = [2, 4, 6, 9, 11, 8, 6, 7, 10, 12, 9, 5, 2]; // 09:00 to 21:00
  const sample = [
    { mac: "02:00:00:00:00:01", name: "Front door", site: "Sample Shop", capacity: 20, scale: 1 },
    { mac: "02:00:00:00:00:02", name: "Back door", site: "Sample Shop", capacity: 20, scale: 0.5 },
    { mac: "02:00:00:00:00:03", name: "Entrance", site: "Sample Office", capacity: 40, scale: 0.8 },
  ];

  store.db.exec("BEGIN");
  for (const camera of sample) {
    store.saveCamera(camera);
    fillCamera(store, camera, now, shape, random);
    store.db.prepare("UPDATE cameras SET last_seen = ? WHERE mac = ?")
      .run(toStamp(now), camera.mac);
  }
  store.sensorReport({ mac: "02:00:00:00:00:04", hostname: "Cam-SAMPLE" }, [], now);
  store.db.exec("COMMIT");
  for (const camera of sample) addSampleWalks(store, camera.mac, now, random);
}

// Invented walks across the view, two days' worth.
function addSampleWalks(store, mac, now, random) {
  for (const back of [1, 0]) {
    const frames = [];
    const start = now.getTime() - back * 86400000 - 3 * 3600000;
    for (let n = 0; n < 60; n++) {
      const rightwards = random() < 0.65;
      const offset = (random() - 0.5) * 50;
      for (let step = 0; step <= 20; step++) {
        const along = rightwards ? step / 20 : 1 - step / 20;
        const x = Math.round(-180 + 350 * along);
        const y = Math.round(-60 + 130 * along + offset + Math.sin(along * 3) * 20);
        frames.push({ time: start + n * 60000 + step * 150, people: [{ id: n, x, y }] });
      }
    }
    store.saveWalks(mac, frames);
  }
}

function fillCamera(store, { mac, scale }, now, shape, random) {
  let enters = 0;
  let exits = 0;

  const add = (at) =>
    store.record({
      timestamp: toStamp(at),
      sensor: mac,
      zone: "House",
      enters,
      exits,
    });

  for (let back = 75; back >= 0; back--) {
    const date = new Date(now);
    date.setDate(date.getDate() - back);
    const busy = date.getDay() === 5 || date.getDay() === 6 ? 1.5 : 1;
    let inside = 0;

    for (let minute = 9 * 60; minute < 22 * 60; minute += 5) {
      const at = new Date(date);
      at.setHours(0, minute, 0, 0);
      if (at > now) break;

      const rate = (shape[Math.floor(minute / 60) - 9] / 12) * busy * scale;
      const arriving = Math.floor(random() * 2.4 * rate);
      let leaving = 0;
      for (let i = 0; i < inside; i++) if (random() < 0.16) leaving++;
      if (minute >= 22 * 60 - 5) leaving = inside + arriving;

      inside += arriving - leaving;
      enters += arriving;
      exits += leaving;
      add(at);
    }
  }
}

module.exports = { openStore, addSampleData, toStamp, InputError };
