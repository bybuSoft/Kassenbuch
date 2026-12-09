import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './setup.js';
import { prefillRows, defaultRows } from '../js/kontaktpick.js';

const cat = (db, art) => [...db.data.buchungskategorie.values()].find((c) => c.art === art);
const buchung = (db, kontaktId, kategorieId, betrag, id = Math.random().toString(36), stiftung = false) => ({ id, datum: '2026-11-01', kontaktId, text: 'T', created: Date.now(), positionen: [{ kategorieId, betrag, stiftung }] });

test('Testmodus: nur im Entwicklermodus und nur neue Kontakte/Buchungen werden markiert', async () => {
  const db = await freshDb();
  await db.setMeta('testMode', true);
  const real = db.newKontakt({ name: 'Real' });
  await db.put('kontakt', real);
  assert.ok(!db.data.kontakt.get(real.id).test, 'gesperrt: keine Markierung');

  db.devMode.unlocked = true;
  const t = db.newKontakt({ name: 'Test' });
  await db.put('kontakt', t);
  assert.equal(db.data.kontakt.get(t.id).test, true);

  // neue Telefonnummer bei echtem Kontakt: nie Test; bei Test-Kontakt: Test
  await db.put('kommunikation', { id: 'c-real', kontaktId: real.id, typ: 'tel', wert: '1' });
  await db.put('kommunikation', { id: 'c-test', kontaktId: t.id, typ: 'tel', wert: '2' });
  assert.ok(!db.data.kommunikation.get('c-real').test);
  assert.equal(db.data.kommunikation.get('c-test').test, true);
});

test('Testdaten entfernen: echte Kontakte und deren Kommunikation bleiben', async () => {
  const db = await freshDb();
  const { removeTestData, hasTestData } = await import('../js/testdata.js');
  assert.equal(typeof (await import('../js/testdata.js')).createTestData, 'undefined', 'Testdaten-Erzeugung entfernt');
  const real = db.newKontakt({ name: 'Real' });
  await db.put('kontakt', real);
  await db.put('kommunikation', { id: 'c1', kontaktId: real.id, typ: 'tel', wert: '079' });
  await db.setMeta('testMode', true); db.devMode.unlocked = true; // Testmodus: neue Daten werden als Test markiert
  const t = db.newKontakt({ name: 'Test' });
  await db.put('kontakt', t);
  await db.put('kommunikation', { id: 'c2', kontaktId: t.id, typ: 'tel', wert: '078' });
  assert.ok(hasTestData());
  await removeTestData();
  assert.ok(!hasTestData());
  assert.ok(db.data.kontakt.has(real.id) && db.data.kommunikation.has('c1'));
});

test('Art einer Buchung folgt der Kategorie; Rückzahlung/Gutschrift ändern sie nicht', async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  const l = db.newKontakt({ istLieferant: true, name1: 'L' }); await db.put('kontakt', l);
  assert.equal(db.artOf({ kategorieId: cat(db, 'einnahme').id, betrag: -500 }), 'einnahme');
  assert.equal(db.artOf({ kategorieId: cat(db, 'ausgabe').id, betrag: 500 }), 'ausgabe');
});

test('Kontakt löschen: Buchungen gehen an den Dummy-Kontakt', async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  await db.put('buchung2', buchung(db, k.id, cat(db, 'einnahme').id, 100, 'b1'));
  await db.deleteKontakt(k.id);
  assert.equal(db.data.buchung2.get('b1').kontaktId, db.sysKontakt('dummyKunde').id);
  assert.ok(!db.data.kontakt.has(k.id));
});

test('Snapshot/Restore: Roundtrip und Konsistenzprüfung', async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  await db.put('buchung2', buchung(db, k.id, cat(db, 'einnahme').id, 100, 'b1'));
  const snap = db.snapshot();
  await db.put('buchung2', buchung(db, k.id, cat(db, 'einnahme').id, 200, 'b2'));
  await db.replaceAll(snap);
  assert.ok(db.data.buchung2.has('b1') && !db.data.buchung2.has('b2'));
  const bad = structuredClone(snap); bad.stores.buchung2[0].kontaktId = 'gibt-es-nicht';
  assert.throws(() => db.validateSnapshot(bad), /inkonsistent/);
  assert.throws(() => db.validateSnapshot({ app: 'x' }), /keine Kassenbuch/);
});

