# hurens0hn rep0st

hurens0hn rep0st findet ähnliche Bilder und sucht kurze Videoclips in längeren Uploads aus pr0gramm. Der gemeinsame Index unterstützt SFW, NSFW, NSFL, NSFP und POL. Besucher können den veröffentlichten Bestand ohne Konto oder lokalen Import durchsuchen. Die Suchdateien bleiben auf dem eigenen Gerät. Treffer führen zum Originalbeitrag bei pr0gramm, wo die dortigen Zugriffsregeln gelten.

## Kostenlos auf GitHub Pages veröffentlichen

Mit Node.js 24 oder neuer, Git und GitHub CLI startest du die Veröffentlichung aus dem Projektordner:

```powershell
node tools/publish.mjs DEIN_GITHUB_KONTO/bildspur
```

Das Skript prüft das aktive GitHub-Konto, legt bei Bedarf ein öffentliches Repository an, pusht auf `main` und aktiviert GitHub Pages mit der Quelle **GitHub Actions**. Falls GitHub eine erneute Anmeldung anfordert, schließe sie im Browser ab. Für den gemeinsamen Import fragt GitHub CLI einmal nach dem Wert des `me`-Cookies einer [altersverifizierten pr0.app-Sitzung](https://pr0.app/api-documentation.html). Verwende dafür den lokalen Eingabedialog. Der Wert wird im verschlüsselten Actions-Secret `BILDSPUR_PR0_SESSION` gespeichert. Der Befehl wartet anschließend auf den Workflow und prüft die veröffentlichte Website mit dem geladenen Suchindex.

GitHub Actions prüft alle 15 Minuten, ob ein Archivlauf eingereiht werden kann. Drei Termine pro Stunde sind für SFW vorgesehen, der vierte für alle Kategorien. Jeder Lauf setzt am zuletzt gesicherten Stand für seinen Modus fort. Der Import bearbeitet das Archiv von beiden Enden und teilt eine größere offene Strecke für bis zu 64 Archivcrawler auf. Jeder Crawler speichert seinen Fortschritt seitenweise. Bis zu 16 Archivseiten können gleichzeitig vorbereitet werden, während zwölf Videoworker bereits gefundene Clips indexieren. Der Index zeigt das Archiv als vollständig erfasst an, sobald die bestätigten Abschnitte lückenlos zusammenreichen. Eine von pr0gramm vorgegebene Wartezeit gilt für beide Importmodi und auch für den nächsten Lauf. Vorübergehend nicht erreichbare Clips werden erneut versucht. Die Suche zeigt, wie viele Videos indexiert, ausstehend und nicht abrufbar sind. Die veröffentlichten Indexdateien enthalten Fingerabdrücke, Beitrags-IDs, Kategorien und je nach Medientyp Zeitstempel oder Cliplängen. Die Originalmedien und Sitzungscookies bleiben außerhalb des öffentlichen Index. Bei einem vorübergehenden Importfehler bleibt der letzte gültige Stand verfügbar. Ist die Sitzung abgelaufen, starte den Veröffentlichungsbefehl erneut mit `--refresh-session`. GitHub kann geplante Läufe in öffentlichen Repositorys nach 60 Tagen ohne Repository-Aktivität deaktivieren. Im Tab **Actions** lässt sich der Zeitplan wieder aktivieren.

Der Modus **Nur öffentliche SFW-Bilder und -Videos ohne Konto abrufen** nutzt dieselben Indexdaten und das gemeinsame Abrufbudget von zwei Starts pro Sekunde. SFW hat eigene Archivcursor. Die Suche zeigt den SFW-Fortschritt separat an. Der Zeitplan räumt dem SFW-Modus drei der vier Starttermine ein. Für einen manuellen Lauf über alle Kategorien kannst du die SFW-Option abwählen.

Du kannst Pages auch manuell konfigurieren. Verwende ein öffentliches Repository mit `main` als Standardbranch, richte `BILDSPUR_PR0_SESSION` als Repository-Secret für GitHub Actions ein, wähle unter **Settings → Pages → Build and deployment** die Quelle **GitHub Actions** und starte den Workflow im Tab **Actions**. Ohne gemeinsamen Index und ohne eingerichteten Importzugang stellt der Workflow den SFW-Bestand bereit.

Ein GitHub-Runner übernimmt den pr0gramm-Abruf und sichert den Checkpoint in einem Release. Der Build exportiert und komprimiert Bild- und Videodaten aus diesem geprüften Stand. Sobald die Datenpakete öffentlich abrufbar und geprüft sind, veröffentlicht er beide Paketverzeichnisse gemeinsam auf dem Datenbranch `bildspur-data-catalog`. Nachdem die Oberfläche mit dieser Funktion live ist, laden normale Importläufe keine Actions-Artefakte mehr hoch. Bei einem Push auf `main` oder mit der manuellen Option **Zusätzlich die Website auf GitHub Pages veröffentlichen** übergibt der Build die Oberfläche als kleines Paket an Pages. Das pr0gramm-Secret wird nur beim Abruf verwendet.

Ein normaler Archivlauf kann bis zu drei Stunden importieren. Solange der geprüfte Checkpoint beim Archivimport vorankommt, reiht der Workflow nach dem Veröffentlichungsversuch den nächsten Lauf ein, sofern kein Archivlauf wartet. Manuell eingereihte Läufe behalten ihren Platz. Die Importe laufen nacheinander und übernehmen den zuletzt gesicherten Stand.

Bild- und Videofunde kommen aus denselben Archivseiten. Nach der Prüfung einer Seite können die Videoworker schon mit den gefundenen Clips beginnen, während die Bilder noch laden. Falls ein älterer Checkpoint bei der Bildsuche Videos übersprungen hat, erfasst ein separater Videolauf diese Lücken.

Der manuelle Lauf kann das Importtempo messen. Nach Ablauf einer von pr0gramm vorgegebenen Pause arbeitet er sechs Minuten mit zwei und anschließend acht Minuten mit drei Anfragestarts pro Sekunde. Die Messung endet beim ersten HTTP 429. Die Ergebnisse stehen im Protokoll des Importjobs.

Der reguläre Archivimport startet vorerst höchstens zwei Anfragen pro Sekunde. Im ersten Tempotest lief diese Stufe vollständig durch. Bei drei Starts pro Sekunde wurde nach etwa fünfeinhalb Minuten eine erneute Pause fällig.

## Lokal starten

Mit Node.js 24 oder neuer läuft die Vorschau ohne Paketinstallation.

```powershell
npm start
```

Öffne `http://127.0.0.1:4173/`. Für die Suche in der lokalen Vorschau kannst du den SFW-Index wie unten beschrieben aufbauen. Bildlinks lädt der Browser direkt von der angegebenen Quelle. Falls die Quelle Browser-Zugriffe von anderen Domains blockiert, funktioniert die Suche über die Bilddatei.

### Suchdienst mit dem veröffentlichten Index starten

```powershell
npm start -- --published=https://error8x69-ux.github.io/bildspur/
```

Der Dienst spiegelt die geprüften Fingerabdrücke beim Start nach `data/search-snapshot`. Bei einem Neustart lädt er nur neue oder beschädigte Pakete. Für einen bereits nach `site/` exportierten Index genügt `npm start -- --search`.

Auf `http://127.0.0.1:4173/` verarbeitet der Browser die Suchdatei lokal und sendet nur ihre Fingerabdrücke. Bis zu vier Suchthreads vergleichen den vollständigen Bestand und liefern die besten 36 Treffer. Eine kurze Vorauswahl aus bereits geladenen Bildpaketen kann Treffer vor dem vollständigen Abgleich anzeigen. Die endgültige Rangliste nutzt den exakten Bild- oder Videovergleich. Die GitHub-Pages-Ausgabe kann direkt im Browser suchen.

Für Vorschaubilder aus eingeschränkten Kategorien kann der lokale Dienst die eigene altersverifizierte pr0gramm-Sitzung aus `BILDSPUR_PREVIEW_SESSION` verwenden. Der Dienst beginnt die Abfrage erst nach der Prüfung der Kategorie beim jeweiligen Abruf. Vorschaudaten aus einer Sitzung werden nur am lokalen Anschluss bereitgestellt.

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

Die Suche prüft automatisch den gesamten veröffentlichten Bild- oder Videobestand aller Kategorien und zeigt die besten 36 Treffer. Fertige Pakete liefern vorläufige Treffer, während weitere Pakete laden. Die Oberfläche zeigt die Zahl der geprüften Beiträge und kennzeichnet unvollständige Suchen, falls ein Paket fehlt. Für bereits indexierte pr0gramm-Postlinks kann die Suche direkt auf gespeicherte Fingerabdrücke zurückgreifen.

Mit **Text kopieren** bei einem Treffer kopierst du den Repost-Text zusammen mit dem Link zum Originalbeitrag.

GitHub Pages liefert die Oberfläche. Der Browser lädt das gemeinsame Verzeichnis der Bild- und Videopakete vom Datenbranch und greift bei einem Fehler auf den letzten mit der Website veröffentlichten Indexstand zurück. Die Verzeichnisse verweisen auf geprüfte Git-Revisionen mit komprimierten Fingerabdrücken. So kann der Browser Pakete parallel laden und über Veröffentlichungen hinweg wiederverwenden. Der erste vollständige Suchlauf kann mit einem großen Index entsprechend viel Daten übertragen.

## Videoclips in längeren Uploads finden

Wähle die Video- oder Bilddatei über dasselbe Suchfeld aus oder füge einen pr0gramm-Link ein. Die Suche erkennt den Medientyp selbst. Die Videosuche vergleicht zwei Einzelbilder pro Sekunde in zeitlicher Reihenfolge. Sie berücksichtigt Neukodierungen und moderate Tempoänderungen. Bei einem Treffer zeigt sie die ungefähre Startzeit der Bildfolge im längeren Upload an. Sehr kurze und statische Szenen liefern weniger unterscheidbare Einzelbilder. Suchclips als Datei können bis zu zwei Minuten lang sein. Der automatische Import liest einen von pr0gramm verfügbaren MP4- oder WebM-Upload bis zum Ende. FFmpeg verarbeitet die Originale temporär. Der Suchindex speichert ihre Fingerabdrücke.

`node tools/benchmark.mjs` und `node tools/benchmark.mjs --broad` vergleichen reproduzierbar mit einer Nachbildung von rep0sts 6×6-HSV-Suche. Die Testbilder und Bearbeitungen sind synthetisch und geben keine Trefferquote für die echten pr0gramm-Posts vor.

Für Links aus anderen Anwendungen akzeptiert die Suche `#image=` mit einem URI-kodierten HTTPS-Link zu pr0gramm. Der Browser behält den URL-Fragmentwert beim Seitenaufruf lokal. Die Suche startet nach Bestätigung im Browser.

```powershell
npm test
npm run build
```
