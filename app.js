import { arrange, cleanName, loadDoc, pagesToImages, readText, shrinkImages, suggest, toDocx } from './tools.js';

const $ = id => document.getElementById(id);
const libUrl = path => new URL(`lib/${path}`, document.baseURI).href;
const INK = '#14289a';
const mouse = matchMedia('(pointer:fine)').matches;
const ZOOMS = [...(mouse ? [.6] : []), 1, 1.5, 2, 3];
const TAP = mouse ? 'anklicken' : 'antippen';

const pdfjsReady = import(libUrl('pdf.js')).then(lib => {
  lib.GlobalWorkerOptions.workerSrc = libUrl('pdf.worker.js');
  return lib;
});
pdfjsReady.catch(() => {}); // Fehler wird beim Öffnen gemeldet
const downloadsReady = window.claude?.use('downloads');

let bytes, fileName, pdf;
let password = '';   // öffnet bytes
let protection = ''; // Passwort für gespeicherte PDFs
let label = null;    // gewählter Dateiname: { name, date }
let views = [];      // je Seite: { page, size, el, canvas, task }
// Unterschrift, Text oder Häkchen: { label, img, ratio, anchor, pt?, hint, edit? }, platziert zusätzlich { view, el, x, y, w } als Anteil der Seite
let items = [];
let pending = null;  // noch nicht platziert
let changed = false; // aus Fotos entstanden oder umgebaut, darf auch ohne Eintrag gespeichert werden
let zoom;

/* ---------- PDF öffnen und anzeigen ---------- */

const say = text => { $($('editor').hidden ? 'startMsg' : 'msg').textContent = text; };

const observer = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    const view = views.find(v => v.el === target);
    if (!view) continue;
    view.visible = isIntersecting;
    isIntersecting ? render(view) : release(view);
  }
}, { root: $('stage'), rootMargin: '100% 0px' });

// Datei lesen, bei geschützten PDFs nach dem Passwort fragen. null = abgebrochen
async function read(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  const { getDocument } = await pdfjsReady;
  for (let key = '', title = 'Dieses PDF ist geschützt'; ; title = 'Das Passwort stimmt nicht') {
    try {
      const doc = await getDocument({ data: data.slice(), password: key || undefined, wasmUrl: libUrl('wasm/') }).promise;
      return { bytes: data, password: key, pdf: doc };
    } catch (error) {
      if (error.name !== 'PasswordException') throw error;
      key = await askPassword(title, `Gib das Passwort für ${file.name} ein.`);
      if (!key) return null;
    }
  }
}

// title wird bei falschem Passwort angepasst. null = abgebrochen
function askPassword(title, hint, value = '') {
  const box = $('pwBox');
  $('pwTitle').textContent = title;
  $('pwHint').textContent = hint;
  $('pw').value = value;
  box.returnValue = '';
  box.showModal();
  $('pw').focus();
  return new Promise(resolve => { box.onclose = () => resolve(box.returnValue === 'ok' ? $('pw').value : null); });
}

async function openFile(file, isChanged = false) {
  if (!file) return;
  say('PDF wird geöffnet …');
  try {
    const source = await read(file);
    if (!source) return say('');
    const pages = await pagesOf(source.pdf);
    views.forEach(release);
    pdf?.destroy();
    ({ bytes, password, pdf } = source);
    [fileName, protection, changed, label] = [file.name, password, isChanged, null];
    show(pages);
  } catch (error) {
    console.error(error);
    say(openError(error));
  }
}

const openError = error => error.name === 'InvalidPDFException' ? 'Diese Datei ist kein lesbares PDF.'
  : 'Das PDF ließ sich nicht öffnen. Lade die Seite neu und versuch es noch einmal.';

const pagesOf = doc => Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));

function show(pages) {
  observer.disconnect();
  items = [];
  zoom = ZOOMS.indexOf(1);
  setPending(null);
  $('start').hidden = true;
  $('editor').hidden = false;
  $('name').textContent = fileName;
  $('count').textContent = pages.length === 1 ? '1 Seite' : `${pages.length} Seiten`;
  views = pages.map((page, i) => {
    const size = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.style.aspectRatio = `${size.width}/${size.height}`;
    el.setAttribute('aria-label', `Seite ${i + 1} von ${pages.length}`);
    return { page, size, el };
  });
  $('pages').replaceChildren(...views.map(v => v.el));
  layout();
  $('stage').scrollTo(0, 0);
  views.forEach(v => observer.observe(v.el));
  updateButtons();
  const signed = new TextDecoder('latin1').decode(bytes).includes('/ByteRange');
  say(signed ? 'Achtung: Dieses PDF ist schon digital signiert. Speichern macht diese Signatur ungültig.' : '');
}

