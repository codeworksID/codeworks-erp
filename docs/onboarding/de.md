# Einstieg in CodeWorks ERP

[English](en.md) · [Bahasa Indonesia](id.md) · [Español](es.md) · [Português (Brasil)](pt.md) · [Français](fr.md) · **Deutsch** · [简体中文](zh.md) · [日本語](ja.md) · [हिन्दी](hi.md)

Diese Anleitung führt neue Benutzer von der Installation bis zum ersten Verkauf und erklärt danach alle Funktionen, Seite für Seite. Buchhaltungskenntnisse brauchen Sie nicht. Lesen Sie bis einschließlich **Ihr erster Tag** der Reihe nach und schlagen Sie im Rest nach, wenn Sie etwas brauchen.

In den Beispielen geht es um Kopi Senja, einen Kaffeegroßhändler in Indonesien. Er kauft 20 Säcke Kaffeebohnen und verkauft 5 davon. Sie können mit diesen Zahlen mitarbeiten oder Ihre eigenen nehmen.

**Sie brauchen:** einen Windows-PC und die Installationsdatei. Die App speichert alle Daten auf diesem PC und funktioniert ohne Internet.

> [!WARNING]
> Wenn Sie das Beispiel nachmachen, verwenden Sie eine Übungsfirma, nicht Ihre echte. Eine gebuchte Rechnung bleibt dauerhaft gespeichert, und Land und Währung lassen sich danach nicht mehr ändern.

## App installieren und Firma einrichten

Starten Sie die Installationsdatei und folgen Sie den Schritten. Öffnen Sie CodeWorks ERP danach über das Startmenü. Beim ersten Start fragt die App vier Dinge ab:

1. **Sprache.** Wählen Sie eine der neun Sprachen und klicken Sie auf **Weiter**. Diese Anleitung verwendet Deutsch.
2. **Ihr Konto.** Wählen Sie einen Benutzernamen und ein Passwort mit mindestens 8 Zeichen und klicken Sie auf **Konto anlegen**. Das ist das Administratorkonto.
3. **Ihr Unternehmen.** Geben Sie `Kopi Senja` als Firmennamen ein. Wählen Sie Indonesien als Land und IDR als Währung und klicken Sie auf **Weiter**.
4. **Ihre Module.** Klicken Sie auf **Handel oder Vertrieb**. Die App hakt die Module an, die zu dieser Art Betrieb passen. Klicken Sie auf **CodeWorks ERP starten**.

Es erscheint ein Fenster mit dem Titel **Ihre Bücher sind bereit**. Klicken Sie auf **Vorerst überspringen**, um dieser Anleitung zu folgen, oder machen Sie zuerst den einminütigen Rundgang.

> [!WARNING]
> Danach zeigt die App Ihren **Wiederherstellungscode**, nur ein einziges Mal. Notieren Sie ihn und bewahren Sie ihn nicht auf diesem Computer auf: Damit legen Sie ein neues Passwort fest, wenn Sie Ihres vergessen. Eine E-Mail zum Zurücksetzen gibt es nicht, denn Ihr Konto gibt es nur auf Ihrem PC.

## So finden Sie sich zurecht

Sie beginnen in der **Übersicht**. Sie zeigt Umsatz, Gewinn und was Kunden Ihnen schulden. Das Menü links ist nach Arbeitsbereichen gegliedert:

| Menügruppe | Seiten | Wofür |
| --- | --- | --- |
| Verkauf & Kunden | Kasse (POS), Verkauf, Kunden, CRM | Verkaufen, Rechnungen schreiben und sehen, wer Ihnen Geld schuldet |
| Einkauf & Bestand | Einkauf, Lieferanten, Lager | Einkäufe erfassen und den Bestand prüfen |
| Betrieb | Fertigung, Projekte, Bau | Waren herstellen und Kundenaufträge abwickeln |
| Finanzen | Buchhaltung, Bankabgleich, Anlagen, Berichte | Gewinn, Geldbestand und Steuern sehen |
| Personal | Zeiterfassung, Urlaub, Spesen, Lohnabrechnung | Arbeitszeiten erfassen und Mitarbeiter bezahlen |
| System | Einstellungen, Firmenprofil, Sicherung, Prüfprotokoll, Papierkorb | Die App und Ihre Daten verwalten |

