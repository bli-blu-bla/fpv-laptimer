# Ansagen

Die Ansagen kommen aus dem Browser, nicht vom Pi: ein Handy, Tablet oder Laptop mit
Lautsprecher (oder Bluetooth-Box) dort, wo die Piloten stehen. Der Pi steht meist am Gate,
und Abspielprogramme auf dem Pi haben eine eigene Verzögerung; im Browser ist die Zeit genau
und die Sprachausgabe sofort da.

## Lautsprecher einschalten

Einstellungen → Ansagen → Lautsprecher → **Dieser Browser spielt die Ansagen**. Der Browser merkt sich das,
hält den Bildschirm an und spielt ab jetzt alle Ansagen. Es dürfen mehrere sein (z. B. zwei
Boxen an verschiedenen Stellen): alle sagen dasselbe; die Karte zeigt, wie viele verbunden
sind. Ist der Ton an, aber kein Browser Lautsprecher, steht oben „Kein Lautsprecher“.

- **Ton freigeben**: Browser spielen erst nach einem Tipp auf die Seite. Nach dem Neuladen
  steht deshalb oben „Ton freigeben“, ein Tipp irgendwo genügt.
- **Früher abspielen** (pro Gerät): eine Bluetooth-Box spielt oft 100–300 ms später. Den Wert
  so einstellen, dass der Startton der Probe genau mit der Uhr der Rennleitung kommt.
- Die Uhr gleicht der Browser selbst mit dem Pi ab; auch ein Handy mit falscher Uhrzeit
  startet pünktlich.

## Sprachausgabe: System oder Piper

Einstellungen → Ansagen → **Sprachausgabe dieses Geräts** (pro Gerät):

- **System**: die Sprachausgabe des Betriebssystems. Jedes Gerät klingt anders, und Firefox
  knackt am Ende jeder Ansage.
- **Piper**: der Browser rechnet die Sprache selbst, mit einer Stimme vom Laptimer. Klingt auf
  allen Geräten gleich und knackt nicht. Die Stimme (etwa 63 MB) lädt jedes Gerät einmal
  vom Laptimer, sie bleibt dann im Browser. Tempo und Lautstärke des Profils gelten, die
  Tonhöhe nicht. Eine Ansage kommt etwas später als mit der Systemstimme (der Browser rechnet
  erst; auf einem Laptop gut 0,2 s pro Sekunde Sprache, am Handy mehr), lange Sätze spielen
  in Teilen, während der Rest noch gerechnet wird. Klappt Piper nicht, spricht die
  Systemstimme.

Die Stimmen liegen auf dem Laptimer unter „Stimmen auf dem Laptimer“ (mit Login): **Holen**
lädt deutsche Stimmen mit freier Lizenz (CC0: Thorsten, Kerstin, je in mittlerer und
einfacher Qualität) aus dem Internet, also einmal zu Hause, wo der Laptimer Internet hat.
Andere Piper-Stimmen (z. B. von huggingface.co/rhasspy/piper-voices) lassen sich hochladen:
`.onnx` und `.onnx.json` zusammen wählen, oder beide Dateien nach `~/.laptimer/data/voices`
kopieren. Sie bleiben bei Updates.

## Vorbereitung für den Platz

Am Platz gibt es meist kein Internet. Das ist kein Problem: Seite, Piper-Laufzeit und Stimmen
liefert der Pi über sein WLAN aus, und die Sprache rechnet jedes Gerät selbst. Internet braucht
nur der Pi, und das nur einmal, zum Holen der Stimmen. Deshalb vor dem ersten Einsatz zu Hause:

1. **Stimmen auf den Pi holen.** Einstellungen → Ansagen → Sprachausgabe dieses Geräts →
   „Stimmen auf dem Laptimer“ (mit Login) → **Holen**, solange der Pi Internet hat. Ohne
   Internet am Pi: die Dateien am Laptop herunterladen und hochladen. Die Stimmen bleiben auch
   bei Updates auf dem Pi.
2. **Lautsprecher-Geräte einrichten.** Auf jedem Handy oder Laptop, das Ansagen spielen soll:
   „Dieser Browser spielt die Ansagen“ einschalten, Sprachausgabe auf **Piper**, die Stimme
   **Laden** (etwa 63 MB, am besten im WLAN zu Hause oder in Ruhe am Pi) und auswählen.
3. **Probe hören.** „Stimme anhören“ und die Probe über die Lautsprecher (Bestzeit,
   Startansage). Mit Bluetooth-Box dabei gleich **Früher abspielen** einstellen.
4. **Ton prüfen.** Lautstärke von Gerät und Box hoch, Stummschaltung aus. Das Gerät nicht in den
   Energiesparmodus schicken: der Browser muss mit der Seite offen bleiben.

Am Platz vor dem ersten Rennen:

- Lautsprecher-Gerät mit dem WLAN des Pi verbinden, die Seite öffnen und einmal auf die Seite
  tippen (**Ton freigeben**: Browser spielen erst nach einem Tipp).
