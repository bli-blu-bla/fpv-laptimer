# Häufige Fragen

## Hardware

??? question "Was brauche ich?"
    - **2–3 ESP32-C5-Boards** mit externer Antenne (getestet: Seeed XIAO ESP32-C5), zwei am
      Ziel-Gate, optional eines als [Freigabe-Gate](funktionen/gates.md). Ein Board reicht
      zum Ausprobieren, zwei sind deutlich zuverlässiger.
    - **Einen Rechner**, an dem die Boards per USB stecken: Raspberry Pi 3 oder neuer mit
      64-bit Pi OS, oder ein Linux-PC oder Mac.
    - **Einen WLAN-Router** für die Handys (der Pi per LAN daran).
    - Optional einen **Lautsprecher** für die Ansagen: an einem Handy oder Laptop, der Browser spielt sie.

??? question "Warum ESP32-C5 und nicht RX5808 wie bei RotorHazard?"
    Der ESP32-C5 ist ein günstiges Board, das 5-GHz-WLAN kann. Die Firmware
    [widscan58](https://github.com/CapnBry/widscan58) macht daraus einen Empfänger, der mehrere
    Kanäle reihum misst: ein Board für alle Piloten statt ein Modul pro Pilot. Gelötet werden
    muss nichts, die Boards hängen nur per USB am Rechner.

??? question "Wie kommt die Firmware auf die Boards?"
    Im Browser (Chrome oder Edge am Computer, Board per USB) auf der
    [Firmware-Seite](https://bli-blu-bla.github.io/fpv-laptimer-firmware/): verbinden, aufspielen, fertig.
    Dort gibt man dem Board auch einen Namen. Boards, die schon am Pi stecken, flasht der
    Laptimer selbst unter **Einstellungen → Boards → Firmware**, auch vom Handy aus. Schritt für Schritt:
    [Installation](INSTALL.md#boards-flashen).

??? question "Wie viele Piloten gleichzeitig?"
    Bis zu 8 Kanäle. Gedacht und eingestellt ist der Laptimer für 4 (R1, R3, R6, R8).
    Je mehr Kanäle, desto seltener wird jeder gemessen: bei 4 alle 2 ms.
    Vier Piloten gleichzeitig sind bisher nur mit Aufnahmen getestet.

??? question "Welche Videosysteme gehen?"
    Gemessen wird nur der Pegel auf dem Kanal, nicht das Bild. Getestet ist bisher DJI
    mit 25 mW. DJI sendet in Paketen; die Erkennung ist darauf ausgelegt, dass etwa jede
    fünfte Messung in eine Sendepause fällt. Andere Systeme sollten gehen, sind aber noch
    nicht geprüft.

??? question "Geht Bluetooth zu den Boards?"
    Nein. Das Funkmodul ist durchs Scannen belegt; die Boards brauchen USB.

## Betrieb

??? question "Muss ich etwas kalibrieren?"
    Normalerweise nicht. Die Erkennung lernt den Pegel der Strecke und die Höhe der
    Durchflüge aus dem Flug selbst. In den ersten drei Durchflügen eines Piloten schätzt sie
    noch; danach nimmt sie Fehltreffer vom Anfang automatisch zurück. Wer feste Schwellen
    will, stellt pro Kanal auf Manuell, siehe [Rennleitung](funktionen/rennleitung.md#schwellen-wenn-man-will).

??? question "Brauche ich am Platz Internet?"
    Nein. Seite, Schrift und Icons liefert der Pi selbst aus, ebenso die Piper-Stimmen für die
    Ansagen. Internet braucht nur die Installation, „Nach Updates suchen“ und das einmalige
    Holen der Stimmen auf den Pi; Updates und Stimmen gehen auch per Datei-Upload. Was man vor
    dem ersten Einsatz erledigen sollte: [Vorbereitung für den Platz](funktionen/ansagen.md#vorbereitung-für-den-platz).

??? question "Können mehrere Handys gleichzeitig zugreifen?"
    Ja, beliebig viele im selben WLAN. Ansehen geht ohne Anmeldung; Starten, Korrigieren und
    Einstellen nur mit dem Passwort der Rennleitung.

??? question "Wie genau ist die Zeit?"
    Für Rundenzeiten unter Freunden gut genug, für Hundertstel-Entscheidungen nicht. Zwei
    Boards lagen für denselben Durchflug bis zu 0,3–0,4 s auseinander, weil der Gipfel ein
    breiter Buckel ist. Mehr im [Konzept](konzept.md#genauigkeit).

??? question "Ein Durchflug fehlt oder einer ist zu viel. Was tun?"
    Nach dem Rennen im Editor korrigieren: an den Gipfel tippen fügt einen ein, einen
    vorhandenen antippen und löschen. Ergebnis und Bestzeiten rechnen sofort neu. Siehe
    [Runden korrigieren](funktionen/korrigieren.md).

??? question "Was ist mit RotorHazard?"
    Der Laptimer ist ein eigenes Programm und braucht RotorHazard nicht. Er übernimmt ein paar
    Ideen (Schwellen wie EnterAt/ExitAt, die Marshal-Seite zum Korrigieren, die IMD-Bewertung
    der Kanäle), verzichtet aber auf Heats, Klassen und Event-Verwaltung.

## Ansagen

??? question "Fehler: Knacken in der Audioausgabe"
    Knackt es am **Ende jeder gesprochenen Ansage**, liegt es an der Sprachausgabe des
    Betriebssystems, die der Browser nutzt. Gut zu hören ist das in Firefox (unter Linux auch
    auf einer leeren Testseite mit `speechSynthesis`); die Seite kommt an diesen Ton nicht
    heran und kann ihn nicht ausblenden. Abhilfe: auf dem Lautsprecher-Gerät Einstellungen →
    Ansagen → Sprachausgabe dieses Geräts auf **Piper** stellen. Dann rechnet der Browser die
    Sprache selbst und spielt sie mit weichen Blenden ab, ohne Knacken. Siehe
    [Sprachausgabe: System oder Piper](funktionen/ansagen.md#sprachausgabe-system-oder-piper).

    Knackt es **bei Audiodateien** (Startton, eigene Sounds): Die Seite blendet jede Datei
    an Anfang und Ende kurz ein und aus. Bleibt ein Knacken, steckt es meist in der Datei
    selbst; im Audio-Editor Schnitt und Blenden setzen.

    Knackt es **einmal, beim ersten Ton nach dem Öffnen der Seite**: Firefox öffnet die
    Audioausgabe erst dann, und die Soundkarte wacht dabei auf. Die Seite spielt deshalb
    schon beim Freigeben des Tons (dem ersten Tipp) einen unhörbaren Moment ab, damit dieses
    Knacken dort passiert und nicht bei der ersten Ansage im Rennen.

    Knackt es **kurz bevor überhaupt ein Ton kommt**, auch in anderen Programmen: Dann wacht
    die Soundkarte oder Bluetooth-Box aus dem Stromsparen auf. Das ist eine Einstellung des
    Geräts (unter Linux z. B. der Ruhemodus von PipeWire/PulseAudio oder `snd_hda_intel
    power_save`), nicht des Laptimers.

## Daten

??? question "Wo liegen die Daten, wie sichere ich sie?"
    Alles in `~/.laptimer/data`: die Datenbank (SQLite) und pro Session eine Datei mit den
    Rohpegeln. Unter **Einstellungen → System → Backups** legt man eine gepackte Kopie der
    Datenbank an und lädt sie herunter. Vor Updates und vor „Alle Sessions löschen“ macht der
    Server selbst ein Backup.

??? question "Kann ich Ergebnisse exportieren?"
    Ja, unter **Sessions** eine oder mehrere Sessions als CSV (für Excel, mit Dezimalkomma)
    oder JSON, wahlweise Runden oder Ergebnis, alle oder einzelne Kanäle.

??? question "Unter welcher Lizenz steht das?"
    GPL-3.0-or-later, wie die Firmware widscan58.