Sie sehen nur die Module, die Sie bei der Einrichtung gewählt haben. Ein Administrator kann die übrigen unter **Einstellungen > Module** einschalten. Beim Ausschalten eines Moduls wird nichts gelöscht.

Zwei Tasten ersparen Ihnen viele Klicks:

- **Ctrl+K** (Strg+K) durchsucht alles. Geben Sie `Neue Rechnung` oder den Namen eines Kunden ein und drücken Sie Enter.
- **F1** öffnet die Hilfe zu der Seite, auf der Sie gerade sind.

Die Liste **Erste Schritte** in der Übersicht hakt jeden Einrichtungsschritt ab, sobald Sie ihn erledigt haben. Klicken Sie in der Übersicht auf Anpassen, um Bereiche hinzuzufügen, zu verschieben oder zu entfernen.

## Wie die Teile zusammenhängen

Sie erfassen alles nur einmal. Wenn Sie eine Eingangsrechnung oder eine Rechnung buchen, werden Bestand, Buchhaltung und Berichte automatisch aktualisiert.

```mermaid
flowchart TD
  suppliers["Lieferanten"] --> purchasing["<b>Einkauf</b><br>Bestellungen, Retouren"]
  manufacturing["Fertigung"] --> inventory["<b>Lager</b><br>Bestand je Lagerort"]
  crm["CRM, Projekte, Kasse"] --> sales["<b>Verkauf</b><br>Aufträge, Rechnungen"]
  purchasing -- "Zugang" --> inventory
  inventory -- "Abgang" --> sales
  purchasing -- "was Sie schulden" --> accounting["<b>Buchhaltung</b><br>wird automatisch geführt, sobald Sie einen Beleg buchen"]
  inventory -- "Wert und Kosten" --> accounting
  sales -- "Ihre Erlöse" --> accounting
  people["<b>Lohn und Spesen</b><br>Gehälter, Abrechnungen"] --> accounting
  accounting --> reports["<b>Übersicht und Berichte</b><br>Gewinn, Geldbestand, offene Forderungen, Steuern"]
```

## Ihr erster Tag

Kaufen Sie 20 Säcke Kaffee, verkaufen Sie 5 und sehen Sie einen Rohertrag von Rp 250.000. Felder, die hier nicht erwähnt werden, können Sie unverändert lassen.

### Artikel, Kunden und Lieferanten anlegen

1. Öffnen Sie **Lager** und klicken Sie auf **Neuer Artikel**. Geben Sie den Namen `Arabica Beans 1 kg`, die Mengeneinheit `Sack`, den Mindestbestand `5`, den Einkaufspreis `100000` und den Verkaufspreis `150000` ein. Klicken Sie auf **Speichern**.
2. Öffnen Sie **Kunden** und klicken Sie auf **Neuer Kunde**. Geben Sie den Namen `Warung Melati` und ein Zahlungsziel von `30` Tagen ein. Klicken Sie auf **Speichern**.
3. Öffnen Sie **Lieferanten** und klicken Sie auf **Neuer Lieferant**. Geben Sie den Namen `Gayo Roasters` und ein Zahlungsziel von `14` Tagen ein. Klicken Sie auf **Speichern**.

### Ware einkaufen

1. Öffnen Sie **Einkauf**, wählen Sie den Tab **Eingangsrechnungen** und klicken Sie auf **Neue Eingangsrechnung**.
2. Wählen Sie den Lieferanten Gayo Roasters und den Artikel Arabica Beans und geben Sie die Menge `20` ein. Der Preis und 11 % Steuer werden automatisch eingesetzt.
3. Prüfen Sie, ob der Gesamtbetrag Rp 2.220.000 ist, und klicken Sie auf **Speichern**. Die Eingangsrechnung ist jetzt ein Entwurf.
4. Klicken Sie auf **Buchen** und zur Bestätigung noch einmal auf **Buchen**. Die 20 Säcke sind jetzt im Bestand.

