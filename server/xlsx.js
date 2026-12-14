'use strict';

const zlib = require('zlib');

/**
 * Minimal .xlsx reader — enough to load a start-list sheet without pulling in
 * a spreadsheet library. An xlsx file is a ZIP of XML parts; we walk the ZIP
 * central directory, inflate the parts we need (sharedStrings + first sheet),
 * and parse cells with regexes (fine for Excel/LibreOffice/Google exports).
 *
 * Returns rows as arrays of strings indexed by column (A=0, B=1, ...).
 */

function readZipEntries(buf) {
  // End Of Central Directory: signature 0x06054b50, scan from the tail.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a valid xlsx (zip) file');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);

  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.set(name, { method, compSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return {
    read(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      // local header: variable name/extra lengths, data follows
      const lh = entry.localOffset;
      if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error('bad zip local header');
      const nameLen = buf.readUInt16LE(lh + 26);
      const extraLen = buf.readUInt16LE(lh + 28);
      const start = lh + 30 + nameLen + extraLen;
      const data = buf.subarray(start, start + entry.compSize);
      return entry.method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    },
    names: [...entries.keys()],
  };
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function colIndex(ref) {
  // "AB12" -> column index 27
  let n = 0;
  for (const ch of ref) {
    if (ch < 'A' || ch > 'Z') break;
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n - 1;
}

/**
 * Every worksheet in the workbook, in the order the tabs appear, as
 * `[{ name, rows }]`.
 *
 * This reader used to stop at sheet1 and say nothing about the rest. A results
 * workbook that splits its distances across tabs — "5 ק\"מ", "10 ק\"מ" — then
 * imported as a third of the field, with no error and no warning: the sheet it
 * read looked perfectly valid, so nothing anywhere said that two thirds of the
 * runners had been dropped on the floor.
 */
function parseXlsxSheets(buf) {
  const zip = readZipEntries(buf);

  const shared = [];
  const sharedXml = zip.read('xl/sharedStrings.xml');
  if (sharedXml) {
    for (const m of sharedXml.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      // concatenate all <t> runs inside the item (rich text splits them)
      const text = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('');
      shared.push(decodeXmlEntities(text));
    }
  }

  // Tab order and tab names come from the workbook part, which points at each
  // sheet by relationship id; the rels part maps that id to the file. Either
  // may be missing or unreadable in a hand-made file, so fall back to the
  // worksheet files in numeric order, which is the order Excel writes them.
  const files = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
  if (!files.length) throw new Error('xlsx has no worksheet');

  let ordered = null;
  try {
    const wb = zip.read('xl/workbook.xml');
    const rels = zip.read('xl/_rels/workbook.xml.rels');
    if (wb && rels) {
      const target = new Map();
      for (const m of rels.toString('utf8').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
        const id = /Id="([^"]+)"/.exec(m[1]);
        const to = /Target="([^"]+)"/.exec(m[1]);
        if (id && to) target.set(id[1], 'xl/' + to[1].replace(/^\/?xl\//, '').replace(/^\.\//, ''));
      }
      const list = [];
      for (const m of wb.toString('utf8').matchAll(/<sheet\b([^>]*)\/?>/g)) {
        const name = /name="([^"]*)"/.exec(m[1]);
        const rid = /r:id="([^"]+)"/.exec(m[1]);
        const file = rid && target.get(rid[1]);
        if (file && files.includes(file)) {
          list.push({ name: name ? decodeXmlEntities(name[1]) : file, file });
        }
      }
      if (list.length) ordered = list;
    }
  } catch { /* fall back to file order below */ }
  if (!ordered) ordered = files.map((file, i) => ({ name: `Sheet${i + 1}`, file }));

  return ordered.map(({ name, file }) => ({
    name,
    rows: parseSheetRows(zip.read(file).toString('utf8'), shared),
  }));
}

/** The first worksheet's rows. Prefer parseXlsxSheets: a workbook that keeps
 *  part of its data on a later tab loses it here, silently. */
function parseXlsx(buf) {
  return parseXlsxSheets(buf)[0].rows;
}

// Split out so the cell-parsing (the tricky part) can be unit-tested directly.
function parseSheetRows(sheet, shared) {
  const rows = [];
  for (const rowMatch of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    // NOTE: attrs must be non-greedy ([^>]*?), otherwise a self-closing empty
    // cell like <c r="G5" s="15"/> lets the greedy match swallow the trailing
    // "/" — the /> branch then fails and the next cell is eaten, shifting a
    // whole column (e.g. an empty Age cell dropping the Distance beside it).
    for (const c of rowMatch[1].matchAll(
      /<c\s+r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const [, ref, attrs, inner] = c;
      if (!inner) continue;
      const idx = colIndex(ref);
      let value = '';
      const v = inner.match(/<v>([\s\S]*?)<\/v>/);
      const inlineT = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
      if (/t="s"/.test(attrs) && v) value = shared[Number(v[1])] ?? '';
      else if (/t="inlineStr"/.test(attrs) && inlineT) value = decodeXmlEntities(inlineT[1]);
      else if (v) value = decodeXmlEntities(v[1]);
      cells[idx] = String(value).trim();
    }
    if (cells.some((x) => x !== undefined && x !== '')) rows.push(cells);
  }
  return rows;
}

// ---- writer ----------------------------------------------------------------
//
// The smallest workbook Excel, LibreOffice and Google Sheets all open: one
// sheet, strings written inline (no sharedStrings part), numbers as numbers,
// the header row bold. A ZIP of five XML parts, deflated with zlib.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const zlib = require('zlib');
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
function colName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/**
 * rows: arrays of cells; a JS number is written as a number, anything else as
 * text (so a chip id keeps its leading zeros). The first row is the header.
 */
function writeXlsx(rows, sheetName = 'Sheet1') {
  const sheetRows = rows.map((cells, r) => `<row r="${r + 1}">${cells.map((v, c) => {
    const ref = `${colName(c)}${r + 1}`;
    const style = r === 0 ? ' s="1"' : '';
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${style}><v>${v}</v></c>`;
    if (v === null || v === undefined || v === '') return '';
    return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  }).join('')}</row>`).join('');
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + '</Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>' },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS}" xmlns:r="${R}">`
      + `<sheets><sheet name="${xmlEsc(sheetName).slice(0, 31)}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + '</Relationships>' },
    { name: 'xl/styles.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${NS}">`
      + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
      + '</styleSheet>' },
    { name: 'xl/worksheets/sheet1.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS}">`
      + `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
      + `<sheetData>${sheetRows}</sheetData></worksheet>` },
  ]);
}

module.exports = { parseXlsx, parseXlsxSheets, parseSheetRows, writeXlsx };