function layout() {
  const stage = $('stage');
  const mid = (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight;
  $('pages').style.setProperty('--w', Math.min(stage.clientWidth - 32, 860));
  $('pages').style.setProperty('--z', ZOOMS[zoom]);
  stage.scrollTop = mid * stage.scrollHeight - stage.clientHeight / 2;
  stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
  $('out').disabled = zoom === 0;
  $('in').disabled = zoom === ZOOMS.length - 1;
  views.filter(v => v.visible).forEach(render);
}

async function render(view) {
  view.task?.cancel();
  const width = Math.min(view.el.clientWidth * devicePixelRatio, 2400);
  const viewport = view.page.getViewport({ scale: width / view.size.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const task = view.task = view.page.render({ canvas, viewport });
  try {
    await task.promise;
  } catch (error) {
    if (error.name !== 'RenderingCancelledException') console.error(error);
    return;
  }
  if (view.task !== task) return;
  view.canvas?.remove();
  view.canvas = canvas;
  view.el.prepend(canvas);
}

function release(view) {
  view.task?.cancel();
  view.canvas?.remove();
  view.task = view.canvas = null;
}

/* ---------- Unterschrift zeichnen ---------- */

const pad = $('pad');
const pen = pad.getContext('2d');
let strokes = [];

function trace(ctx, stroke) {
  const [first, ...rest] = stroke;
  ctx.beginPath();
  ctx.moveTo(...first);
  rest.forEach(([x, y], i) => {
    const [nx, ny] = rest[i + 1] ?? [x, y];
    ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
  });
  if (!rest.length) ctx.lineTo(...first);
  ctx.stroke();
}

function prepare(ctx, scale) {
  ctx.scale(scale, scale);
  Object.assign(ctx, { lineWidth: 4, lineCap: 'round', lineJoin: 'round', strokeStyle: INK });
}

function drawPad() {
  const { clientWidth: w, clientHeight: h } = pad;
  pad.width = w * devicePixelRatio;
  pad.height = h * devicePixelRatio;
  prepare(pen, devicePixelRatio);
  pen.fillStyle = '#ff6a00';
  pen.fillRect(w * .06, h * .72, w * .88, 1);
  strokes.forEach(s => trace(pen, s));
  $('padOk').disabled = !strokes.length;
}

function openPad() {
  strokes = [];
  $('padBox').showModal();
  drawPad();
}

pad.onpointerdown = e => {
  if (!e.isPrimary) return;
  pad.setPointerCapture(e.pointerId);
  strokes.push([[e.offsetX, e.offsetY]]);
  drawPad();
};
pad.onpointermove = e => {
  if (!e.isPrimary || !pad.hasPointerCapture(e.pointerId)) return;
  const box = pad.getBoundingClientRect();
  const events = e.getCoalescedEvents?.() ?? [];
  for (const p of events.length ? events : [e]) strokes.at(-1).push([p.clientX - box.left, p.clientY - box.top]);
  drawPad();
};

function finishPad() {
  const points = strokes.flat();
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const left = Math.min(...xs) - 3, top = Math.min(...ys) - 3;
  const w = Math.max(...xs) + 3 - left, h = Math.max(...ys) + 3 - top;
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(w * 4);
  canvas.height = Math.ceil(h * 4);
  const ctx = canvas.getContext('2d');
  prepare(ctx, 4);
  ctx.translate(-left, -top);
  strokes.forEach(s => trace(ctx, s));
  $('padBox').close();
  setPending({
    label: 'die Unterschrift', img: canvas.toDataURL(), ratio: h / w, anchor: [.5, 1],
    hint: 'Ziehen zum Verschieben, am orangen Punkt die Größe ändern.',
  });
}

/* ---------- Text, Datum und Häkchen ---------- */

let editing = null;  // Text, der gerade geändert wird

const today = () => new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

// Text als Bild: läuft damit durch denselben Weg wie eine Unterschrift und kann jedes Zeichen
function textItem(text) {
  const size = 48, lineHeight = 60, font = `${size}px Arial, Roboto, sans-serif`;
  const lines = text.split('\n');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = font;
  canvas.width = Math.ceil(Math.max(...lines.map(line => ctx.measureText(line).width))) + 8;
  canvas.height = lines.length * lineHeight;
  Object.assign(ctx, { font, fillStyle: '#111' });
  lines.forEach((line, i) => ctx.fillText(line, 4, i * lineHeight + size));
  return {
    label: 'den Text', text, img: canvas.toDataURL(), ratio: canvas.height / canvas.width, anchor: [0, 1],
    pt: canvas.width / size * 12, // Breite auf der Seite bei Schriftgröße 12
    hint: 'Ziehen zum Verschieben, noch einmal ' + TAP + ' zum Ändern.', edit: openText,
  };
}

function openText(item = null) {
  editing = item;
  $('textTitle').textContent = item ? 'Text ändern' : 'Text einfügen';
  $('text').value = item?.text ?? '';
  $('textOk').disabled = !item;
  $('textBox').showModal();
  $('text').focus();
}

function finishText() {
  const item = textItem($('text').value.trim());
  $('textBox').close();
  editing ? replace(editing, item) : setPending(item);
}

function markItem(cross = false) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const ctx = canvas.getContext('2d');
  Object.assign(ctx, { lineWidth: 11, lineCap: 'round', lineJoin: 'round', strokeStyle: '#111' });
  ctx.stroke(new Path2D(cross ? 'M14 14L82 82M82 14L14 82' : 'M12 52L38 80L84 16'));
  return {
    label: 'das Häkchen', img: canvas.toDataURL(), ratio: 1, anchor: [.5, .5], pt: 13,
    hint: `Noch einmal ${TAP} macht ein ${cross ? 'Häkchen' : 'Kreuz'} daraus.`,
    edit: item => replace(item, markItem(!cross)),
  };
}

function replace(item, content) {
  const w = content.pt * item.w / item.pt;
  Object.assign(item, content, { w });
  item.el.firstChild.src = content.img;
  position(item);
  say(item.hint);
}

/* ---------- Papier fotografieren ---------- */

const scan = $('scan');
const MARGIN = 20;
let photo = null;    // aktuelles Foto als Canvas
let corners = [];    // Ecken des Blatts im Foto: oben links, oben rechts, unten rechts, unten links (Anteile)
let scans = [];      // fertige Seiten: { jpg, width, height }

async function openPhoto(file) {
  if (!file) return;
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    return say('Dieses Foto ließ sich nicht öffnen.');
  }
  const scale = Math.min(1, 2600 / Math.max(image.width, image.height));
  photo = document.createElement('canvas');
  photo.width = image.width * scale;
  photo.height = image.height * scale;
  photo.getContext('2d').drawImage(image, 0, 0, photo.width, photo.height);
  corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  if (!$('scanBox').open) {
    scans = [];
    $('scanBox').showModal();
  }
  drawScan();
}

// Lage des Fotos auf der Zeichenfläche
function photoBox() {
  const scale = Math.min((scan.clientWidth - 2 * MARGIN) / photo.width, (scan.clientHeight - 2 * MARGIN) / photo.height);
  const [w, h] = [photo.width * scale, photo.height * scale];
  return { x: (scan.clientWidth - w) / 2, y: (scan.clientHeight - h) / 2, w, h };
}

function drawScan() {
  scan.width = scan.clientWidth * devicePixelRatio;
  scan.height = scan.clientHeight * devicePixelRatio;
  $('scanTurn').hidden = !photo;
  $('scanTitle').textContent = photo ? 'Ecken aufs Blatt ziehen' : scans.length === 1 ? '1 Seite fertig' : `${scans.length} Seiten fertig`;
  if (!photo) return;
  const ctx = scan.getContext('2d');
  const box = photoBox();
  ctx.scale(devicePixelRatio, devicePixelRatio);
  ctx.drawImage(photo, box.x, box.y, box.w, box.h);
  const points = corners.map(([x, y]) => [box.x + x * box.w, box.y + y * box.h]);
  Object.assign(ctx, { strokeStyle: '#ff6a00', fillStyle: '#ff6a0055', lineWidth: 2 });
  ctx.beginPath();
  points.forEach(p => ctx.lineTo(...p));
  ctx.closePath();
  ctx.stroke();
  for (const [x, y] of points) {
    ctx.beginPath();
    ctx.arc(x, y, 13, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }
}

scan.onpointerdown = start => {
  if (!photo || !start.isPrimary) return;
  const box = photoBox();
  const distance = ([x, y]) => Math.hypot(box.x + x * box.w - start.offsetX, box.y + y * box.h - start.offsetY);
  const nearest = corners.reduce((best, c, i) => distance(c) < distance(corners[best]) ? i : best, 0);
  const [x, y] = corners[nearest];
  scan.setPointerCapture(start.pointerId);
  scan.onpointermove = e => {
    corners[nearest] = [clamp(x + (e.clientX - start.clientX) / box.w, 1), clamp(y + (e.clientY - start.clientY) / box.h, 1)];
    drawScan();
  };
  scan.onlostpointercapture = () => { scan.onpointermove = null; };
};

function turnPhoto() {
  const turned = document.createElement('canvas');
  [turned.width, turned.height] = [photo.height, photo.width];
  const ctx = turned.getContext('2d');
  ctx.translate(turned.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(photo, 0, 0);
  photo = turned;
  const [tl, tr, br, bl] = corners.map(([x, y]) => [1 - y, x]);
  corners = [bl, tl, tr, br];
  drawScan();
}

// Schräg fotografiertes Blatt auf ein gerades Rechteck ziehen
function flatten() {
  const { width: sw, height: sh } = photo;
  const [p0, p1, p2, p3] = corners.map(([x, y]) => [x * (sw - 1), y * (sh - 1)]);
  const side = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let width = Math.max(1, Math.round(Math.max(side(p0, p1), side(p3, p2))));
  let height = Math.max(1, Math.round(Math.max(side(p0, p3), side(p1, p2))));
  // Schräge Fotos verzerren das Seitenverhältnis: zugeschnittene Blätter, die etwa A4 sind, werden genau A4
  const cropped = corners.some(corner => corner.some(value => value % 1));
  if (cropped && Math.abs(Math.max(width, height) / Math.min(width, height) / Math.SQRT2 - 1) < .15) {
    if (width < height) height = Math.round(width * Math.SQRT2);
    else width = Math.round(height * Math.SQRT2);
  }

  // Projektive Abbildung vom Einheitsquadrat auf die vier Ecken
  const [dx1, dy1] = [p1[0] - p2[0], p1[1] - p2[1]];
  const [dx2, dy2] = [p3[0] - p2[0], p3[1] - p2[1]];
  const [sx, sy] = [p0[0] - p1[0] + p2[0] - p3[0], p0[1] - p1[1] + p2[1] - p3[1]];
  const det = dx1 * dy2 - dx2 * dy1 || 1;
  const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
  const a = p1[0] - p0[0] + g * p1[0], b = p3[0] - p0[0] + h * p3[0];
  const d = p1[1] - p0[1] + g * p1[1], e = p3[1] - p0[1] + h * p3[1];

  const source = photo.getContext('2d').getImageData(0, 0, sw, sh).data;
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [width, height];
  const ctx = canvas.getContext('2d');
  const target = ctx.createImageData(width, height);
  for (let row = 0, out = 0; row < height; row++) {
    const v = row / height;
    for (let col = 0; col < width; col++, out += 4) {
      const u = col / width, q = g * u + h * v + 1;
      const x = clamp((a * u + b * v + p0[0]) / q, sw - 1.001), y = clamp((d * u + e * v + p0[1]) / q, sh - 1.001);
      const left = x | 0, top = y | 0, fx = x - left, fy = y - top;
      const i = (top * sw + left) * 4, below = i + sw * 4;
      for (let c = 0; c < 3; c++) {
        target.data[out + c] = (source[i + c] * (1 - fx) + source[i + 4 + c] * fx) * (1 - fy)
          + (source[below + c] * (1 - fx) + source[below + 4 + c] * fx) * fy;
      }
      target.data[out + 3] = 255;
    }
  }
  ctx.putImageData(target, 0, 0);
  return { jpg: canvas.toDataURL('image/jpeg', .85), width, height };
}

function keepPhoto() {
  if (photo) scans.push(flatten());
  photo = null;
  drawScan();
}

async function finishScan() {
  keepPhoto();
  const doc = await window.PDFLib.PDFDocument.create();
  for (const { jpg, width, height } of scans) {
    const scale = 841.89 / Math.max(width, height); // lange Seite wie A4
    const size = { width: width * scale, height: height * scale };
    doc.addPage([size.width, size.height]).drawImage(await doc.embedJpg(jpg), { x: 0, y: 0, ...size });
  }
  $('scanBox').close();
  openFile(new File([await doc.save()], 'Foto.pdf'), true);
}

/* ---------- Seiten ordnen und verbinden ---------- */

let entries = [];    // Seiten in neuer Reihenfolge: { source, index, page, turn, el, on }
let pagesName;

async function openPages() {
  const file = await buildPdf(); // Einträge sind damit fester Teil der Seiten
  pagesName = file.name;
  entries = [];
  $('thumbs').replaceChildren();
  $('pagesBox').showModal();
  await addPages(file);
}

async function addPages(file) {
  const source = await read(file);
  if (!source) return;
  const added = (await pagesOf(source.pdf)).map((page, index) => {
    const entry = { source, index, page, turn: 0, on: false, el: document.createElement('button') };
    entry.el.innerHTML = '<i><canvas></canvas></i><span></span>';
    entry.el.onclick = () => { entry.on = !entry.on; drawPages(); };
    return entry;
  });
  entries.push(...added);
  drawPages();
  for (const { page, el } of added) {
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 260 / Math.max(width, height) });
    const canvas = el.querySelector('canvas');
    [canvas.width, canvas.height] = [viewport.width, viewport.height];
    await page.render({ canvas, viewport }).promise;
  }
}

function drawPages() {
  const chosen = entries.filter(entry => entry.on).length;
  $('pagesTitle').textContent = chosen ? `${chosen} von ${entries.length} gewählt` : `Seiten ${TAP}`;
  $('thumbs').replaceChildren(...entries.map(({ el, turn, on }, i) => {
    el.setAttribute('aria-pressed', on);
    el.setAttribute('aria-label', `Seite ${i + 1}`);
    el.querySelector('canvas').style.rotate = `${turn}deg`;
    el.querySelector('span').textContent = i + 1;
    return el;
  }));
  for (const id of ['pageBack', 'pageOn', 'pageTurn', 'pageDrop', 'pageSave']) $(id).disabled = !chosen;
  $('pagesOk').disabled = !entries.length;
}

function movePages(step) {
  const list = step < 0 ? entries : entries.toReversed();
  for (let i = 1; i < list.length; i++) {
    if (list[i].on && !list[i - 1].on) [list[i - 1], list[i]] = [list[i], list[i - 1]];
  }
  entries = step < 0 ? list : list.toReversed();
  drawPages();
  entries.find(entry => entry.on).el.scrollIntoView({ block: 'nearest' });
}

const pdfFile = (data, name) => new File([data], name, { type: 'application/pdf' });

// Umgebautes PDF übernehmen, der Passwortschutz bleibt bestehen
async function reopen(data, name, message) {
  const keep = [protection, label];
  await openFile(pdfFile(data, name), true);
  [protection, label] = keep;
  say(message);
}

async function shrink(job) {
  const file = await buildPdf();
  const data = await job(file);
  const size = value => value < 1e6 ? `${Math.ceil(value / 1e3)} KB` : `${(value / 1e6).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`;
  if (data.length > bytes.length * .95) return say('Kleiner geht es so nicht. Das PDF ist unverändert.');
  await reopen(data, file.name, `Verkleinert von ${size(bytes.length)} auf ${size(data.length)}.`);
}

async function exportWord() {
  const pages = await readText(pdf, (await pdfjsReady).Util);
  if (!pages.flat().length) return say('Kein Text gefunden. Scans und Fotos sind nur Bilder.');
  const name = fileName.replace(/\.pdf$/i, '') + '.docx';
  await download(new File([toDocx(pages)], name, { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
  say(`Gespeichert als ${name}`);
}

async function setPassword() {
  const value = await askPassword(protection ? 'Passwort ändern' : 'Passwort festlegen',
    `Es gilt beim Speichern und Teilen. Vergisst du es, bleibt das PDF zu.${protection ? ' Leer lassen entfernt den Schutz.' : ''}`, protection);
  if (value === null || value === protection) return;
  protection = value;
  changed = true;
  updateButtons();
  say(value ? 'Passwort gesetzt. Es gilt, sobald du speicherst oder teilst.' : 'Passwortschutz entfernt.');
}

/* ---------- Platzieren ---------- */

function setPending(item) {
  pending = item;
  $('stage').classList.toggle('placing', !!item);
  if (item) select(null);
  updateButtons();
  say(item ? `${mouse ? 'Klicke' : 'Tippe'} auf die Stelle für ${item.label}.` : '');
}

function updateButtons() {
  const ready = !pending && (items.length > 0 || changed);
  $('tools').hidden = !!pending;
  $('cancel').hidden = !pending;
  $('finish').hidden = !ready;
  $('sign').classList.toggle('main', !ready);
}

const heightOf = s => s.w * s.ratio * s.view.size.width / s.view.size.height;
const clamp = (value, max) => Math.max(0, Math.min(value, max));

function position(s) {
  s.w = Math.min(Math.max(s.w, .01), 1, s.w / heightOf(s));
  s.x = clamp(s.x, 1 - s.w);
  s.y = clamp(s.y, 1 - heightOf(s));
  Object.assign(s.el.style, {
    left: `${s.x * 100}%`, top: `${s.y * 100}%`, width: `${s.w * 100}%`, height: `${heightOf(s) * 100}%`,
  });
}

function select(item) {
  items.forEach(s => s.el.classList.toggle('on', s === item));
  item?.el.focus({ preventScroll: true });
}

function place(view, x, y) {
  const s = { ...pending, view, el: document.createElement('div') };
  // Ohne feste Breite (Unterschrift): höchstens 35 % der Breite und 9 % der Höhe
  s.w = s.pt ? Math.min(s.pt / view.size.width, 1) : Math.min(.35, .09 * view.size.height / view.size.width / s.ratio);
  s.x = x - s.w * s.anchor[0];
  s.y = y - heightOf(s) * s.anchor[1];
  s.el.className = 'sig';
  s.el.tabIndex = 0;
  s.el.setAttribute('aria-label', 'Eintrag, mit Pfeiltasten verschieben');
  s.el.innerHTML = '<img alt=""><i></i><button class="del" aria-label="Löschen"></button><button class="size" aria-label="Größe ändern"></button>';
  s.el.firstChild.src = s.img;
  s.el.querySelector('.del').onclick = e => { if (s.part === 'del' || !e.detail) remove(s); };
  s.el.onclick = e => {
    if (pending) return; // Tipp gilt der Seite darunter
    e.stopPropagation();
    if (!items.includes(s)) return;
    const again = s.el.classList.contains('on') && !s.dragged;
    select(s);
    if (again) s.edit?.(s);
  };
  s.el.onpointerdown = e => drag(s, e);
  s.el.onkeydown = e => {
    if (e.target !== s.el) return;
    if (e.key === 'Delete' || e.key === 'Backspace') return remove(s);
    if (e.key === 'Enter') { e.preventDefault(); return s.edit?.(s); }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step) return;
    e.preventDefault();
    s.x += step[0] * .005;
    s.y += step[1] * .005;
    position(s);
  };
  view.el.append(s.el);
  items.push(s);
  position(s);
  setPending(null);
  select(s);
  say(s.hint);
}

function remove(item) {
  item.el.remove();
  items = items.filter(s => s !== item);
  updateButtons();
  say('');
}

function drag(s, start) {
  s.dragged = false;
  // Chrome lenkt ungenaue Fingertipps auf den nächsten Knopf um. Es zählt, wo der Finger wirklich war.
  s.part = [...s.el.querySelectorAll('button')].find(button => {
    const { left, right, top, bottom } = button.getBoundingClientRect();
    return start.clientX >= left && start.clientX <= right && start.clientY >= top && start.clientY <= bottom;
  })?.className;
  if (!start.isPrimary || !s.el.classList.contains('on') || s.part === 'del') return;
  const { x, y, w } = s;
  const box = s.view.el.getBoundingClientRect();
  s.el.setPointerCapture(start.pointerId);
  s.el.onpointermove = e => {
    const dx = (e.clientX - start.clientX) / box.width;
    const dy = (e.clientY - start.clientY) / box.height;
    s.dragged ||= Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) > 6;
    if (s.part === 'size') s.w = Math.min(w + dx, 1 - x);
    else [s.x, s.y] = [x + dx, y + dy];
    position(s);
  };
  s.el.onlostpointercapture = () => { s.el.onpointermove = null; };
}

/* ---------- Speichern, teilen, drucken ---------- */

async function buildPdf() {
  const { radians } = window.PDFLib;
  const doc = await loadDoc(bytes, password);
  for (const s of items) {
    const { width, height } = s.view.size;
    const bottom = (s.y + heightOf(s)) * height;
    // Zwei Eckpunkte in PDF-Koordinaten umrechnen: so stimmen auch gedrehte und beschnittene Seiten
    const [x, y] = s.view.size.convertToPdfPoint(s.x * width, bottom);
    const [x2, y2] = s.view.size.convertToPdfPoint((s.x + s.w) * width, bottom);
    const w = Math.hypot(x2 - x, y2 - y);
    doc.getPage(s.view.page.pageNumber - 1).drawImage(await doc.embedPng(s.img), {
      x, y, width: w, height: w * s.ratio, rotate: radians(Math.atan2(y2 - y, x2 - x)),
    });
  }
  const suffix = items.some(s => s.label === 'die Unterschrift') ? '_unterschrieben' : items.length ? '_ausgefüllt' : '';
  const name = fileName.replace(/\.pdf$/i, '');
  return pdfFile(await doc.save(), `${name}${name.endsWith(suffix) ? '' : suffix}.pdf`);
}

async function protect(file) {
  if (!protection) return file;
  const data = await file.arrayBuffer();
  const lock = doc => doc.encrypt({ userPassword: protection, ownerPassword: protection });
  let doc = await loadDoc(data);
  try {
    lock(doc);
  } catch { // Archivformat PDF/A erlaubt keinen Schutz: Seiten in ein normales PDF übernehmen
    const source = { bytes: data, password: '' };
    doc = await loadDoc(await arrange(doc.getPageIndices().map(index => ({ source, index, turn: 0 }))));
    lock(doc);
  }
  return pdfFile(await doc.save(), file.name);
}

async function download(data) {
  if (window.claude) {
    const downloads = await downloadsReady;
    if (!downloads) throw { code: 'unavailable' };
    return downloads.save({ filename: data.name, data });
  }
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(data), download: data.name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// upright: Querformat hochkant drehen, damit es das Blatt füllt
async function drawPage(doc, n, pixels, upright = false) {
  const page = await doc.getPage(n);
  const { width, height } = page.getViewport({ scale: 1 });
  const rotation = page.rotate + (upright && width > height ? 90 : 0);
  const viewport = page.getViewport({ scale: pixels / Math.max(width, height), rotation });
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [viewport.width, viewport.height];
  await page.render({ canvas, viewport, intent: 'print' }).promise;
  return { canvas, width, height };
}

// Chrome auf Android druckt nur die Seite selbst, kein eingebettetes PDF: daher jede Seite als Bild
async function print(file) {
  const { getDocument } = await pdfjsReady;
  const loading = getDocument({ data: await file.arrayBuffer(), wasmUrl: libUrl('wasm/') });
  const doc = await loading.promise;
  const images = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const { canvas } = await drawPage(doc, n, 2200, true); // rund 190 dpi auf A4
    const image = new Image();
    image.src = canvas.toDataURL('image/jpeg', .9);
    await image.decode();
    images.push(image);
    canvas.width = 0;
  }
  loading.destroy();
  $('paper').replaceChildren(...images);
  window.print();
}

const SAVE_ERRORS = {
  declined: 'Nicht gespeichert. Wähle noch einmal Speichern und bestätige.',
  rate_limited: 'Gerade nicht möglich. Warte kurz und versuch es noch einmal.',
  too_large: 'Nicht gespeichert: Das PDF ist zu groß.',
  host_unavailable: 'Diese App kann keine Dateien speichern. Öffne den Link im Browser, zum Beispiel in Chrome.',
  unavailable: 'Speichern geht in dieser Ansicht nicht. Öffne den Link im Browser und melde dich bei Claude an.',
};

const isoDate = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

// Vorschläge als Knöpfe, die ein Feld füllen: [Wert, Beschriftung]
function showIdeas(id, field, ideas) {
  $(id).replaceChildren(...ideas.map(([value, text]) => {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: text, value });
    button.onclick = () => { field.value = value; drawName(); };
    return button;
  }));
}