- Einmal „Stimme anhören“: kommt die Piper-Stimme, ist alles bereit. Zeigt die Karte bei der
  Stimme wieder „Laden“, hat der Browser sie gelöscht (das darf er bei knappem Speicher, unter
  `http://` lässt sich das nicht verhindern). Dann einfach noch einmal **Laden**, das kommt vom
  Pi und braucht kein Internet. Bis dahin spricht die Systemstimme.
- Die Systemstimme ist offline nicht immer da: Chrome bietet oft Online-Stimmen an (z. B.
  „Google Deutsch“), die ohne Internet fehlen oder stumm bleiben. Mit Piper hängt nichts davon ab.
- „Holen“ geht am Platz nicht (der Pi hat kein Internet) und meldet „Download fehlgeschlagen“.

## Profile

Ein Profil enthält alle Texte, die Stimme und die Startansage. **Standard** gibt es immer
(änderbar, „Zurücksetzen“ holt die mitgelieferten Texte zurück); weitere Profile per
**Kopieren**, z. B. eines mit mehr Pep für ein Event. Das aktive Profil gilt für alle
Sessions und lässt sich auch im Renndialog (Zahnrad neben „Rennen starten“) wechseln; über
die API geht es auch nur für eine Session (`session.start` mit `profile`). Profile lassen sich als Datei exportieren und auf
einem anderen Laptimer importieren.

## Ereignisse und Texte

Jedes Ereignis lässt sich einzeln an- oder abschalten:

| Ereignis | wann |
|---|---|
| Training beginnt | Start eines Trainings |
| Rundenton | jeder gezählte Durchflug |
| Runde | eine Runde fertig (Name, Zeit, Platz …) |
| Neue Bestzeit | Training: persönliche Bestzeit, statt „Runde“ |
| Letzte Runde | Rennen nach Runden: die letzte beginnt |
| Pilot im Ziel | ein Pilot ist fertig |
| Rennen beendet | alle im Ziel |
| Restzeit | Rennen nach Zeit: bei den eingestellten Marken (z. B. 60, 30, 10 s) |
| Führungswechsel | ein anderer Pilot führt |
| Session gestoppt / abgebrochen | von Hand beendet |

Ein Ereignis kann mehrere **Varianten** haben; der Laptimer nimmt jedes Mal eine andere
(zufällig), damit es nicht eintönig wird. In den Texten:

- `{pilot}`, `{time}`, `{lap}`, `{position}`, `{winner}`, `{time_left}` … werden eingesetzt (die Liste steht beim Text,
  ein Tipp fügt sie ein).
- `[name]` spielt eine Audiodatei, z. B. `[rennen_beendet] {winner} gewinnt!`.

**Probe** spielt den Text mit Beispielwerten in diesem Browser ab, auch wenn er kein
Lautsprecher ist.

## Startansage

Die Startansage ist eine Zeitleiste: jeder Teil hat eine Zeit relativ zum Startsignal
(−5 = fünf Sekunden davor, 0 = Start). Beispiel:

| Zeit | Text |
|---|---|
| −8 | Piloten, macht euch bereit |
| −3, −2, −1 | 3, 2, 1 |
| 0 | `[start]` (Startton) |

Für eine fertige Audiodatei wie „3 … 2 … 1 … los los los“ genügt ein Teil bei 0 mit der
Datei, in der Datei die **Startmarke** auf dem ersten „los“ (siehe unten). Ist **verlängert**
angehakt, beginnt der Countdown früher, wenn die Ansage länger ist als der eingestellte Countdown:
die Zeit startet dann genau auf der Marke.

## Audiodateien

Einstellungen → Ansagen → Audiodateien: mp3, ogg, wav, m4a, webm, flac oder opus bis 20 MB
hochladen. Mitgeliefert sind Rundenton, Startsignal, Zahlen und ein paar Sprachbausteine; eine hochgeladene Datei mit
gleichem Namen ersetzt die mitgelieferte (löschen bringt sie zurück).

Der **Editor** (Stift) zeigt die Wellenform:

- **Schnitt**: Anfang und Ende ziehen, oder den Cursor setzen (Tipp) und „Anfang hier“ /
  „Ende hier“.
- **Startmarke**: der Punkt, der auf das Startsignal fällt. „Marke prüfen“ spielt die Datei
  mit einem Piep genau auf der Marke.
- **Lautstärke** ±30 dB, „Angleichen“ hebt den lautesten Punkt auf −1 dB (rot im Bild:
  übersteuert); **Ein-/Ausblenden** in Sekunden.
- Lupe: vergrößern um den Cursor, der Regler darunter verschiebt den Ausschnitt.

Die Datei selbst bleibt unverändert, gespeichert werden nur die Einstellungen.

## Durchsagen von außen

Über die [API](../api/befehle.md) kann ein anderes Programm etwas sagen lassen, z. B. eine
Rennverwaltung „Pause für 15 Minuten“:

```bash
curl -X POST http://laptimer:5800/api/v1/announce/say \
  -H "Authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"parts": [{"clip": "runde"}, {"text": "Pause für 15 Minuten"}]}'
```

Auch der Text eines Ereignisses aus dem Profil (`announce.event`), das aktive Profil wechseln
(`announce.profile`) und alles abbrechen (`announce.stop`) gehen so.
