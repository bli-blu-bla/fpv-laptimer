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