function drawName() {
  const name = cleanName($('docName').value);
  for (const [id, field] of [['nameIdeas', $('docName')], ['dateIdeas', $('docDate')]]) {
    for (const button of $(id).children) button.setAttribute('aria-pressed', button.value === field.value);
  }
  $('nameOk').disabled = !name;
  return $('nameResult').textContent = `${[$('docDate').value, name].filter(Boolean).join('_')}.pdf`;
}

// Name und Datum wählen, vorbelegt aus dem Inhalt. null = abgebrochen
async function askName(draft, verb) {
  const [, oldDate = '', old] = draft.replace(/\.pdf$/i, '').match(/^(\d{4}-\d\d-\d\d)?[ _]*(.*)$/);
  const ending = old.match(/_(unterschrieben|ausgefüllt)$/)?.[0] ?? '';
  const { names, dates } = await suggest(pdf, (await pdfjsReady).Util);
  const nameIdeas = [...new Set([...names.map(name => name + ending), old])].filter(Boolean);
  const readable = iso => iso.split('-').reverse().join('.');
  const dateIdeas = dates.filter(iso => iso !== oldDate).map(iso => [iso, `${readable(iso)} im Dokument`]);
  if (oldDate) dateIdeas.unshift([oldDate, `${readable(oldDate)} bisher`]);
  showIdeas('nameIdeas', $('docName'), nameIdeas.length > 1 ? nameIdeas.map(name => [name, name]) : []);
  showIdeas('dateIdeas', $('docDate'), [...dateIdeas, [isoDate(), 'Heute'], ['', 'Ohne Datum']]);
  $('docName').value = label?.name ?? (oldDate ? old : nameIdeas[0]) ?? '';
  $('docDate').value = label?.date ?? dateIdeas[0]?.[0] ?? isoDate();
  $('nameOk').textContent = verb;
  drawName();
  const box = $('nameBox');
  box.returnValue = '';
  box.showModal();
  $('nameOk').focus({ preventScroll: true });
  await new Promise(resolve => { box.onclose = resolve; });
  if (box.returnValue !== 'ok') return null;
  label = { name: $('docName').value, date: $('docDate').value };
  return drawName();
}