> [!NOTE]
> Ein Entwurf ändert nichts. Erst das Buchen aktualisiert Ihren Bestand und Ihre Bücher. Danach können Sie den Beleg nicht mehr bearbeiten, sondern nur noch stornieren oder korrigieren.

### Verkaufen und Geld erhalten

1. Öffnen Sie **Verkauf**, wählen Sie den Tab **Rechnungen** und klicken Sie auf **Neue Rechnung**.
2. Wählen Sie den Kunden Warung Melati und den Artikel Arabica Beans und geben Sie die Menge `5` ein.
3. Prüfen Sie, ob der Gesamtbetrag Rp 832.500 ist, und klicken Sie auf **Speichern**.
4. Klicken Sie auf **Buchen** und bestätigen Sie. Mit **Drucken / PDF** erstellen Sie ein Exemplar für den Kunden.
5. Wenn das Geld eingeht, klicken Sie auf **Zahlung erhalten**, wählen Sie Bank oder Kasse und klicken Sie auf **Eingang speichern**. Die Rechnung hat jetzt den Status **Bezahlt**.

Um den Lieferanten zu bezahlen, öffnen Sie die Eingangsrechnung und klicken Sie auf **Rechnung bezahlen** und dann auf **Zahlung speichern**.

### Ergebnis prüfen

Öffnen Sie **Berichte**. Der Bericht Gewinn und Verlust zeigt:

|  | Betrag | Woher er kommt |
| --- | --: | --- |
| Nettoerlöse | Rp 750.000 | 5 Säcke zu je Rp 150.000, ohne Steuer |
| Wareneinsatz | Rp 500.000 | 5 Säcke zu je Rp 100.000 |
| Rohertrag | Rp 250.000 | Erlöse minus Wareneinsatz |

Unter **Lager** sehen Sie die 15 übrigen Säcke im Wert von Rp 1.500.000. Die eingenommene Steuer ist kein Ertrag und zählt deshalb nicht zum Gewinn.

## Verkauf und Kunden

### Verkauf

Hier finden Sie alle Verkaufsbelege, mit einem Tab je Belegart. Ware verlässt den Bestand nur, wenn Sie eine Rechnung buchen oder einen Lieferschein versenden.

| Tab | Wofür |
| --- | --- |
| Angebote | Ein Preisangebot. Nimmt der Kunde an, machen Sie daraus einen Auftrag oder eine Rechnung, ohne etwas neu einzutippen |
| Aufträge | Was ein Kunde verbindlich kaufen will. Bestätigen Sie den Auftrag, dann liefern Sie und stellen die Rechnung |
| Lieferscheine | Ware, die Ihr Lager verlässt. Ein Auftrag kann in mehreren Lieferungen versendet werden |
| Rechnungen | Was der Kunde zahlen muss. Erfassen Sie hier Zahlungen, ganz oder in Teilen |
| Gutschriften | Retouren und Preiskorrekturen zu einer gebuchten Rechnung |
| Wiederkehrend | Entwürfe, die jede Woche oder jeden Monat für Sie erstellt werden, etwa für Pauschalen oder Abos |
| Preislisten | Sonderpreise für Kundengruppen wie den Großhandel, mit günstigeren Preisen für größere Mengen |
| Provision | Was jeder Verkäufer verdient, berechnet aus dem Umsatz vor Steuern abzüglich Retouren |
| Forderungsalter | Wer Ihnen Geld schuldet, gruppiert nach Verzug |

Ist auf einer gebuchten Rechnung ein Fehler? Mit **Stornieren** machen Sie sie ganz rückgängig, mit **Gutschrift** korrigieren Sie einen Teil davon.

### Kunden

Die Kundenliste zeigt Kontaktdaten, Zahlungsziel, den offenen Betrag und den überfälligen Teil davon. Klicken Sie auf einen Kunden, um alle seine Belege zu sehen, mit **Zahlung erhalten** eine Zahlung für mehrere Rechnungen zu erfassen oder unter **Debitorenkonto** eine Kontoübersicht zu drucken.

