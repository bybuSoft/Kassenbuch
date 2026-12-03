// Funktionsschalter. Nicht entfernen, nur umstellen: Mit `true` ist der jeweilige Teil wieder vollständig aktiv.
//
// ALTE_BUCHUNGEN: Funktionen rund um die ALTE Buchungsstruktur (Store „buchung“, eine Kategorie je Buchung):
//   Migrationsdialog (Einstellungen), Migrationshinweis im Menü, Umschalter „Neu / Alt“ in der Kundenliste,
//   Hilfetexte dazu und die Anzeige der alten Buchungen in der Restore-Übersicht.
// Die DATEN bleiben unberührt: Sicherung/Restore, Kategorien-Löschschutz, Kontakt-Löschen, Testdaten-Löschen und die
// Konsistenzprüfung (db.js) behandeln den alten Store weiterhin, und js/migration.js samt Tests bleibt unverändert.
export const ALTE_BUCHUNGEN = false;
