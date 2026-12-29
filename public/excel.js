// Writes a real .xlsx file in the browser: a zip of a few XML files, stored
// uncompressed. Each sheet is { name, rows, total }, the first row being the
// headings; `total` says the last row is a total, to be left out of the filters.
// Numbers stay numbers, null leaves a cell empty, anything else is text.

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const encoder = new TextEncoder();
  const parts = [];
  const index = [];
  let offset = 0;

  // [value, size in bytes] pairs, written little-endian.
  const header = (fields) => {
    const bytes = new Uint8Array(fields.reduce((n, [, size]) => n + size, 0));
    let at = 0;
    for (const [value, size] of fields) {
      for (let i = 0; i < size; i++) bytes[at++] = (value >>> (8 * i)) & 0xff;
    }
    return bytes;
  };

  for (const [path, text] of files) {
    const name = encoder.encode(path);
    const body = encoder.encode(text);
    // version, flags, method, time, date (1 Jan 1980), crc, sizes, name, extra
    const shared = [[20, 2], [0, 2], [0, 2], [0, 2], [33, 2], [crc32(body), 4],
      [body.length, 4], [body.length, 4], [name.length, 2], [0, 2]];
    const local = header([[0x04034b50, 4], ...shared]);
    index.push(header([[0x02014b50, 4], [20, 2], ...shared,
      [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]]), name);
    parts.push(local, name, body);
    offset += local.length + name.length + body.length;
  }

  const size = index.reduce((n, part) => n + part.length, 0);
  const end = header([[0x06054b50, 4], [0, 2], [0, 2],
    [files.length, 2], [files.length, 2], [size, 4], [offset, 4], [0, 2]]);
  return [...parts, ...index, end];
}

const escapeXml = (value) => String(value)
  .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
  .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function sheetXml({ rows, total }) {
  const columns = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, i) => {
    const longest = Math.max(...rows.map((row) => String(row[i] ?? "").length));
    return `<col min="${i + 1}" max="${i + 1}" width="${Math.min(60, longest + 5)}" customWidth="1"/>`;
  });

  const body = rows.map((row, r) => {
    const style = r === 0 ? ' s="1"' : "";
    const cells = row.map((value, c) => {
      const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
      if (value === null || value === undefined) return "";
      if (typeof value === "number") return `<c r="${ref}"${style}><v>${value}</v></c>`;
      return `<c r="${ref}" t="inlineStr"${style}><is><t>${escapeXml(value)}</t></is></c>`;
    });
    return `<row r="${r + 1}">${cells.join("")}</row>`;
  });

  // The headings stay put when scrolling and have filter buttons.
  const last = `${String.fromCharCode(64 + columns)}${Math.max(1, rows.length - (total ? 1 : 0))}`;
  return `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<sheetViews><sheetView workbookViewId="0">`
    + `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>`
    + `</sheetView></sheetViews>`
    + `<cols>${widths.join("")}</cols><sheetData>${body.join("")}</sheetData>`
    + `<autoFilter ref="A1:${last}"/></worksheet>`;
}

function buildXlsx(sheets) {
  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relations = "http://schemas.openxmlformats.org/package/2006/relationships";
  const type = "application/vnd.openxmlformats-officedocument.spreadsheetml";

  const files = [
    ["[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
      + `<Default Extension="xml" ContentType="application/xml"/>`
      + `<Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>`
      + `<Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>`
      + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join("")
      + `</Types>`],
    ["_rels/.rels",
      `<Relationships xmlns="${relations}">`
      + `<Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml",
      `<workbook xmlns="${main}" xmlns:r="${office}"><sheets>`
      + sheets.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")
      + `</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels",
      `<Relationships xmlns="${relations}">`
      + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${office}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
      + `<Relationship Id="rId${sheets.length + 1}" Type="${office}/styles" Target="styles.xml"/></Relationships>`],
    // Style 1 is for the headings: white on grey, as Shopper Value has them.
    ["xl/styles.xml",
      `<styleSheet xmlns="${main}">`
      + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>`
      + `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF7A7A7A"/></patternFill></fill></fills>`
      + `<borders count="1"><border/></borders>`
      + `<cellStyleXfs count="1"><xf/></cellStyleXfs>`
      + `<cellXfs count="2"><xf xfId="0"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1"/></cellXfs>`
      + `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>`
      + `</styleSheet>`],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ];

  return zip(files.map(([path, xml]) => [path, declaration + xml]));
}

function downloadExcel(filename, sheets) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(buildXlsx(sheets), {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }));
  // Store names can hold characters Windows does not allow in a file name.
  link.download = filename.replace(/[\\/:*?"<>|]+/g, "-");
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

if (typeof module !== "undefined") module.exports = { buildXlsx };
