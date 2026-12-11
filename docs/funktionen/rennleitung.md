# Rennleitung

Die Seite, auf der der Abend läuft. Oben Status, Uhr und die Knöpfe **Training** und
**Rennen**; darunter eine Karte pro Slot.

![Rennleitung während eines Rennens](../assets/screens/control-live.png){ .shot }

## Training und Rennen

**Training** läuft, bis man es stoppt. Jeder fliegt für sich, die Seite zeigt Runden und
Bestzeit, angesagt wird auf Wunsch jede neue Bestzeit.

**Rennen** haben einen Start und ein Ende, einstellbar über das Zahnrad neben dem Knopf:

| | Möglichkeiten |
|---|---|
| Start | **Holeshot** (der erste Durchflug startet die Zeit), **ab Startton**, **fliegend** |
| Ende | nach **Runden** (z. B. 3) oder nach **Zeit** |
| Countdown | aus, 3, 5 oder 10 s, mit Ansage und Startton |

Ein Rennen stoppt von selbst, wenn alle im Ziel sind. Danach erscheint das Ergebnis mit
Rangliste, darunter gleich der Editor zum [Korrigieren](korrigieren.md). Erst nach
**Ergebnis bestätigen** (oder Verwerfen) lässt sich der nächste Lauf starten. So geht kein
Ergebnis verloren, das noch jemand prüfen wollte.

![Ergebnis nach dem Rennen](../assets/screens/control-result.png){ .shot }

## Piloten und Kanäle

Name in der Karte antippen: Pilot wählen, aus der Liste oder als Gast ohne Profil, mit eigenem
Namen oder unter dem Namen des Kanals (z. B. „R6“). „Kein Pilot“ schaltet den Slot ab. Ein Pilot,
der in einem anderen Slot sitzt, wird getauscht. **Kanal** antippen: Band und Kanal wählen, mit
Hinweis, wenn Kanäle sich stören (IMD).

Unter **Einstellungen → Messung** wählt man die Kanäle für alle Slots auf einer Übersicht aller
Bänder, mit Bewertung der Störungen und „Optimal verteilen“.

![Kanalwahl](../assets/screens/channels.png){ .shot }

## Schwellen, wenn man will

Eine Slot-Karte antippen zeigt darunter den Pegel dieses Kanals der letzten 30 Sekunden mit
den Schwellen. Standard ist **automatisch**: Die Erkennung lernt sie aus dem Flug. Auf
**Manuell** gestellt, zieht man Eintritts- und Austrittslinie direkt im Graph, wie bei
RotorHazard, oder setzt sie mit „Aus Spitze“ aus dem letzten Gipfel.

Dazwischen steht **Automatisch (experimentell)**: wie automatisch, aber jedes Board wird an
seinem eigenen Streckenpegel gemessen. Das hilft, wenn ein Board die Strecke viel lauter hört
als das andere und deshalb Durchflüge fehlen
([Hintergrund und Messwerte](../technik/automatik-modus.md#4-experimentell-jedes-board-an-seinem-eigenen-streckenpegel)).
Ob es einer Session geholfen hätte, zeigt [Neu rechnen](korrigieren.md#neu-rechnen) im Editor.

![Schwellen eines Kanals](../assets/screens/control-tune.png){ .shot }

Passende Werte speichert man als **Preset** für den Piloten, z. B. eines pro Drohne. Setzt man
den Piloten später in einen Slot, bekommt der Kanal sein Preset.

## Ansagen

Startansage, Rundenton, Runden, Bestzeit, letzte Runde, „im Ziel“, Restzeit,
Führungswechsel und mehr, jeweils einzeln an- oder abschaltbar, mit eigenen Texten und
Audiodateien in mehreren Profilen. Abgespielt in einem Browser, z. B. auf einem Handy oder
Laptop mit Bluetooth-Box. Mehr unter [Ansagen](ansagen.md).

## Mehr Seiten

**Zuschauer**: Karten ohne Bedienung, Rangliste, Countdown. Mit `?view=zuschauer` als Vollbild
für einen Fernseher. **Sessions**: alle Läufe mit Ergebnis, Export als CSV oder JSON.
**Piloten**: die Bestzeiten heute und gesamt als Rangliste, mit besten drei in Folge, Rennen
und Siegen; darunter, wer noch keine Runde hat. Antippen bearbeitet den Piloten.

![Zuschauer-Ansicht](../assets/screens/watch.png){ .shot }

!!! info "Anmelden"
    Ansehen kann jeder im WLAN: Ohne Anmeldung zeigt die Seite Zuschauer, Sessions und
    Piloten. Rennleitung, Einstellungen (mit den Boards) und API erscheinen erst nach der Anmeldung
    mit dem Passwort der Rennleitung. Ein Gerät bleibt 30 Tage angemeldet.
