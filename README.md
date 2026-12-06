# Bildspur

Bildspur findet ähnliche Bilder und sucht kurze Videoclips in längeren Uploads aus pr0gramm. Der gemeinsame Index unterstützt SFW, NSFW, NSFL, NSFP und POL. Besucher können die verfügbaren Kategorien ohne Bildspur-Konto oder lokalen Import durchsuchen. Die Suchdateien bleiben auf dem eigenen Gerät. Treffer führen zum Originalbeitrag bei pr0gramm, wo die dortigen Zugriffsregeln gelten.

## Kostenlos auf GitHub Pages veröffentlichen

Mit Node.js 24 oder neuer, Git und GitHub CLI startest du die Veröffentlichung aus dem Projektordner:

```powershell
node tools/publish.mjs DEIN_GITHUB_KONTO/bildspur
```

Das Skript prüft das aktive GitHub-Konto, legt bei Bedarf ein öffentliches Repository an, pusht auf `main` und aktiviert GitHub Pages mit der Quelle **GitHub Actions**. Falls GitHub eine erneute Anmeldung anfordert, schließe sie im Browser ab. Für den gemeinsamen Import fragt GitHub CLI einmal nach dem Wert des `me`-Cookies einer [altersverifizierten pr0.app-Sitzung](https://pr0.app/api-documentation.html). Verwende dafür den lokalen Eingabedialog. Der Wert wird im verschlüsselten Actions-Secret `BILDSPUR_PR0_SESSION` gespeichert. Der Befehl wartet anschließend auf den Workflow und prüft die veröffentlichte Website mit dem geladenen Suchindex.

GitHub Actions durchsucht alle sechs Stunden neue und ältere Posts. Für Videos läuft die Erfassung separat vom Bildimport. Sie arbeitet den gesamten von pr0gramm gelieferten Verlauf nach und speichert ausstehende IDs zwischen den Läufen. Vorübergehend nicht erreichbare Clips werden erneut versucht. Die Suche zeigt, wie viele Videos indexiert, ausstehend und nicht abrufbar sind. Die veröffentlichten Indexdateien enthalten Fingerabdrücke, Beitrags-IDs, Kategorien und je nach Medientyp Zeitstempel oder Cliplängen. Die Originalmedien und Sitzungscookies bleiben außerhalb des öffentlichen Index. Bei einem vorübergehenden Importfehler bleibt der letzte gültige Stand verfügbar. Ist die Sitzung abgelaufen, starte den Veröffentlichungsbefehl erneut mit `--refresh-session`. GitHub kann geplante Läufe in öffentlichen Repositorys nach 60 Tagen ohne Repository-Aktivität deaktivieren. Im Tab **Actions** lässt sich der Zeitplan wieder aktivieren.

Du kannst Pages auch manuell konfigurieren. Verwende ein öffentliches Repository mit `main` als Standardbranch, richte `BILDSPUR_PR0_SESSION` als Repository-Secret für GitHub Actions ein, wähle unter **Settings → Pages → Build and deployment** die Quelle **GitHub Actions** und starte den Workflow im Tab **Actions**. Ohne gemeinsamen Index und ohne eingerichteten Importzugang stellt der Workflow den SFW-Bestand bereit.

## Lokal starten

Mit Node.js 24 oder neuer läuft die Vorschau ohne Paketinstallation.

```powershell
npm start
```

Öffne `http://127.0.0.1:4173/`. Die beiden Beispiele durchsuchen drei eigens erstellte Testbilder. Unter „Eigene Bilder vergleichen“ lässt sich ein lokaler Bildbestand aus bis zu 100 Dateien prüfen. Sucheingaben und lokale Vergleichsbilder werden im Browser verarbeitet. Bildlinks lädt der Browser direkt von der angegebenen Quelle. Falls die Quelle Browser-Zugriffe von anderen Domains blockiert, funktioniert die Suche über die Bilddatei.

## Persönlichen Zusatzindex erstellen

Der persönliche Import verwendet alle fünf [pr0gramm-Flags](https://pr0.app/api-documentation.html). Für NSFW und NSFL brauchst du ein bestehendes altersverifiziertes pr0gramm-Konto. Die Zugriffsbeschränkungen des Kontos bestimmen, welche Posts die Quelle liefert. Ein leerer Filter bedeutet, dass dafür bislang keine Standbilder im Index erfasst sind.

Installiere die Abhängigkeiten einmal und starte den Import in PowerShell.

```powershell
npm.cmd ci
node tools/catalog.mjs scan --all-categories --pages 5
node tools/catalog.mjs export --all-categories
```

Der Import fragt im Terminal nach dem Wert des Sitzungscookies `me` deiner angemeldeten pr0.app-Sitzung. Du findest ihn in den Browser-Entwicklertools unter **Speicher** oder **Application → Cookies → pr0.app**. Die Eingabe bleibt unsichtbar und gilt für den laufenden Import. Der Export braucht keine Sitzung. Die lokale Datenbank speichert Bild-Hashes, Post-IDs, Zeitstempel, Kategorien und den Importfortschritt.

Wähle `data/Bildspur-Alle-Kategorien.bildspur` auf der Bildspur-Seite unter **Persönlicher pr0gramm-Index** aus. Das geht auch auf der GitHub-Pages-Version. Bildspur liest die Datei direkt auf deinem Gerät. Die Treffer führen zu den Originalposts auf pr0gramm, wo deine dortigen Filter und Berechtigungen gelten. Wenn sich ein geschützter Bildlink auf der Bildspur-Seite nicht laden lässt, wähle das Bild als Datei aus.

Weitere `scan --all-categories`-Läufe arbeiten die älteren Seiten ab. Mit `scan --all-categories --refresh` ergänzt du neue Posts. Exportiere danach die Datei erneut und wähle sie in Bildspur aus. Der persönliche Import liegt getrennt vom öffentlichen GitHub-Index.

## Öffentlichen SFW-Index optional lokal aufbauen

Der Import nutzt die öffentliche [pr0gramm-API](https://pr0.app/api-documentation.html) mit `flags=1`, paginiert ab den neuesten Posts nach hinten und indiziert Standbilder. Die Datenbank unter `data/bildspur.sqlite` enthält Post-IDs, Zeitstempel, Bild-Hashes und den Importfortschritt. Die Originalbilder werden nach der Verarbeitung verworfen.

```powershell
npm ci
node tools/catalog.mjs scan --pages 5
node tools/catalog.mjs export
```

`scan` setzt den historischen Import fort. `scan --refresh --pages 5` holt neue Posts nach und merkt sich seinen Fortschritt separat. `export` schreibt `site/index-data/manifest.json` und die dazugehörigen Binärdateien. Import und Export laufen nacheinander. Entfernte historische Posts können als Verweise im Index verbleiben, bis ihre Einträge entfernt werden.

## Treffer interpretieren

Die Suche kombiniert zwei Wahrnehmungs-Hashes. Zusätzlich prüft sie Spiegelungen, Drehungen und Varianten mit entfernten Rändern oder Textleisten. Bei neuen Datensätzen im gemeinsamen Index vergleicht sie außerdem mehrere Ausschnitte des archivierten Bilds. Damit kann ein zugeschnittenes Bild das vollständige Original finden, und das vollständige Bild kann auch zu einer beschnittenen Version führen. Nahe Treffer haben ähnliche Hashes. Starke Zuschnitte, Collagen und überdeckte Motive können dem Verfahren entgehen.

Die Suche prüft den gesamten veröffentlichten Bestand der aktivierten Kategorien und zeigt die besten 36 Treffer. Fertige Pakete liefern vorläufige Treffer, während weitere Pakete laden. Die Oberfläche zeigt die Zahl der geprüften Beiträge und kennzeichnet unvollständige Suchen, falls ein Paket fehlt. Bei pr0gramm-Posts im Index verwendet Bildspur die gespeicherten Fingerabdrücke direkt über den Postlink.

GitHub Pages liefert die Oberfläche und die Verzeichnisse der Indexpakete. GitHub Actions veröffentlicht die komprimierten Fingerabdrücke auf separaten Datenbranches desselben Repositorys und hinterlegt die geprüften Git-Revisionen in den Verzeichnissen. Damit zählen die Fingerabdrücke nicht zur veröffentlichten Größe der Pages-Website. Die Browser laden Pakete parallel und können sie anhand ihres Inhalts über Veröffentlichungen hinweg wiederverwenden. Der erste vollständige Suchlauf kann mit einem großen Index entsprechend viel Daten übertragen. Die bereits veröffentlichten Pakete bleiben bei einem unterbrochenen Deployment erreichbar.

## Videoclips in längeren Uploads finden

Wähle die Video- oder Bilddatei über dasselbe Suchfeld aus. Bildspur erkennt den Medientyp selbst. Die Videosuche vergleicht zwei Einzelbilder pro Sekunde in zeitlicher Reihenfolge. Sie berücksichtigt Neukodierungen und moderate Tempoänderungen. Bei einem Treffer zeigt sie die ungefähre Startzeit der Bildfolge im längeren Upload an. Sehr kurze und statische Szenen liefern weniger unterscheidbare Einzelbilder. Suchclips als Datei können bis zu zwei Minuten lang sein. Der automatische Import liest einen von pr0gramm verfügbaren MP4- oder WebM-Upload bis zum Ende. FFmpeg verarbeitet die Originale temporär. Der Suchindex speichert ihre Fingerabdrücke.

`node tools/benchmark.mjs` und `node tools/benchmark.mjs --broad` vergleichen reproduzierbar mit einer Nachbildung von rep0sts 6×6-HSV-Suche. Die Testbilder und Bearbeitungen sind synthetisch und geben keine Trefferquote für die echten pr0gramm-Posts vor.

Für Links aus anderen Anwendungen akzeptiert Bildspur `#image=` mit einem URI-kodierten HTTPS-Bildlink. Der URL-Fragmentwert wird beim Seitenaufruf nicht an den Hoster gesendet. Die Suche startet nach Bestätigung im Browser.

```powershell
npm test
npm run build
```
