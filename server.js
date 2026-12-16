const path = require("path");
const express = require("express");
const { XMLParser } = require("fast-xml-parser");

const { openStore, addSampleData } = require("./store");

const PORT = process.env.PORT || 5000;

// --sample shows invented data from a temporary database, kept apart from
// the real counts in data.db.
const SAMPLE = process.argv.includes("--sample");
const store = openStore(SAMPLE ? ":memory:" : path.join(__dirname, "data.db"));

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

  if (size > 10 * 1024) {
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
    for (const report of [].concat(metrics.RTReport ?? [])) {
      for (const zone of [].concat(report.RTObject ?? [])) {
        const result = {
          timestamp: report.Date,
          sensor: metrics.Properties.HostName,
          zone: zone.Name,
          enters: Number(zone.RTCount.TotalEnters),
          exits: Number(zone.RTCount.TotalExits),
        };

        console.log(result);

        if (!SAMPLE) store.record(result);
      }
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error(err);
    res.status(400).send("Invalid data");
  }
});

app.get("/api/dashboard", (req, res) => {
  const date = String(req.query.date || "");

  res.set("Cache-Control", "no-store");
  res.json({
    sample: SAMPLE,
    ...store.dashboard({
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      zone: req.query.zone,
      now: SAMPLE ? sampleNow() : new Date(),
    }),
  });
});

app.use(express.static(path.join(__dirname, "public")));

// The sensor only draws the map while a viewer is registered with it, as its
// own dashboard does. Reusing one id keeps this server a single viewer.
const VIEWER_ID = Date.now();

async function registerMapViewer() {
  const response = await fetch(
    "http://192.168.1.7/restapi/videoStream/Register" +
      `?imageFilename=trafficMapImage.jpg&uuid=${VIEWER_ID}&plink=false`,
    { signal: AbortSignal.timeout(5000) },
  );
  await response.arrayBuffer();
}

app.get("/traffic-map", async (req, res) => {
  try {
    await registerMapViewer();

    const response = await fetch(
      `http://192.168.1.7/trafficMapImage.jpg?bust=${Date.now()}`,
      { signal: AbortSignal.timeout(5000) },
    );

    if (!response.ok) {
      throw new Error(`Sensor returned ${response.status}`);
    }

    const image = Buffer.from(await response.arrayBuffer());

    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "no-store");
    res.send(image);
  } catch (err) {
    console.error(err);
    res.status(502).send("Failed to retrieve traffic map");
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Dashboard: http://localhost:${PORT}`);
  if (SAMPLE) console.log("SAMPLE DATA mode: sensor reports are not saved");
});