Um eine vorhandene Liste zu übernehmen, klicken Sie auf **Vorlage**, füllen Sie die Excel-Datei aus und klicken Sie dann auf **Importieren**. Vor dem Speichern sehen Sie eine Vorschau.

### CRM

Das CRM begleitet einen möglichen Verkauf vom ersten Kontakt bis zum Angebot.

1. Fügen Sie die Person oder Firma unter **Leads** hinzu.
2. Klicken Sie beim Lead auf **Neuer Deal** und geben Sie den erwarteten Wert ein.
3. Nutzen Sie im Tab **Pipeline** die Funktion **Verschieben nach**, wenn der Deal vorankommt.
4. Wählen Sie **Gewonnen**. Die App legt den Kunden und einen Angebotsentwurf an.

Unter **Aktivitäten** planen Sie Anrufe, Termine und Aufgaben. Die Glocke oben erinnert Sie daran. Mitarbeiter sehen nur ihre eigenen Leads und Deals, Administratoren sehen alle.

### Kasse (POS)

Das ist eine schnelle Kasse für Läden. Jeder Verkauf ist eine bezahlte Rechnung, daher aktualisieren sich Bestand und Bücher von selbst.

1. Klicken Sie auf **Schicht beginnen** und geben Sie das Bargeld ein, das schon in der Kasse liegt.
2. Scannen Sie einen Barcode oder tippen Sie einen Teil des Artikelnamens ein.
3. Drücken Sie **F9**, um bar, per Karte, per Überweisung oder mit QRIS zu kassieren.
4. Klicken Sie am Ende des Tages auf **Schicht beenden** und geben Sie das gezählte Bargeld ein. Eine Differenz wird erfasst.

## Einkauf und Bestand

### Einkauf

Auf dieser Seite geht es um den Einkauf, von der Anforderung eines Mitarbeiters bis zur Rechnung des Lieferanten. Kleine Betriebe brauchen oft nur **Eingangsrechnungen**.

| Tab | Wofür |
| --- | --- |
| Anforderungen | Mitarbeiter bitten darum, etwas zu kaufen, und ein Administrator genehmigt es |
| Bestellungen | Ihre Bestellung bei einem Lieferanten. Sie ändert weder den Bestand noch Ihre Schulden |
| Wareneingänge | Ware, die vor ihrer Rechnung eintrifft. Der Bestand steigt sofort, die Rechnung zum Wareneingang erfassen Sie später |
| Eingangsrechnungen | Was Sie einem Lieferanten zahlen müssen. Ist die Ware noch nicht als eingegangen erfasst, kommt sie beim Buchen der Rechnung auch in den Bestand |
| Bezugskosten | Fracht, Zoll und andere Nebenkosten, verteilt auf die Ware, zu der sie gehören |
| Belastungsanzeigen (Retouren) | Ware, die Sie an einen Lieferanten zurücksenden. Sie verringert Ihre Schulden |
| Verbindlichkeitenalter | Was Sie schulden, gruppiert nach Verzug |

### Lieferanten

Diese Liste funktioniert wie die Seite Kunden, nur für die Firmen, bei denen Sie einkaufen. Legen Sie das Zahlungsziel sorgfältig fest, denn es bestimmt, wann jede Eingangsrechnung fällig ist. Öffnen Sie einen Lieferanten und klicken Sie auf **Rechnungen bezahlen**, um mehrere Rechnungen auf einmal zu bezahlen.

### Lager

Hier sehen Sie, was Sie auf Lager haben, wie viel davon da ist und was es wert ist. Die App bewertet den Bestand zum durchschnittlichen Einkaufspreis.

| Tab | Wofür |
| --- | --- |
| Artikel | Ihre Produkte und Dienstleistungen mit Preisen und Mindestbestand |
| Chargen | Chargen und Seriennummern mit Ablaufdatum und dem Verlauf, wohin sie gegangen sind |
| Nachbestellung | Schlägt vor, was Sie bei niedrigem Bestand kaufen sollten, und erstellt Bestellentwürfe |
| Inventur & Korrekturen | Vergleichen Sie das Regal mit der App und korrigieren Sie die Differenz |
| Umlagerungen | Ware zwischen Ihren Lagerorten verschieben |
| Lagerorte | Die Orte, an denen Sie Ihren Bestand aufbewahren |

