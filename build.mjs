import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';

mkdirSync('public/lib/wasm', { recursive: true });
for (const file of ['index.html', 'app.js', 'tools.js', 'impressum.html', 'manifest.webmanifest']) cpSync(file, `public/${file}`);
// Weist die Android-App als zugehörig aus
mkdirSync('public/.well-known', { recursive: true });
cpSync('assetlinks.json', 'public/.well-known/assetlinks.json');

const lib = {
  'pdf.js': 'pdfjs-dist/legacy/build/pdf.min.mjs',
  'pdf.worker.js': 'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
  'pdf-lib.js': '@cantoo/pdf-lib/dist/pdf-lib.min.js',
  'saira.woff2': '@fontsource-variable/saira/files/saira-latin-wght-normal.woff2',
};
for (const [target, source] of Object.entries(lib)) cpSync(`node_modules/${source}`, `public/lib/${target}`);
for (const file of readdirSync('node_modules/pdfjs-dist/wasm').filter(name => !name.startsWith('quickjs')))
  cpSync(`node_modules/pdfjs-dist/wasm/${file}`, `public/lib/wasm/${file}`);

// Lizenztexte aller ausgelieferten Bausteine
const licenseOf = (name, dir) => readdirSync(dir).filter(file => file.startsWith('LICENSE'))
  .map(file => `===== ${name}: ${file} =====\n\n${readFileSync(`${dir}/${file}`, 'utf8').trim()}\n`);
const packages = ['pdfjs-dist', '@cantoo/pdf-lib', 'culori', 'fflate', 'node-html-better-parser', 'html-entities', 'tslib', '@fontsource-variable/saira'];
writeFileSync('public/lizenzen.txt', [
  ...packages.flatMap(name => licenseOf(name, `node_modules/${name}`)),
  ...licenseOf('pdfjs-dist/wasm', 'node_modules/pdfjs-dist/wasm'),
].join('\n'));

for (const size of [192, 512]) await sharp('icon.svg', { density: 400 }).resize(size).png().toFile(`public/icon-${size}.png`);

// Service Worker: alle Dateien für den Betrieb ohne Internet, neue Version bei jeder Änderung
const files = readdirSync('public', { recursive: true, withFileTypes: true })
  .filter(f => f.isFile() && !['sw.js', 'assetlinks.json'].includes(f.name) && !f.name.startsWith('LICENSE'))
  .map(f => `${f.parentPath}/${f.name}`.replace('public/', '')).sort();
const hash = createHash('sha256');
for (const file of files) hash.update(readFileSync(`public/${file}`));
writeFileSync('public/sw.js', readFileSync('sw.js', 'utf8')
  .replace('__VERSION__', hash.digest('hex').slice(0, 12))
  .replace('__FILES__', JSON.stringify(['./', ...files])));
