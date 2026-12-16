const express = require("express");
const { XMLParser } = require("fast-xml-parser");

const app = express();

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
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
    const report = metrics.RTReport;
    const zone = report.RTObject;

    const result = {
      timestamp: report.Date,
      sensor: metrics.Properties.HostName,
      zone: zone.Name,
      enters: Number(zone.RTCount.TotalEnters),
      exits: Number(zone.RTCount.TotalExits),
    };

    console.log(result);

    res.status(200).send("OK");
  } catch (err) {
    console.error(err);
    res.status(400).send("Invalid data");
  }
});

app.get("/traffic-map", async (req, res) => {
  try {
    const response = await fetch(
      `http://192.168.1.7/trafficMapImage.jpg?bust=${Date.now()}`,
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

app.listen(5000, "0.0.0.0", () => {
  console.log("Server running on port 5000");
});