Um einen Artikel nach Charge oder Seriennummer zu verfolgen, stellen Sie beim Anlegen die **Verfolgung** ein. Beim Verkauf wird dann die Charge gewählt, die zuerst abläuft.

### Fertigung

Nutzen Sie diese Seite, wenn Sie aus Waren andere Waren herstellen.

1. Erfassen Sie unter **Stücklisten** die Komponenten eines Fertigartikels sowie Lohn und Gemeinkosten.
2. Wählen Sie unter **Fertigungsaufträge**, was Sie herstellen möchten und wie viel davon.
3. Schließen Sie den Fertigungsauftrag ab. Die Komponenten verlassen den Bestand, und die Fertigartikel kommen mit ihren tatsächlichen Kosten hinein.

Der **Produktionsplan** vergleicht Aufträge mit dem Bestand und erstellt Entwürfe von Fertigungsaufträgen für das, was fehlt.

## Finanzen

### Buchhaltung

Rechnungen, Eingangsrechnungen und Zahlungen erzeugen ihre Buchungen selbst. An den meisten Tagen brauchen Sie diese Seite daher nicht.

| Tab | Wofür |
| --- | --- |
| Kontenplan | Die Liste der Konten, etwa Kasse, Umsatz und Miete, mit ihren Salden |
| Journal | Alle Buchungen. Von Hand buchen Sie nur Anfangssalden und Korrekturen |
| Saldenliste & Hauptbuch | Alle Salden zu einem Stichtag oder alle Buchungen eines Kontos |
| Kasse & Bank | Ihre Kassen und Bankkonten |
| Budget | Ein Jahresplan je Konto, jeden Monat verglichen mit den tatsächlichen Zahlen |

**Periode abschließen** sperrt alles bis zu einem Datum, damit niemand versehentlich einen fertigen Monat ändert. Ein Administrator kann die Periode wieder öffnen.

### Bankabgleich

Diese Seite vergleicht Ihren Kontoauszug mit Ihren Büchern. Laden Sie den Auszug im Onlinebanking als CSV herunter, klicken Sie auf **Auszug importieren** und dann auf **Automatisch zuordnen**. Ordnen Sie die restlichen Zeilen von Hand zu. Für eine Bankgebühr, die noch nicht in Ihren Büchern steht, nutzen Sie **Aus Auszug buchen**.

### Anlagen

Erfassen Sie hier Geräte, Fahrzeuge und Gebäude, die Sie über Jahre behalten. Klicken Sie jeden Monat auf **Abschreibung ausführen**, um zu buchen, wie viel von ihren Kosten verbraucht wurde. Ein zweiter Klick schadet nicht, denn bereits gebuchte Monate werden übersprungen.

### Berichte

Jeden Bericht können Sie drucken, als PDF speichern oder als CSV exportieren.

| Ihre Frage | Bericht |
| --- | --- |
| Habe ich Gewinn gemacht? | Gewinn und Verlust |
| Was besitze ich und was schulde ich? | Bilanz |
| Wohin ist das Geld geflossen? | Kapitalfluss |
| Was ist auf einem Konto passiert? | Hauptbuch |
| Wer kauft am meisten und was verkauft sich am besten? | Umsatz nach Kunde, Umsatz nach Artikel, Umsatz nach Zeitraum |
| Wo gebe ich am meisten aus? | Einkäufe nach Lieferant |
| Wer zahlt zu spät und wem schulde ich Geld? | Forderungsalter, Verbindlichkeitenalter |
| Was ist mein Bestand wert? | Bestandsübersicht |
| Wie viel Umsatzsteuer muss ich melden? | Umsatzsteuer (PPN), mit e-Faktur-Export für Indonesien |

## Projekte und Bau