test('Restore setzt syncedTo und Systemkontakte', async () => {
  const db = await freshDb();
  const snap = structuredClone(db.snapshot());
  snap.createdAt = 1234567;
  snap.stores.kontakt = snap.stores.kontakt.filter((k) => !k.sys);
  await db.replaceAll(snap);
  assert.equal(db.data.meta.syncedTo, 1234567);
  assert.ok(db.eigene() && db.sysKontakt('dummyKunde') && db.sysKontakt('dummyLieferant'));
});

const setup2 = async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  await db.put('buchung2', buchung(db, k.id, cat(db, 'einnahme').id, 100, 'b1'));
  const snap = structuredClone(db.snapshot());
  await db.put('buchung2', buchung(db, k.id, cat(db, 'einnahme').id, 200, 'b2'));
  return { db, snap, lastChange: db.data.meta.lastChange };
};
const assertOld = async (db, lastChange) => {
  assert.ok(db.data.buchung2.has('b1') && db.data.buchung2.has('b2') && !db.data.buchung2.has('b9'));
  assert.equal(db.data.meta.lastChange, lastChange);
  assert.equal(db.data.meta.syncedTo, undefined);
  db.closeDb(); await db.init(); // auch die Datenbank selbst muss den alten Stand haben
  assert.ok(db.data.buchung2.has('b1') && db.data.buchung2.has('b2') && !db.data.buchung2.has('b9'));
  assert.equal(db.data.meta.lastChange, lastChange);
  assert.equal(db.data.meta.syncedTo, undefined);
};

test('Restore atomar: Fehler beim Schreiben -> alter Stand unverändert', async () => {
  const { db, snap, lastChange } = await setup2();
  snap.stores.buchung2.push({ ...snap.stores.buchung2[0], id: 'b9', boom: () => 1 }); // nicht speicherbar
  await assert.rejects(() => db.replaceAll(snap), (e) => /nicht eingespielt/.test(e.message) && !e.fatal);
  await assertOld(db, lastChange);
});

test('Restore atomar: Fehler nach dem Schreiben -> Rollback auf alten Stand', async () => {
  const { db, snap, lastChange } = await setup2();
  let n = 0;
  db.testHooks.afterWrite = () => { if (!n++) throw new Error('Neuladen kaputt'); };
  try { await assert.rejects(() => db.replaceAll(snap), (e) => /wiederhergestellt/.test(e.message) && !e.fatal); }
  finally { db.testHooks.afterWrite = null; }
  await assertOld(db, lastChange);
});

test('Restore atomar: Rollback scheitert ebenfalls -> fatal', async () => {
  const { db, snap } = await setup2();
  db.testHooks.afterWrite = () => { throw new Error('immer kaputt'); };
  try { await assert.rejects(() => db.replaceAll(snap), (e) => e.fatal === true && /neu geladen/.test(e.message)); }
  finally { db.testHooks.afterWrite = null; }
});

test('Filtereinstellungen gehen in die Sicherung und werden wiederhergestellt', async () => {
  const db = await freshDb();
  await db.saveFilter('kassenbuch', { from: '2026-01-01', to: '2026-12-31', kat: '', art: 'einnahme' });
  const snap = JSON.parse(JSON.stringify(db.snapshot()));
  assert.equal(snap.filters.kassenbuch.art, 'einnahme');
  await db.saveFilter('kassenbuch', { art: 'ausgabe' });
  await db.replaceAll(snap);
  assert.equal(db.getFilter('kassenbuch').art, 'einnahme');
});

