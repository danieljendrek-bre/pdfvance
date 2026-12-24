const { PDFArray, PDFDocument, PDFInvalidObject, PDFName, PDFNumber, PDFRawStream, degrees } = window.PDFLib;

export async function loadDoc(bytes, password = '') {
  const doc = await PDFDocument.load(bytes, { password, updateMetadata: false });
  // Alte Verzeichnisse geschützter PDFs entfernen, sonst gilt die Datei beim nächsten Öffnen weiter als geschützt
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFInvalidObject && new TextDecoder('latin1').decode(object.data).includes('/XRef')) doc.context.delete(ref);
  }
  return doc;
}

/* ---------- Seiten zusammenstellen ---------- */

// order: Liste aus { source, index, turn }, source: { bytes, password }
export async function arrange(order) {
  const out = await PDFDocument.create();
  const pages = new Map();
  for (const source of new Set(order.map(entry => entry.source))) {
    const doc = await loadDoc(source.bytes, source.password);
    const own = order.filter(entry => entry.source === source);
    const copies = await out.copyPages(doc, own.map(entry => entry.index));
    own.forEach((entry, i) => pages.set(entry, copies[i]));
  }
  for (const entry of order) {
    const page = pages.get(entry);
    page.setRotation(degrees((page.getRotation().angle + entry.turn) % 360));
    out.addPage(page);
  }
  return out.save();
}

/* ---------- Verkleinern ---------- */

function toJpeg(source, width, height, quality) {
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [width, height];
  canvas.getContext('2d').drawImage(source, 0, 0, width, height);
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality)).then(async blob => new Uint8Array(await blob.arrayBuffer()));
}

// PDFs beachten die Drehung in den Fotodaten (APP1) nicht, der Browser schon: Abschnitt unkenntlich machen
function withoutOrientation(jpeg) {
  const copy = jpeg.slice();
  for (let i = 2; copy[i] === 0xff && copy[i + 1] !== 0xda; i += 2 + copy[i + 2] * 256 + copy[i + 3]) {
    if (copy[i + 1] === 0xe1) copy[i + 1] = 0xef;
  }
  return copy;
}

// Nur Farb- und Graubilder im JPEG-Format ohne Sonderregeln, alles andere bleibt unangetastet
function isPlainJpeg(dict) {
  const get = key => dict.lookup(PDFName.of(key));
  if (get('Subtype') !== PDFName.of('Image') || ['Decode', 'Mask', 'ImageMask'].some(get)) return false;
  if (get('SMask')?.dict.has(PDFName.of('Matte'))) return false;
  const filter = get('Filter');
  if ((filter instanceof PDFArray && filter.size() === 1 ? filter.lookup(0) : filter) !== PDFName.of('DCTDecode')) return false;
  const space = get('ColorSpace');
  if (!(space instanceof PDFArray)) return [PDFName.of('DeviceRGB'), PDFName.of('DeviceGray')].includes(space);
  return space.lookup(0) === PDFName.of('ICCBased') && [1, 3].includes(space.lookup(1).dict.lookup(PDFName.of('N')).asNumber());
}

export async function shrinkImages(bytes) {
  const doc = await loadDoc(bytes);
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || !isPlainJpeg(object.dict)) continue;
    const { dict, contents } = object;
    let image;
    try {
      image = await createImageBitmap(new Blob([withoutOrientation(contents)], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' });
    } catch {
      continue; // Bild, das der Browser nicht lesen kann
    }
    if (image.width !== dict.lookup(PDFName.of('Width')).asNumber()) continue;
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const [width, height] = [Math.round(image.width * scale), Math.round(image.height * scale)];
    const jpeg = await toJpeg(image, width, height, .65);
    if (jpeg.length > contents.length * .9) continue;
    dict.set(PDFName.of('Width'), PDFNumber.of(width));
    dict.set(PDFName.of('Height'), PDFNumber.of(height));
    dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
    dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
    dict.delete(PDFName.of('DecodeParms'));
    doc.context.assign(ref, PDFRawStream.of(dict, jpeg));
  }
  return doc.save();
}

// Jede Seite wird ein Bild. draw(n, pixel) liefert Seite n als Canvas samt Größe in Punkt
export async function pagesToImages(count, draw) {
  const out = await PDFDocument.create();
  for (let n = 1; n <= count; n++) {
    const { canvas, width, height } = await draw(n, 1500);
    const image = await out.embedJpg(await toJpeg(canvas, canvas.width, canvas.height, .5));
    out.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
    canvas.width = 0;
  }
  return out.save();
}

/* ---------- Text als Word-Datei ---------- */

// Textstücke einer Seite zu Zeilen zusammensetzen: { text, y, size, right }
async function linesOf(page, Util) {
  const viewport = page.getViewport({ scale: 1 });
  const lines = [];
  for (const { str, transform, width } of (await page.getTextContent()).items) {
    if (!str.trim()) continue;
    const [, , c, d, x, y] = Util.transform(viewport.transform, transform);
    const size = Math.hypot(c, d);
    const line = lines.at(-1);
    if (line && Math.abs(line.y - y) < size / 2 && x >= line.right - size) {
      const gap = x - line.right;
      line.text += (gap > size * 1.5 ? '\t' : gap > size * .15 ? ' ' : '') + str;
      line.right = x + width;
    } else lines.push({ text: str, y, size, right: x + width });
  }
  return lines;
}