Beide Seiten zeigen den Gewinn jedes Kundenauftrags. Jede Abrechnung erstellt einen Rechnungsentwurf, den Sie unter Verkauf prüfen und buchen.

|  | Projekte | Bau |
| --- | --- | --- |
| Gedacht für | IT, Beratung und Agenturen | Bauarbeiten |
| Abrechnungsarten | Festpreis, geleistete Stunden oder monatliche Pauschale | Anzahlung, danach Abschläge als Anteil am Vertragswert |
| Erfasst | Stundensätze des Teams, Arbeitszeiten, Aufgaben und Meilensteine | Budget und tatsächliche Kosten, Nachträge und Material für die Baustelle |
| Besonderheit | Stunden lassen sich als nicht abrechenbar markieren | Der Einbehalt wird bis zur Übergabe zurückgehalten |

Verknüpfen Sie Eingangsrechnungen mit dem Projekt, damit sie als Kosten zählen.

## Personal

Legen Sie Ihre Mitarbeiter zuerst unter **Lohnabrechnung > Mitarbeiter** an. Damit jemand einstempeln, Urlaub beantragen oder Spesen abrechnen kann, verknüpfen Sie sein Benutzerkonto unter **Zeiterfassung > Personen** mit seinem Mitarbeiterdatensatz.

### Zeiterfassung

Mitarbeiter klicken auf **Einstempeln** und **Ausstempeln**, oder ein Administrator importiert die CSV-Datei eines Geräts mit Fingerabdruck- oder Gesichtserkennung. Der **Monatsbericht** summiert Tage und Stunden je Mitarbeiter.

### Urlaub

Mitarbeiter klicken auf **Urlaub beantragen** und wählen Art und Zeitraum. Administratoren genehmigen Anträge, legen die Urlaubsarten fest und bestimmen, wie viele Tage jede Person hat. Genehmigter unbezahlter Urlaub kann vom Gehalt abgezogen werden. Dieser Schalter ist aus, bis Sie ihn auf der Seite Urlaub im Tab **Lohnabrechnung** einschalten.

### Spesen

Mitarbeiter lassen sich erstatten, was sie für die Firma bezahlt haben, und fügen Fotos der Belege an. Ein Administrator genehmigt die Abrechnung und zahlt sie dann unter **Zu zahlen**. Legen Sie vor der ersten Abrechnung unter **Kategorien** mindestens eine Spesenart an.

### Lohnabrechnung

Die Regeln für Steuern und Sozialversicherung in der Lohnabrechnung sind indonesisch: PPh 21, BPJS und das Feiertagsgeld THR.

1. Wählen Sie den Monat und klicken Sie auf **Lohn vorbereiten**. Jeder aktive Mitarbeiter erhält eine Zeile.
2. Bearbeiten Sie Zeilen für Überstunden, Boni oder unbezahlte Tage.
3. Wählen Sie das Bankkonto und klicken Sie auf **Zahlen und buchen**.
4. Drucken Sie die Lohnzettel und laden Sie die Datei für die Banküberweisung herunter.

## Die App verwalten

Nur Administratoren sehen diese Seiten. Füllen Sie vor Ihrer ersten echten Rechnung das Firmenprofil aus, prüfen Sie die Belegnummern und richten Sie eine Sicherungskopie ein.

### Firmenprofil und Einstellungen

Im **Firmenprofil** stehen Name, Adresse, Steuernummer und Logo, die auf Ihren Belegen erscheinen. Alles andere ist ein Tab in den **Einstellungen**:

| Tab | Wofür |
| --- | --- |
| Lokalisierung | Die Sprache der App |
| Belegdesign | Das Aussehen von Rechnungen und Bestellungen: Logo, Farben, Bankkonto, Unterschrift und Bedingungen |
| Belegnummern | Wie Rechnungs- und Bestellnummern aufgebaut sind, zum Beispiel INV-001/2026 |
| Wechselkurse | Umrechnungskurse, falls Sie in einer Fremdwährung kaufen oder verkaufen |
| Region und Steuern | Land, Währung und Steuersätze. Die Region steht nach Ihrem ersten Beleg fest |
| E-Rechnung | Ihre Angaben für Peppol-E-Rechnungsdateien. Die App erstellt die Datei, versendet sie aber nicht |
| E-Mail | Ihr eigener Mailserver, damit Sie Belege aus der App per E-Mail senden können |
| Module | Teile der App ein- oder ausschalten |
| Firmen | Mehrere Firmen in einer App führen, jede mit eigenen Büchern |