test('Vorbelegung nach Kontaktwahl: letzte Buchung bzw. Standard je Typ', async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  const l = db.newKontakt({ istLieferant: true, name1: 'L' }); await db.put('kontakt', l);
  const pod = [...db.data.buchungskategorie.values()].find((c) => c.name === 'Podologie').id;
  const verk = [...db.data.buchungskategorie.values()].find((c) => c.name === 'Verkauf').id;
  // Ohne Vorbuchung: Kunde Podologie + Verkauf (leer), Lieferant eine leere Zeile mit Vorzeichen −
  assert.deepEqual(prefillRows(k), [{ kategorieId: pod, sign: '+', betrag: '', stiftung: false }, { kategorieId: verk, sign: '+', betrag: '', stiftung: false }]);
  assert.deepEqual(prefillRows(l), [{ kategorieId: '', sign: '-', betrag: '', stiftung: false }]);
  assert.deepEqual(defaultRows(null), [{ kategorieId: '', sign: '+', betrag: '', stiftung: false }]);
  await db.put('buchung2', { ...buchung(db, k.id, pod, -6500, 'b1'), created: 1 });
  await db.put('buchung2', { id: 'b2', datum: '2026-11-02', kontaktId: k.id, text: '', created: 2, positionen: [{ kategorieId: pod, betrag: 9100, stiftung: true }] });
  // letzte Buchung: Podologie 91.00 Stiftung; Verkauf wird leer ergänzt, Stiftung-Vorgabe übernommen
  // Nur die letzte Buchung zählt, Stiftung je Kategorie: Verkauf fehlte dort → Checkbox leer
  assert.deepEqual(prefillRows(k), [{ kategorieId: pod, sign: '+', betrag: '91.00', stiftung: true }, { kategorieId: verk, sign: '+', betrag: '', stiftung: false }]);
  // Frühere Buchung mit Verkauf via Stiftung ändert daran nichts: die jüngste Buchung (nur Podologie bar) bestimmt, Verkauf bleibt leer/false
  await db.put('buchung2', { id: 'b0', datum: '2026-10-01', kontaktId: k.id, text: '', created: 0, positionen: [{ kategorieId: verk, betrag: 2900, stiftung: true }, { kategorieId: pod, betrag: 9100, stiftung: true }] });
  await db.put('buchung2', { id: 'b4', datum: '2026-11-03', kontaktId: k.id, text: '', created: 4, positionen: [{ kategorieId: pod, betrag: 6500, stiftung: false }] });
  assert.deepEqual(prefillRows(k).map((r) => [r.betrag, r.stiftung]), [['65.00', false], ['', false]]);
  // Letzte Buchung mit beiden Positionen: je Kategorie die eigene Stiftung (Podologie bar, Verkauf Stiftung)
  await db.put('buchung2', { id: 'b5', datum: '2026-11-04', kontaktId: k.id, text: '', created: 5, positionen: [{ kategorieId: pod, betrag: 6500, stiftung: false }, { kategorieId: verk, betrag: 1290, stiftung: true }] });
  assert.deepEqual(prefillRows(k).map((r) => [r.betrag, r.stiftung]), [['65.00', false], ['12.90', true]]);
  await db.del('buchung2', 'b0'); await db.del('buchung2', 'b4'); await db.del('buchung2', 'b5');
  assert.deepEqual(prefillRows(k, 'b2')[0], { kategorieId: pod, sign: '-', betrag: '65.00', stiftung: false }); // beim Bearbeiten: ohne die eigene Buchung
  const ausg = [...db.data.buchungskategorie.values()].find((c) => c.art === 'ausgabe').id;
  await db.put('buchung2', { id: 'b3', datum: '2026-11-02', kontaktId: l.id, text: '', created: 3, positionen: [{ kategorieId: ausg, betrag: -1000, stiftung: false }, { kategorieId: ausg, betrag: -500, stiftung: false }] });
  assert.equal(prefillRows(l).length, 2, 'Lieferant: alle Positionen der letzten Buchung');
  // Positionen mit Betrag 0 werden nicht als Vorschlag übernommen (Betrag leer), Kategorie bleibt
  await db.put('buchung2', { id: 'b6', datum: '2026-11-05', kontaktId: k.id, text: '', created: 6, positionen: [{ kategorieId: pod, betrag: 0, stiftung: false }, { kategorieId: verk, betrag: 1290, stiftung: false }] });
  assert.deepEqual(prefillRows(k).map((r) => [r.kategorieId, r.betrag]), [[pod, ''], [verk, '12.90']]);
});