const finish = (verb, send, done) => run(async () => {
  const draft = await buildPdf();
  const name = await askName(draft.name, verb);
  if (!name) return say('');
  const file = pdfFile(draft, name);
  await send(file);
  select(null);
  say(done(file.name));
});

async function run(job) {
  $('dock').inert = true;
  say('Einen Moment …');
  try {
    await job();
  } catch (error) {
    if (error.name !== 'AbortError') console.error(error);
    say(error.name === 'AbortError' ? '' // Teilen vom Nutzer abgebrochen
      : error.name === 'NotAllowedError' ? 'Teilen hat nicht geklappt. Speichere das PDF und teile es aus den Downloads.'
      : SAVE_ERRORS[error.code] ?? 'Das hat nicht geklappt. Dieses PDF lässt sich hier nicht bearbeiten.');
  }
  $('dock').inert = false;
}

/* ---------- Bedienung ---------- */

const pick = () => { $('file').value = ''; $('file').click(); };
$('open').onclick = $('other').onclick = pick;
const openAny = file => file?.type.startsWith('image/') ? openPhoto(file) : openFile(file);
$('file').onchange = e => openAny(e.target.files[0]);
document.ondragover = e => { e.preventDefault(); $('start').classList.add('drop'); };
document.ondragleave = () => $('start').classList.remove('drop');
document.ondrop = e => { e.preventDefault(); $('start').classList.remove('drop'); openAny(e.dataTransfer.files[0]); };
// Vom Gerät aus mit PDFVance geöffnet (PC: Doppelklick, Handy: Android-App)
window.launchQueue?.setConsumer(async ({ files }) => { if (files?.length) openFile(await files[0].getFile()); });