### Benutzer

Öffnen Sie **Einstellungen** und klicken Sie auf **Benutzer** und dann auf **Neuer Benutzer**. Geben Sie jeder Person ein eigenes Konto, damit Sie sehen, wer was getan hat.

| Rolle | Darf |
| --- | --- |
| Benutzer | Tägliche Arbeit wie Verkauf, Einkauf und Bestand |
| Administrator | Alles, auch Benutzer, Einstellungen, Sicherungen und Genehmigungen |

Wenn jemand ausscheidet, deaktivieren Sie das Konto. Die Historie der Person bleibt erhalten.

### Sicherung

Die App sichert sich jede Nacht selbst und behält die 7 neuesten Kopien. Klicken Sie vor einer größeren Änderung, etwa einem Import, auf **Jetzt sichern**.

Diese Kopien liegen auf demselben PC. Sie helfen also nicht, wenn er kaputtgeht oder gestohlen wird. Klicken Sie unter **Automatische Kopie nach Google Drive / OneDrive** auf **Einrichten**, um eine verschlüsselte Kopie an einem anderen Ort aufzubewahren.

> [!WARNING]
> Notieren Sie das Wiederherstellungspasswort der verschlüsselten Kopie. Sie brauchen es, um Ihre Daten auf einem neuen PC wiederherzustellen. Beim Wiederherstellen wird alles ersetzt, was seit dieser Sicherung erfasst wurde.

### Prüfprotokoll und Papierkorb

Das **Prüfprotokoll** zeigt, wer wann etwas angelegt, geändert oder gelöscht hat. Niemand kann es bearbeiten. Im **Papierkorb** kann ein Administrator gelöschte Artikel, Kunden, Lieferanten und Entwürfe zurückholen.

## Häufige Probleme

Drücken Sie zuerst **F1**: Die Hilfe erklärt die aktuelle Seite und kann Sie dort herumführen.

| Problem | Was Sie tun können |
| --- | --- |
| Windows warnt Sie vor der Installationsdatei | Die Datei ist noch nicht signiert. Fahren Sie nur fort, wenn Sie sie von CodeWorks bekommen haben |
| Eine Seite aus dieser Anleitung fehlt in Ihrem Menü | Bitten Sie einen Administrator, sie unter **Einstellungen > Module** einzuschalten. Die Lohnabrechnung und die Seiten unter System sind nur für Administratoren |
| Der Bestand hat sich nach einem Einkauf oder Verkauf nicht geändert | Der Beleg ist noch ein Entwurf. Öffnen Sie ihn und klicken Sie auf **Buchen** |
| Sie können eine Rechnung oder Eingangsrechnung nicht bearbeiten | Sie ist bereits gebucht. Stornieren Sie sie oder nutzen Sie eine Gutschrift oder Retoure |
| Sie können eine Rechnung nicht stornieren | Stornieren Sie zuerst ihre Zahlungen und Gutschriften |
| Sie können mit einem älteren Datum nicht speichern oder buchen | Dieser Monat ist abgeschlossen. Ein Administrator kann ihn unter **Buchhaltung** wieder öffnen |
| Ein Benutzer hat sein Passwort vergessen | Ein Administrator setzt es auf der Seite **Benutzer** zurück |
| Der einzige Administrator hat sein Passwort vergessen | Klicken Sie auf der Anmeldeseite auf **Passwort vergessen?** und geben Sie den Wiederherstellungscode ein. Ohne Code kann nur ein anderer Administrator das Passwort zurücksetzen. Prüfen Sie auf der Seite **Benutzer**, ob Sie einen Code haben |
