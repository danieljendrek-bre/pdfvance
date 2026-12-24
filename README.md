# PDFVance

Installierbare Web-App für Handy und PC: PDF öffnen oder Papier fotografieren, Text, Datum und Häkchen setzen, unterschreiben (auch mehrere Personen), dann mit passendem Namen speichern, teilen oder drucken. Dazu Seiten ordnen und PDFs verbinden, Passwortschutz, Verkleinern und Text als Word-Datei.
Alles läuft im Browser, PDFs verlassen das Gerät nicht.

- `index.html`, `app.js`: Oberfläche und Ablauf
- `tools.js`: Seiten zusammenstellen, Verkleinern, Word-Datei, Namensvorschläge
- `impressum.html`: Impressum, Datenschutz, Lizenzen (nur in der Vercel-Fassung verlinkt)
- `sw.js`: Betrieb ohne Internet
- `build.mjs`: baut die fertige App nach `public/` (`npm install && npm run build`)
- `android/`: kleine Android-App, die PDFs aus „Öffnen mit“ und „Teilen“ an PDFVance in Chrome übergibt. GitHub baut sie (Actions), unterschrieben wird sie außerhalb, der Schlüssel gehört nicht ins Repo
- `assetlinks.json`: weist die Android-App als zugehörig aus

Läuft bei Vercel: https://pdfvance.vercel.app/