$('in').onclick = () => { zoom++; layout(); };
$('out').onclick = () => { zoom--; layout(); };
$('sign').onclick = openPad;
$('addText').onclick = () => openText();
$('addDate').onclick = () => setPending(textItem(today()));
$('addMark').onclick = () => setPending(markItem());
$('cancel').onclick = () => setPending(null);
$('save').onclick = () => finish('Speichern', async file => download(await protect(file)), name => `Gespeichert als ${name}`);
$('share').onclick = () => finish('Teilen', async file => navigator.share({ files: [await protect(file)] }), () => '');
$('print').onclick = () => run(async () => { await print(await buildPdf()); select(null); say(''); });
$('docName').oninput = $('docDate').oninput = drawName;
$('nameCancel').onclick = () => $('nameBox').close();
$('print').hidden = !!window.claude;
$('share').hidden = !!window.claude || !navigator.canShare?.({ files: [new File(['.'], 'test.pdf', { type: 'application/pdf' })] });

$('padCancel').onclick = () => $('padBox').close();
$('padClear').onclick = () => { strokes = []; drawPad(); };
$('padOk').onclick = finishPad;

$('text').oninput = () => { $('textOk').disabled = !$('text').value.trim(); };
$('textCancel').onclick = () => $('textBox').close();
$('textOk').onclick = finishText;