test('Dublettenprüfung Kontakte: gleicher Name + PLZ/Telefon/E-Mail', async () => {
  const db = await freshDb();
  const a = db.newKontakt({ vorname: 'Anna', name: 'Meier', plz: '3900' }); await db.put('kontakt', a);
  await db.put('kommunikation', { id: 'm1', kontaktId: a.id, typ: 'mail', wert: 'Anna@Example.ch' });
  const mk = (over) => db.newKontakt({ vorname: 'Anna', name: 'Meier', plz: '3000', ...over });
  assert.equal(db.findDuplicates(mk({ plz: '3900' }), []).length, 1, 'gleiche PLZ');
  assert.equal(db.findDuplicates(mk(), []).length, 0, 'andere PLZ, keine Kommunikation');
  assert.equal(db.findDuplicates(mk(), [{ typ: 'mail', wert: ' anna@example.ch ' }]).length, 1, 'gleiche E-Mail');
  assert.equal(db.findDuplicates(mk({ name: 'Müller' }), [{ typ: 'mail', wert: 'anna@example.ch' }]).length, 0, 'anderer Name');
});

test('Dublettenprüfung Buchungen: gleicher Kontakt, Datum, Summe', async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  const c = cat(db, 'einnahme').id;
  await db.put('buchung2', buchung(db, k.id, c, 6500, 'b1'));
  assert.equal(db.findDuplicateBuchungen(buchung(db, k.id, c, 6500, 'neu')).length, 1);
  assert.equal(db.findDuplicateBuchungen(buchung(db, k.id, c, 6500, 'b1')).length, 0, 'sich selbst ignorieren');
  assert.equal(db.findDuplicateBuchungen(buchung(db, k.id, c, 7000, 'neu')).length, 0, 'anderer Betrag');
  assert.equal(db.findDuplicateBuchungen({ ...buchung(db, k.id, c, 6500, 'neu'), datum: '2026-11-02' }).length, 0, 'anderes Datum');
});

test('Filter: nach saveFilter (ohne await) liefert getFilter sofort den neuen Wert (Neuzeichnen direkt nach dem Klick)', async () => {
  const db = await freshDb();
  const p = db.saveFilter('auswertungen', { custom: true, from: '2026-10-01', to: '2026-10-31' });
  assert.equal(db.getFilter('auswertungen').from, '2026-10-01', 'sofort, nicht erst nach dem Schreiben');
  await p;
  assert.equal(db.getFilter('auswertungen').to, '2026-10-31');
  db.saveFilter('kassenbuch', { art: 'einnahme' });
  assert.equal(db.getFilter('auswertungen').from, '2026-10-01', 'andere Filter bleiben erhalten');
});

test('Alte Sicherungen: alter Store „buchung“ wird ignoriert, fehlendes „buchung2“/„notiz“ ist erlaubt', async () => {
  const db = await freshDb();
  const k = db.newKontakt({ name: 'K' }); await db.put('kontakt', k);
  const snap = JSON.parse(JSON.stringify(db.snapshot()));
  assert.ok(!('buchung' in snap.stores), 'neue Sicherungen enthalten die alte Struktur nicht mehr');
  // Sicherung der alten Struktur: mit „buchung“ (eine Kategorie je Buchung), ohne „buchung2“ und ohne „notiz“
  const cat = [...db.data.buchungskategorie.values()].find((c) => c.art === 'einnahme').id;
  const alt = JSON.parse(JSON.stringify(snap));
  delete alt.stores.buchung2; delete alt.stores.notiz;
  alt.stores.buchung = [{ id: 'a1', datum: '2025-01-02', betrag: 6500, kontaktId: k.id, kategorieId: cat, text: '', created: 1 }];
  await db.put('buchung2', buchung(db, k.id, cat, 100, 'b1')); // lokal vorhandene neue Buchung wird vom Restore ersetzt
  await db.replaceAll(alt);
  assert.equal(db.data.buchung2.size, 0, 'alte Buchungen werden nicht übernommen, keine neuen vorhanden');
  assert.ok(!('buchung' in db.data), 'kein alter Store im Arbeitsspeicher');
  assert.ok(db.data.kontakt.has(k.id));
  // alte Buchung mit unbekannter Kategorie/Kontakt in einer alten Sicherung darf den Restore nicht verhindern
  const kaputt = JSON.parse(JSON.stringify(alt));
  kaputt.stores.buchung = [{ id: 'a2', datum: '2025-01-02', betrag: 1, kontaktId: 'gibts-nicht', kategorieId: 'auch-nicht' }];
  await db.replaceAll(kaputt);
  assert.ok(db.data.kontakt.has(k.id));
  // Sicherung mit neuen Buchungen und altem Store zugleich: neue bleiben erhalten
  const gemischt = JSON.parse(JSON.stringify(snap));
  gemischt.stores.buchung2 = [buchung(db, k.id, cat, 200, 'n1')];
  gemischt.stores.buchung = alt.stores.buchung;
  await db.replaceAll(gemischt);
  assert.deepEqual([...db.data.buchung2.keys()], ['n1']);
  // Pflicht-Tabellen müssen weiterhin vorhanden sein
  const leer = JSON.parse(JSON.stringify(snap)); delete leer.stores.kontakt;
  assert.throws(() => db.validateSnapshot(leer), /unvollständig/);
});