function toParagraphs(lines) {
  const edge = Math.max(...lines.map(line => line.right));
  const paragraphs = [];
  lines.forEach((line, i) => {
    const before = lines[i - 1];
    const flows = before && before.right > edge * .85 && Math.abs(line.size - before.size) < 1
      && line.y > before.y && line.y - before.y < line.size * 1.8;
    if (!flows) return paragraphs.push(line.text);
    const hyphen = /\p{L}-$/u.test(paragraphs.at(-1)) && /^\p{Ll}/u.test(line.text);
    paragraphs.push(hyphen ? paragraphs.pop().slice(0, -1) + line.text : `${paragraphs.pop()} ${line.text}`);
  });
  return paragraphs;
}

export async function readText(pdf, Util) {
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) pages.push(toParagraphs(await linesOf(await pdf.getPage(n), Util)));
  return pages;
}

/* ---------- Dateinamen vorschlagen ---------- */

const KINDS = /rechnung|angebot|vertrag|vereinbarung|bescheid|antrag|kündigung|vollmacht|lieferschein|quittung|mahnung|bescheinigung|anmeldung|formular|erklärung|protokoll|zeugnis|einladung|bestätigung/i;
const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];

export function cleanName(text) {
  const clean = text.replace(/[\\/]/g, '-').replace(/[:*?"<>|\p{C}]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.,;-]+$/g, '');
  return clean.length > 60 ? clean.slice(0, 61).replace(/\s+\S*$/, '') : clean;
}

// Daten im Text als JJJJ-MM-TT, Belegdatum vor anderen, Geburtsdaten nie
function datesIn(lines) {
  const found = [];
  for (const { text } of lines) {
    if (/geb(oren|\.|urt)/i.test(text)) continue;
    const score = /datum|, (den )?\d|\bvom\b/i.test(text) ? 0 : 1;
    for (const [, d, m, word, y] of text.matchAll(/(?<![\d.])(\d{1,2})\.\s?(?:(\d{1,2})\.|([a-zä]{3,9}))\s?(\d{4}|\d{2})(?!\d)/gi)) {
      const [year, month, day] = [+y < 100 ? 2000 + +y : +y, word ? MONTHS.indexOf(word.toLowerCase()) + 1 : +m, +d];
      const date = new Date(Date.UTC(year, month - 1, day));
      const real = month > 0 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
      if (real && year >= 1990 && year <= new Date().getFullYear() + 2) found.push({ iso: date.toISOString().slice(0, 10), score });
    }
  }
  return [...new Set(found.sort((a, b) => a.score - b.score).map(({ iso }) => iso))].slice(0, 3);
}

// Vorschläge aus der ersten Seite: Betreff, Art des Dokuments, größte Überschrift
export async function suggest(pdf, Util) {
  const lines = await linesOf(await pdf.getPage(1), Util);
  const subject = lines.map(({ text }) => text.match(/^\s*(?:betreff|betr\.|betrifft)\s*:?\s*(.+)/i)?.[1]).find(Boolean);
  const kind = lines.find(({ text }) => KINDS.test(text) && text.length <= 80)?.text;
  const sizes = lines.map(line => line.size).sort((a, b) => a - b);
  const largest = lines.find(({ size }) => size === sizes.at(-1) && size > sizes[sizes.length >> 1] * 1.15)?.text;
  const names = [subject, kind, largest].filter(Boolean).map(name => cleanName(name.replace(/^\s*(betreff|betr\.|betrifft)\s*:?/i, ''))).filter(name => name.length > 2);
  return { names: [...new Set(names)], dates: datesIn(lines) };
}

const xmlText = text => text.replace(/[^\t\n\r\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
  .replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char])
  .split('\t').map(part => `<w:t xml:space="preserve">${part}</w:t>`).join('<w:tab/>');

export function toDocx(pages) {
  const body = pages.map(paragraphs => paragraphs.map(text => `<w:p><w:r>${xmlText(text)}</w:r></w:p>`).join(''))
    .join('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const office = 'http://schemas.openxmlformats.org';
  return zip({
    '[Content_Types].xml': `${head}<Types xmlns="${office}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `${head}<Relationships xmlns="${office}/package/2006/relationships"><Relationship Id="rId1" Type="${office}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `${head}<w:document xmlns:w="${office}/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

function crc32(data) {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

// ZIP ohne Kompression, mehr braucht eine Word-Datei nicht
function zip(files) {
  const record = (signature, fields) => {
    const view = new DataView(new ArrayBuffer(4 + fields.reduce((sum, [size]) => sum + size, 0)));
    view.setUint32(0, signature, true);
    let at = 4;
    for (const [size, value] of fields) {
      size === 2 ? view.setUint16(at, value, true) : view.setUint32(at, value, true);
      at += size;
    }
    return new Uint8Array(view.buffer);
  };
  const local = [], central = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const [name, data] = [path, text].map(value => new TextEncoder().encode(value));
    // Version, Kennzeichen, Verfahren, Uhrzeit, Datum (1.1.1980), Prüfsumme, Größen, Namenslänge, Zusatzfeld
    const shared = [[2, 20], [2, 0], [2, 0], [2, 0], [2, 33], [4, crc32(data)], [4, data.length], [4, data.length], [2, name.length], [2, 0]];
    const header = record(0x04034b50, shared);
    local.push(header, name, data);
    central.push(record(0x02014b50, [[2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
    offset += header.length + name.length + data.length;
  }
  const count = Object.keys(files).length;
  const size = central.reduce((sum, part) => sum + part.length, 0);
  return new Blob([...local, ...central, record(0x06054b50, [[2, 0], [2, 0], [2, count], [2, count], [4, size], [4, offset], [2, 0]])]);
}
