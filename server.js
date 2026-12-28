const path = require("path");
const express = require("express");
const { XMLParser } = require("fast-xml-parser");

const { openStore, addSampleData, InputError } = require("./store");
const { parseUpload } = require("./trackdata");

const PORT = process.env.PORT || 5000;

// --sample shows invented data from a temporary database, kept apart from
// the real counts in data.db.
const SAMPLE = process.argv.includes("--sample");
const DB_FILE = process.env.DB_FILE || path.join(__dirname, "data.db");
const store = openStore(SAMPLE ? ":memory:" : DB_FILE);

// So there is something to see at night, sample mode is never earlier than 18:00.
function sampleNow() {
  const now = new Date();
  if (now.getHours() < 18) now.setHours(18, 0, 0, 0);
  return now;
}
if (SAMPLE) addSampleData(store, sampleNow());

const app = express();

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
});

// Log unusually large requests (normal counting reports are under 1 KB).
// Must come before express.raw() so rejected requests are logged too.
app.use((req, res, next) => {
  const size = Number(req.headers["content-length"] || 0);

  if (size > 10 * 1024 && req.path !== "/track-data") {
    console.log("Large request:", {
      from: req.socket.remoteAddress,
      method: req.method,
      url: req.url,
      contentType: req.headers["content-type"],
      size,
    });
  }

  next();
});

app.use(express.raw({
    type: () => true,
    limit: "10mb"
}));

app.post("/sensor-data", (req, res) => {
  try {
    const xml = req.body.toString();
    const data = parser.parse(xml);

    const metrics = data.RealTimeMetrics;

    // The parser returns an object for a single element and an array for
    // several, so normalise both reports and zones to arrays.
    const readings = [];
    for (const report of [].concat(metrics.RTReport ?? [])) {
      for (const zone of [].concat(report.RTObject ?? [])) {
        readings.push({
          timestamp: report.Date,
          zone: zone.Name,
          enters: Number(zone.RTCount.TotalEnters),
          exits: Number(zone.RTCount.TotalExits),
        });
      }
    }

    const { MacAddress, HostName, IpAddress } = metrics.Properties;
    const camera = { mac: MacAddress, hostname: HostName, ip: IpAddress };
    const counted = !SAMPLE && store.sensorReport(camera, readings);

    console.log(counted ? "Counted:" : "Not counted:", camera.mac, readings);

    res.status(200).send("OK");
  } catch (err) {
    console.error(err);
    res.status(400).send("Invalid data");
  }
});

// The camera's Track Data: where people walked under it. Anything but a 200
// makes the camera send the same data again.
app.post("/track-data", (req, res) => {
  try {
    const { mac, frames } = parseUpload(req.body, req.headers["content-type"]);
    if (!SAMPLE) store.saveWalks(mac, frames);
    res.status(200).send("OK");
  } catch (err) {
    console.error(err);
    res.status(400).send("Invalid data");
  }
});

app.get("/api/walks", (req, res) => {
  const date = String(req.query.date || "");

  res.set("Cache-Control", "no-store");
  res.json({
    walks: store.walks({
      camera: req.query.camera,
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      now: SAMPLE ? sampleNow() : new Date(),
    }),
  });
});

app.get("/api/dashboard", (req, res) => {
  const date = String(req.query.date || "");

  res.set("Cache-Control", "no-store");
  res.json({
    sample: SAMPLE,
    ...store.dashboard({
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      site: req.query.site,
      camera: req.query.camera,
      now: SAMPLE ? sampleNow() : new Date(),
    }),
  });
});

app.get("/api/scorecard", (req, res) => {
  const date = String(req.query.date || "");
  const period = String(req.query.period || "");

  res.set("Cache-Control", "no-store");
  res.json({
    sample: SAMPLE,
    ...store.scorecard({
      period: ["day", "week", "month", "year"].includes(period) ? period : "day",
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      now: SAMPLE ? sampleNow() : new Date(),
    }),
  });
});

app.get("/api/cameras", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ sample: SAMPLE, ...store.cameras() });
});

// Insisting on JSON stops other websites from posting here through your browser.
app.post("/api/cameras", (req, res) => {
  if (!req.is("application/json")) return res.status(415).send("Send JSON");
  try {
    store.saveCamera(JSON.parse(req.body.toString()) ?? {});
    res.sendStatus(204);
  } catch (err) {
    if (err instanceof InputError) return res.status(400).send(err.message);
    console.error(err);
    res.status(400).send("Could not save the camera");
  }
});

app.delete("/api/cameras/:mac", (req, res) => {
  store.removeCamera(req.params.mac);
  res.sendStatus(204);
});

app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Dashboard: http://localhost:${PORT}`);
  if (SAMPLE) console.log("SAMPLE DATA mode: sensor reports are not saved");
});
