// Reads the Track Data uploads sent by the camera and saves each person's walk.
//
// An upload is multipart form data whose "data" part is a Protocol Buffers
// message. The camera has no published format here, so these field numbers were
// worked out from real uploads:
//   message: 4 = MAC address, 15 = frame (repeated)
//   frame:   1 = time in ms since 1970, 2 = { 1 = person (repeated) }
//   person:  1 = id, 2 = x, 3 = y (from the centre of the view), 4 = height
// A value of zero is left out of the message.

const MAX_GAP_MS = 3000; // a longer silence means a new walk
const MIN_STEP = 3; // ignore movement smaller than this
const KEEP_DAYS = 30;

function readVarint(buf, at) {
  let value = 0n;
  let shift = 0n;
  let byte;
  do {
    if (at >= buf.length || shift > 63n) throw new Error("Bad track data");
    byte = buf[at++];
    value |= BigInt(byte & 127) << shift;
    shift += 7n;
  } while (byte & 128);
  return [Number(BigInt.asIntN(64, value)), at];
}

// Returns [fieldNumber, value] pairs: a number, or a Buffer for nested data.
function fields(buf) {
  const result = [];
  let at = 0;
  while (at < buf.length) {
    let key;
    [key, at] = readVarint(buf, at);
    const field = Math.floor(key / 8);
    const type = key % 8;
    let value = null;

    if (type === 0) {
      [value, at] = readVarint(buf, at);
    } else if (type === 2) {
      let length;
      [length, at] = readVarint(buf, at);
      if (length < 0 || at + length > buf.length) throw new Error("Bad track data");
      value = buf.subarray(at, at + length);
      at += length;
    } else if (type === 1) {
      at += 8;
    } else if (type === 5) {
      at += 4;
    } else {
      throw new Error("Bad track data");
    }
    result.push([field, value]);
  }
  return result;
}

const all = (list, number) => list.filter(([f]) => f === number).map(([, v]) => v);
const first = (list, number, fallback = 0) => all(list, number)[0] ?? fallback;

function formPart(body, contentType, name) {
  const boundary = /boundary=([^;]+)/.exec(contentType || "")?.[1];
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary.replace(/"/g, "")}`);

  let at = body.indexOf(marker);
  while (at >= 0) {
    const next = body.indexOf(marker, at + marker.length);
    if (next < 0) break;
    const part = body.subarray(at + marker.length, next);
    const split = part.indexOf("\r\n\r\n");
    if (split >= 0 && part.subarray(0, split).includes(`name="${name}"`)) {
      return part.subarray(split + 4, part.length - 2);
    }
    at = next;
  }
  return null;
}

function parseUpload(body, contentType) {
  const data = formPart(body, contentType, "data");
  if (!data) throw new Error("Upload has no data part");

  const message = fields(data);
  const frames = all(message, 15).map((raw) => {
    const frame = fields(raw);
    const people = all(frame, 2).flatMap((group) =>
      all(fields(group), 1).map((raw) => {
        const person = fields(raw);
        return { id: first(person, 1), x: first(person, 2), y: first(person, 3) };
      }),
    );
    return { time: first(frame, 1), people };
  });

  return { mac: String(first(message, 4, "")), frames };
}

function openTracks(db, toDate) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS walks (
      id INTEGER PRIMARY KEY,
      sensor TEXT NOT NULL,
      day TEXT NOT NULL,
      track INTEGER NOT NULL,
      started INTEGER NOT NULL,
      ended INTEGER NOT NULL,
      points TEXT NOT NULL -- [x, y, x, y, ...]
    );
    CREATE INDEX IF NOT EXISTS walks_day ON walks (sensor, day, started);
    CREATE INDEX IF NOT EXISTS walks_open ON walks (sensor, track, ended);

    -- The newest frame taken from each camera, so resent data is not counted twice.
    CREATE TABLE IF NOT EXISTS walks_seen (sensor TEXT PRIMARY KEY, time INTEGER NOT NULL);
  `);

  const seen = db.prepare("SELECT time FROM walks_seen WHERE sensor = ?");
  const setSeen = db.prepare("INSERT OR REPLACE INTO walks_seen VALUES (?, ?)");
  const findOpen = db.prepare(`SELECT * FROM walks
    WHERE sensor = ? AND track = ? AND ended BETWEEN ? AND ? ORDER BY ended DESC LIMIT 1`);
  const insert = db.prepare(
    "INSERT INTO walks (sensor, day, track, started, ended, points) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const update = db.prepare("UPDATE walks SET ended = ?, points = ? WHERE id = ?");
  const prune = db.prepare("DELETE FROM walks WHERE started < ?");

  function save(sensor, frames) {
    const last = seen.get(sensor)?.time ?? 0;
    const week = 7 * 86400000;
    // Anything much older than the last frame means the camera's clock moved.
    const fresh = frames.filter((f) => f.time > last || last - f.time > week);
    if (!fresh.length) return;

    db.exec("BEGIN");
    try {
      const walks = new Map();
      for (const { time, people } of fresh) {
        for (const { id, x, y } of people) {
          let walk = walks.get(id);
          if (!walk || time - walk.ended > MAX_GAP_MS) {
            if (walk) write(sensor, walk);
            const row = findOpen.get(sensor, id, time - MAX_GAP_MS, time);
            walk = row
              ? { rowId: row.id, track: id, started: row.started, points: JSON.parse(row.points) }
              : { track: id, started: time, points: [] };
            walks.set(id, walk);
          }
          walk.ended = time;
          const p = walk.points;
          if (!p.length || Math.hypot(x - p.at(-2), y - p.at(-1)) >= MIN_STEP) p.push(x, y);
        }
      }
      for (const walk of walks.values()) write(sensor, walk);

      setSeen.run(sensor, fresh.at(-1).time);
      prune.run(Date.now() - KEEP_DAYS * 86400000);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function write(sensor, walk) {
    const points = JSON.stringify(walk.points);
    if (walk.rowId) {
      update.run(walk.ended, points, walk.rowId);
    } else {
      walk.rowId = insert.run(
        sensor, toDate(new Date(walk.started)), walk.track, walk.started, walk.ended, points,
      ).lastInsertRowid;
    }
  }

  // Very short, barely moving detections are left out as likely noise.
  function walksOn(sensor, day, limit = 3000) {
    return db
      .prepare("SELECT started, ended, points FROM walks WHERE sensor = ? AND day = ? ORDER BY started DESC")
      .all(sensor, day)
      .map((row) => ({ ms: row.ended - row.started, points: JSON.parse(row.points) }))
      .filter(({ ms, points }) => {
        const moved = Math.hypot(points.at(-2) - points[0], points.at(-1) - points[1]);
        return ms >= 1000 && moved >= 40;
      })
      .slice(0, limit)
      .map((walk) => walk.points);
  }

  return { save, walksOn };
}

module.exports = { parseUpload, openTracks };