// Eintrag aus dem Menü „Mehr“ ausführen
const fromMenu = job => () => { $('moreBox').close(); job(); };
$('more').onclick = () => {
  $('pwState').textContent = protection ? 'Passwortschutz: an' : 'Passwortschutz';
  $('moreBox').showModal();
};
$('moreClose').onclick = () => $('moreBox').close();
$('morePages').onclick = fromMenu(() => run(async () => { await openPages(); say(''); }));
$('morePassword').onclick = fromMenu(setPassword);
$('moreShrink').onclick = fromMenu(() => run(() => shrink(async file => shrinkImages(await file.arrayBuffer()))));
$('moreShrinkHard').onclick = fromMenu(() => run(() => shrink(async file => {
  const { pdf: doc } = await read(file);
  return pagesToImages(doc.numPages, (n, pixels) => drawPage(doc, n, pixels));
})));
$('moreWord').onclick = fromMenu(() => run(exportWord));
$('pwCancel').onclick = () => $('pwBox').close();

$('pageBack').onclick = () => movePages(-1);
$('pageOn').onclick = () => movePages(1);
$('pageTurn').onclick = () => { entries.filter(entry => entry.on).forEach(entry => { entry.turn += 90; }); drawPages(); };
$('pageDrop').onclick = () => { entries = entries.filter(entry => !entry.on); drawPages(); };
$('pageAdd').onclick = () => { $('append').value = ''; $('append').click(); };
$('append').onchange = async e => {
  try {
    for (const file of e.target.files) await addPages(file);
  } catch (error) {
    $('pagesTitle').textContent = openError(error);
  }
};
$('pageSave').onclick = () => run(async () => {
  const name = fileName.replace(/\.pdf$/i, '') + '_Auszug.pdf';
  await download(await protect(pdfFile(await arrange(entries.filter(entry => entry.on)), name)));
  $('pagesTitle').textContent = 'Auszug gespeichert';
  say('');
});
$('pagesCancel').onclick = () => $('pagesBox').close();
$('pagesOk').onclick = () => {
  $('pagesBox').close();
  run(async () => reopen(await arrange(entries), pagesName, `Seiten übernommen.${items.length ? ' Deine Einträge sind jetzt fest im PDF.' : ''}`));
};

