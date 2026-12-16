// Draws where people walked under one camera: heat map, paths or direction.
// Positions are measured from the centre of the camera's view.
(() => {
  const canvas = document.getElementById("map");
  const context = canvas.getContext("2d");
  const select = document.getElementById("map-camera");
  const note = document.getElementById("map-note");
  const SCALE = 2; // canvas pixels per position unit
  const toX = (x) => canvas.width / 2 + x * SCALE;
  const toY = (y) => canvas.height / 2 + y * SCALE;
  const COLOUR = "57, 135, 229";

  let mode = "heat";
  let walks = [];
  let date = "";
  let request = 0;

  // Calls back for each small step along a walk, with its direction.
  function steps(points, visit) {
    for (let i = 2; i < points.length; i += 2) {
      const [x1, y1, x2, y2] = points.slice(i - 2, i + 2);
      const pieces = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 4));
      for (let n = 0; n < pieces; n++) {
        const t = n / pieces;
        visit(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, x2 - x1, y2 - y1);
      }
    }
  }

  // Each walk counts once per square, so standing still does not add heat.
  function drawHeat() {
    const size = 10;
    const counts = new Map();
    for (const points of walks) {
      const visited = new Set();
      steps(points, (x, y) => visited.add(`${Math.floor(x / size)},${Math.floor(y / size)}`));
      for (const key of visited) counts.set(key, (counts.get(key) || 0) + 1);
    }
    const max = Math.max(1, ...counts.values());
    for (const [key, n] of counts) {
      const [x, y] = key.split(",").map(Number);
      context.fillStyle = `rgba(${COLOUR}, ${0.15 + 0.85 * (n / max)})`;
      context.fillRect(toX(x * size), toY(y * size), size * SCALE - 1, size * SCALE - 1);
    }
    return `Brighter squares had more walks through them (up to ${max}).`;
  }

  function arrow(x1, y1, x2, y2) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    context.beginPath();
    context.moveTo(x1, y1);
    context.lineTo(x2, y2);
    for (const side of [-0.5, 0.5]) {
      context.moveTo(x2, y2);
      context.lineTo(x2 - 9 * Math.cos(angle + side), y2 - 9 * Math.sin(angle + side));
    }
    context.stroke();
  }

  function drawPaths() {
    const shown = walks.slice(0, 200);
    context.lineWidth = 2;
    context.strokeStyle = `rgba(${COLOUR}, 0.55)`;
    for (const points of shown) {
      context.beginPath();
      context.moveTo(toX(points[0]), toY(points[1]));
      for (let i = 2; i < points.length; i += 2) context.lineTo(toX(points[i]), toY(points[i + 1]));
      context.stroke();
      context.fillStyle = `rgb(${COLOUR})`;
      context.beginPath();
      context.arc(toX(points.at(-2)), toY(points.at(-1)), 4, 0, 7);
      context.fill();
    }
    const latest = shown.length < walks.length ? ` Showing the latest ${shown.length}.` : "";
    return `One line per walk. The dot marks where it ended.${latest}`;
  }

  // In each square, one arrow per direction people went: up, down, left, right.
  function drawDirection() {
    const size = 35;
    const cells = new Map();
    for (const points of walks) {
      const visited = new Set();
      steps(points, (x, y, dx, dy) => {
        const way = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "r" : "l") : dy > 0 ? "d" : "u";
        const cell = `${Math.floor(x / size)},${Math.floor(y / size)},${way}`;
        if (visited.has(cell)) return;
        visited.add(cell);
        const total = cells.get(cell) || { dx: 0, dy: 0, n: 0 };
        const length = Math.hypot(dx, dy) || 1;
        total.dx += dx / length;
        total.dy += dy / length;
        total.n += 1;
        cells.set(cell, total);
      });
    }
    const max = Math.max(1, ...[...cells.values()].map((c) => c.n));
    for (const [key, { dx, dy, n }] of cells) {
      const [cx, cy] = key.split(",").map(Number);
      const length = Math.hypot(dx, dy) || 1;
      const half = (size * SCALE) / 2 - 8;
      const x = toX((cx + 0.5) * size);
      const y = toY((cy + 0.5) * size);
      context.strokeStyle = `rgba(${COLOUR}, ${0.35 + 0.65 * (n / max)})`;
      context.lineWidth = 1.5 + 4 * (n / max);
      arrow(x, y, x + (dx / length) * half, y + (dy / length) * half);
    }
    return "Arrows show which way people moved. Thicker means more walks.";
  }

  function draw() {
    context.clearRect(0, 0, canvas.width, canvas.height);
    let text = "No walks recorded for this day. Track Data must be on in the camera.";
    if (walks.length) {
      const explain = { heat: drawHeat, paths: drawPaths, direction: drawDirection }[mode]();
      text = `${walks.length} walk(s) on ${date}. ${explain}`;
    }
    note.textContent = text;
    canvas.setAttribute("aria-label", text);
  }

  async function load() {
    const mine = ++request;
    const query = new URLSearchParams({ camera: select.value, date });
    try {
      const response = await fetch(`/api/walks?${query}`);
      if (!response.ok) throw new Error(response.status);
      const result = await response.json();
      if (mine !== request) return;
      walks = result.walks;
      draw();
    } catch (err) {
      console.error(err);
      note.textContent = "Can't load the map. Retrying…";
    }
  }

  // Called by the dashboard on every refresh.
  window.updateMap = (data) => {
    const cameras = data.cameras.filter((c) =>
      data.camera ? c.mac === data.camera : c.site === data.site);
    const signature = JSON.stringify(cameras);
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature;
      select.replaceChildren(...cameras.map((c) => new Option(c.name, c.mac)));
    }
    document.getElementById("map-camera-label").hidden = cameras.length < 2;
    date = data.date;
    load();
  };

  select.addEventListener("change", load);
  document.getElementById("map-tabs").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    mode = button.dataset.map;
    for (const other of event.currentTarget.children) {
      other.setAttribute("aria-pressed", String(other === button));
    }
    draw();
  });
})();