test('Datenbank-Upgrade behält den alten Store „buchung“; er wird nur auf ausdrücklichen Wunsch geleert, neue Buchungen bleiben', async () => {
  const db = await import('../js/db.js');
  db.closeDb();
  await new Promise((res) => { const r = indexedDB.deleteDatabase('kassenbuch'); r.onsuccess = r.onerror = () => res(); });
  // Datenbank in Version 3 anlegen (mit altem Store und einer alten sowie einer neuen Buchung)
  await new Promise((res, rej) => {
    const r = indexedDB.open('kassenbuch', 3);
    r.onupgradeneeded = () => {
      for (const s of ['kontakt', 'kommunikation', 'kundenkategorie', 'buchungskategorie', 'buchung', 'buchung2', 'notiz', 'meta']) r.result.createObjectStore(s, { keyPath: s === 'meta' ? 'key' : 'id' });
      r.transaction.objectStore('buchung').put({ id: 'alt1', datum: '2025-01-01', betrag: 100, kontaktId: 'x', kategorieId: 'y' });
      r.transaction.objectStore('buchung').put({ id: 'alt2', datum: '2025-01-02', betrag: 200, kontaktId: 'x', kategorieId: 'y' });
      r.transaction.objectStore('buchung2').put({ id: 'neu1', datum: '2026-01-01', kontaktId: 'x', positionen: [{ kategorieId: 'y', betrag: 100, stiftung: false }] });
    };
    r.onsuccess = () => { r.result.close(); res(); };
    r.onerror = () => rej(r.error);
  });
  await db.init();
  assert.ok(db.data.buchung2.has('neu1'), 'neue Buchung bleibt');
  assert.ok(!('buchung' in db.data), 'alte Buchungen werden nicht in den Arbeitsspeicher geladen');
  assert.equal(db.altBuchungen.count, 2, 'alter Store bleibt erhalten, Anzahl bekannt');
  assert.ok(!('buchung' in db.snapshot().stores), 'alte Buchungen gehen nicht in neue Sicherungen');
  // Restore einer Sicherung rührt den alten Store nicht an (Testbuchung mit unbekanntem Kontakt vorher entfernen, sonst wäre die Sicherung inkonsistent)
  await db.del('buchung2', 'neu1');
  await db.replaceAll(JSON.parse(JSON.stringify(db.snapshot())));
  assert.equal(db.altBuchungen.count, 2);
  // ausdrücklich löschen
  assert.equal(await db.altBuchungen.loeschen(), 0);
  assert.equal(db.altBuchungen.count, 0);
  // Neustart: weiterhin 0
  db.closeDb(); await db.init();
  assert.equal(db.altBuchungen.count, 0);
});

test('Namensreihenfolge in der Kundenerfassung: Standard Name/Vorname, Wahl bleibt in der Sicherung', async () => {
  const db = await freshDb();
  assert.equal(db.kontaktNameOrder(), 'nv');
  await db.setMeta('kontaktNameOrder', 'vn');
  assert.equal(db.kontaktNameOrder(), 'vn');
  const snap = JSON.parse(JSON.stringify(db.snapshot()));
  assert.equal(snap.settings.kontaktNameOrder, 'vn');
  await db.setMeta('kontaktNameOrder', 'nv');
  await db.replaceAll(snap);
  assert.equal(db.kontaktNameOrder(), 'vn', 'explizit gewählte Reihenfolge wird wiederhergestellt');
  const alt = JSON.parse(JSON.stringify(snap)); delete alt.settings;
  await db.replaceAll(alt);
  assert.equal(db.kontaktNameOrder(), 'nv', 'Sicherung ohne Einstellung: Standard Name/Vorname');
});