const shoot = () => { $('camera').value = ''; $('camera').click(); };
$('photo').onclick = shoot;
$('camera').onchange = e => openPhoto(e.target.files[0]);
$('scanTurn').onclick = turnPhoto;
$('scanCancel').onclick = () => $('scanBox').close();
$('scanMore').onclick = () => { keepPhoto(); shoot(); };
$('scanOk').onclick = finishScan;

$('stage').onclick = e => {
  const view = views.find(v => v.el.contains(e.target));
  if (!pending) {
    select(null);
    return say('');
  }
  if (!view) return;
  const box = view.el.getBoundingClientRect();
  place(view, (e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height);
};

addEventListener('resize', () => {
  if (views.length) layout();
  if ($('padBox').open) drawPad();
  if ($('scanBox').open) drawScan();
});

/* ---------- Am PC: Maus und Tastatur ---------- */

if (mouse) {
  $('photoText').textContent = 'Foto oder Scan öffnen';
  $('startMsg').textContent = 'Datei öffnen oder hier hineinziehen. Sie bleibt auf diesem Gerät, es wird nichts hochgeladen.';
}

const SHORTCUTS = { o: 'other', s: 'save', p: 'print' };
addEventListener('keydown', e => {
  if (e.key === 'Escape' && pending) setPending(null);
  if (e.key === 'Enter' && e.ctrlKey && $('textBox').open) $('textOk').click();
  if (!(e.ctrlKey || e.metaKey) || !SHORTCUTS[e.key]) return;
  e.preventDefault();
  if (document.querySelector('dialog[open]') || $('dock').inert) return;
  const button = $(SHORTCUTS[e.key]);
  if (e.key === 'o' || button.offsetParent) button.click();
});
$('stage').addEventListener('wheel', e => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  $(e.deltaY < 0 ? 'in' : 'out').click();
}, { passive: false });

/* ---------- Installieren (nur unter eigener Adresse, nicht in Claude) ---------- */

if (!window.claude) navigator.serviceWorker?.register('sw.js');
addEventListener('beforeinstallprompt', e => {
  $('install').hidden = false;
  $('install').onclick = () => e.prompt();
});
addEventListener('appinstalled', () => { $('install').hidden = true; });
