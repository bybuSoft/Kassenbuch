// Datenhaltung: IndexedDB mit Write-Through-Cache im Speicher.
// Tabellen verknüpfen immer über IDs; referenzielle Integrität wird hier sichergestellt.
import { uuid, normalize, collator, chf } from './util.js';

const DB_NAME = 'kassenbuch';
const DB_VERSION = 4; // 2: Store „notiz“, 3: Store „buchung2“ (Buchungen mit mehreren Positionen), 4: alter Store „buchung“ wird nicht mehr verwendet
// „buchung2“: eine Buchung mit mehreren Positionen {kategorieId, betrag, stiftung}. Der frühere Store „buchung“ (eine Kategorie je Buchung)
// wird nicht mehr gelesen und nicht mehr gesichert, seine Daten bleiben aber im Gerät, bis man sie in den Einstellungen ausdrücklich löscht
// (altBuchungen.loeschen). In Sicherungen vorhandene alte Buchungen werden beim Restore ignoriert.
export const STORES = ['kontakt', 'kommunikation', 'kundenkategorie', 'buchungskategorie', 'buchung2', 'notiz'];
/** Tabellen, die in jeder Sicherung vorkommen müssen. Fehlen dürfen „notiz“ (Sicherungen vor 0.32), „buchung2“ (vor der Umstellung auf Positionen)
 *  und der alte Store „buchung“ (wird nicht mehr gelesen). */
const REQUIRED_STORES = STORES.filter((s) => s !== 'notiz' && s !== 'buchung2');
const ALL_STORES = [...STORES, 'meta'];

/** Entwicklermodus (Testdaten): nur im Arbeitsspeicher, gilt bis zum Sperren/Beenden/Schliessen der App. */
export const devMode = { unlocked: false };

/** Cache: je Tabelle eine Map id -> Objekt; meta ist ein einfaches Objekt key -> value */
export const data = {
  kontakt: new Map(), kommunikation: new Map(), kundenkategorie: new Map(),
  buchungskategorie: new Map(), buchung2: new Map(), notiz: new Map(), meta: {},
};

let idb = null;

const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txP = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = () => rej(tx.error);
  tx.onabort = () => rej(tx.error || new Error('Transaktion abgebrochen'));
});

/** Schliesst die Datenbankverbindung (für Tests, damit die Datenbank neu angelegt werden kann). */
export function closeDb() { if (idb) { idb.close(); idb = null; } }

/** Alte Buchungen (früherer Store „buchung“): nur noch Anzahl und ausdrückliches Löschen, kein Lesen der Inhalte. */
export const altBuchungen = {
  count: 0,
  async refresh() {
    if (!idb || !idb.objectStoreNames.contains('buchung')) { this.count = 0; return 0; }
    this.count = await reqP(idb.transaction('buchung', 'readonly').objectStore('buchung').count());
    return this.count;
  },
  /** Leert den alten Store (unwiderruflich); der leere Store bleibt bestehen. */
  async loeschen() {
    if (idb?.objectStoreNames.contains('buchung')) {
      const tx = idb.transaction('buchung', 'readwrite'); const done = txP(tx);
      tx.objectStore('buchung').clear(); await done;
    }
    return this.refresh();
  },
};

export async function init() {
  idb = await new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      for (const s of ALL_STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: s === 'meta' ? 'key' : 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('Datenbank blockiert (andere Instanz offen?)'));
  });
  await loadAll();
  await ensureSeed();
}

async function loadAll() {
  const tx = idb.transaction(ALL_STORES, 'readonly');
  const reqs = ALL_STORES.map((s) => reqP(tx.objectStore(s).getAll()));
  const res = await Promise.all(reqs);
  ALL_STORES.forEach((s, i) => {
    if (s === 'meta') { data.meta = {}; res[i].forEach((m) => { data.meta[m.key] = m.value; }); }
    else { data[s] = new Map(res[i].map((o) => [o.id, o])); }
  });
  await altBuchungen.refresh();
}

/** Mehrere Schreiboperationen atomar. ops: {op:'put'|'del', store, obj|id}. touch: lastChange setzen. */
export async function batch(ops, touch = true) {
  // Testmodus: neu angelegte Daten werden als Test markiert (lassen sich später entfernen)
  const isNew = (o) => o.op === 'put' && !data[o.store].has(o.obj.id) && !o.obj.sys && o.obj.test === undefined;
  const testKontakte = new Set([...data.kontakt.values()].filter((k) => k.test).map((k) => k.id));
  if (data.meta.testMode && devMode.unlocked) {
    // neue Kontakte und Buchungen werden als Test markiert
    for (const o of ops) {
      if ((o.store === 'kontakt' || o.store === 'buchung2') && isNew(o)) { o.obj = { ...o.obj, test: true }; if (o.store === 'kontakt') testKontakte.add(o.obj.id); }
    }
  }
  // Kommunikation ist nur dann Test, wenn der zugehörige Kontakt ein Test-Kontakt ist (nie bei echten Kontakten)
  for (const o of ops) {
    if (o.store === 'kommunikation' && isNew(o) && testKontakte.has(o.obj.kontaktId)) o.obj = { ...o.obj, test: true };
  }
  const stores = new Set(ops.map((o) => o.store));
  if (touch) stores.add('meta');
  const tx = idb.transaction([...stores], 'readwrite');
  const done = txP(tx);
  const now = Date.now();
  for (const o of ops) {
    const os = tx.objectStore(o.store);
    if (o.op === 'put') os.put(o.obj); else os.delete(o.id);
  }
  if (touch) tx.objectStore('meta').put({ key: 'lastChange', value: now });
  await done;
  for (const o of ops) {
    if (o.store === 'meta') {
      if (o.op === 'put') data.meta[o.obj.key] = o.obj.value; else delete data.meta[o.id];
    } else if (o.op === 'put') data[o.store].set(o.obj.id, o.obj);
    else data[o.store].delete(o.id);
  }
  if (touch) data.meta.lastChange = now;
}

export const put = (store, obj, touch = true) => batch([{ op: 'put', store, obj }], touch);
export const del = (store, id, touch = true) => batch([{ op: 'del', store, id }], touch);
export const deviceName = () => data.meta.deviceName || '';
/** Standard-Speicherbutton im Kontaktdialog: 'buchen' (Vorgabe) oder 'zurueck' */
export const kontaktSaveDefault = () => (data.meta.kontaktSaveDefault === 'zurueck' ? 'zurueck' : 'buchen');
/** Reihenfolge der Namensfelder in der Kundenmaske: 'nv' = Name/Vorname (Standard), 'vn' = Vorname/Name. Geht in die Sicherung. */
export const kontaktNameOrder = () => (data.meta.kontaktNameOrder === 'vn' ? 'vn' : 'nv');
export const setMeta = (key, value, touch = false) => put('meta', { key, value }, touch);
/** Filtereinstellungen je Bildschirm (Kassenbuch, Auswertungen): liegen in meta.filters, gehen in die Sicherung und werden beim Restore wiederhergestellt. */
export const getFilter = (name) => ({ ...(data.meta.filters?.[name] || {}) });
/** Der Arbeitsspeicher wird sofort aktualisiert (nicht erst nach dem Schreiben in die Datenbank): Screens zeichnen direkt nach dem Klick neu und lesen die Filter wieder aus dem Cache. */
export const saveFilter = (name, obj) => {
  const filters = { ...(data.meta.filters || {}), [name]: obj };
  data.meta.filters = filters;
  return setMeta('filters', filters);
};

// ---- Stammdaten / Seed --------------------------------------------------
export const DEFAULT_KUNDENKATEGORIEN = ['Maria', 'Michael', 'Externe'];
export const DEFAULT_EINNAHMEN = ['Podologie', 'Verkauf']; // „Stiftung“ ist seit der Umstellung keine Kategorie mehr, sondern eine Zahlungsart je Position
export const DEFAULT_AUSGABEN = ['Waren/Material', 'Miete Lokal', 'Miete Parkplatz', 'Strom', 'Versicherungen', 'Telefon',
  'IT', 'Beiträge/Spenden', 'Treuhand/Beratung', 'Werbung', 'Verpflegung', 'Spesen'];

const blankKontakt = () => ({
  id: uuid(), istLieferant: false, geschlecht: '', anrede: '', vorname: '', name: '', name1: '', name2: '', geburtsdatum: '',
  strasse: '', plz: '', ort: '', kategorieId: null, stock: '', diabetes: false, antikoaguliert: false, allergien: false,
  hiv: false, haemophilie: false, notizen: '', sys: null, created: Date.now(),
});
export const newKontakt = (over = {}) => ({ ...blankKontakt(), ...over });

async function ensureSeed() {
  const ops = [];
  if (!data.meta.seeded) {
    DEFAULT_KUNDENKATEGORIEN.forEach((name) => ops.push({ op: 'put', store: 'kundenkategorie', obj: { id: uuid(), name } }));
    DEFAULT_EINNAHMEN.forEach((name) => ops.push({ op: 'put', store: 'buchungskategorie', obj: { id: uuid(), name, art: 'einnahme' } }));
    DEFAULT_AUSGABEN.forEach((name) => ops.push({ op: 'put', store: 'buchungskategorie', obj: { id: uuid(), name, art: 'ausgabe' } }));
    ops.push({ op: 'put', store: 'meta', obj: { key: 'seeded', value: true } });
  }
  ops.push(...systemKontaktOps());
  if (ops.length) await batch(ops, false);
}

/** Systemkontakte: eigene Firma (änderbar, nicht löschbar) und Dummies für gelöschte Kontakte. Liefert die fehlenden Kontakte. */
function missingSystemKontakte(kontakte = data.kontakt.values()) {
  const have = new Set([...kontakte].map((k) => k.sys).filter(Boolean));
  const out = [];
  if (!have.has('eigene')) out.push(newKontakt({ sys: 'eigene', istLieferant: true, name1: 'Marlene Nebel Body & Care', strasse: 'Landstrasse 13', plz: '3904', ort: 'Naters' }));
  if (!have.has('dummyKunde')) out.push(newKontakt({ sys: 'dummyKunde', name: 'Gelöschter Kunde' }));
  if (!have.has('dummyLieferant')) out.push(newKontakt({ sys: 'dummyLieferant', istLieferant: true, name1: 'Gelöschter Lieferant' }));
  return out;
}
const systemKontaktOps = () => missingSystemKontakte().map((obj) => ({ op: 'put', store: 'kontakt', obj }));

// ---- Abfragen -------------------------------------------------------------
export const kontaktName = (k) => (k ? (k.istLieferant ? [k.name1, k.name2] : [k.vorname, k.name]).filter(Boolean).join(' ').trim() : '');
/** Anzeigename für Listen: Kunden als „Nachname Vorname“ */
export const kontaktListName = (k) => (k && !k.istLieferant ? [k.name, k.vorname].filter(Boolean).join(' ').trim() : kontaktName(k));
export const sysKontakt = (sys) => [...data.kontakt.values()].find((k) => k.sys === sys);
export const eigene = () => sysKontakt('eigene');
export const isDummy = (k) => k && (k.sys === 'dummyKunde' || k.sys === 'dummyLieferant');
export const commsOf = (kontaktId) => [...data.kommunikation.values()].filter((c) => c.kontaktId === kontaktId);
export const kontaktSortKey = (k) => (k.istLieferant ? kontaktName(k) : `${k.name || ''} ${k.vorname || ''}`.trim());
/** Vergleich: Kunden nach Nachname, dann Vorname; Lieferanten nach Name */
export const compareKontakte = (a, b) => (a.istLieferant || b.istLieferant
  ? collator.compare(kontaktSortKey(a), kontaktSortKey(b))
  : collator.compare(a.name || '', b.name || '') || collator.compare(a.vorname || '', b.vorname || ''));
export const sortKontakte = (arr) => arr.sort(compareKontakte);
export const kontakteList = (lieferant, includeSys = false) =>
  sortKontakte([...data.kontakt.values()].filter((k) => k.istLieferant === lieferant && (includeSys ? true : !isDummy(k))));
export const kategorienList = (store, art) =>
  [...data[store].values()].filter((c) => !art || c.art === art).sort((a, b) => collator.compare(a.name, b.name));
/** Buchungen (neue Struktur), jüngste zuerst: nach Buchungsdatum, innerhalb nach Erfassungszeitpunkt */
export const buchungenList = () =>
  [...data.buchung2.values()].sort((a, b) => (a.datum === b.datum ? (b.created || 0) - (a.created || 0) : a.datum < b.datum ? 1 : -1));

/** Stiftung ist keine Buchungskategorie mehr (nur noch Zahlungsart): die alte Kategorie bleibt für die Migration bestehen, wird aber nicht mehr angeboten. */
export const isStiftungKat = (c) => !!c && c.art === 'einnahme' && normalize(c.name) === 'stiftung';
/** Kategorien für die Erfassung und Filter (ohne die alte Kategorie „Stiftung“) */
export const erfassKategorien = (art) => kategorienList('buchungskategorie', art).filter((c) => !isStiftungKat(c));

/** Summe einer Buchung (Positionen) */
export const posSum = (b) => (b.positionen || []).reduce((s, p) => s + p.betrag, 0);
export const posBar = (b) => (b.positionen || []).filter((p) => !p.stiftung).reduce((s, p) => s + p.betrag, 0);
export const posStiftung = (b) => (b.positionen || []).filter((p) => p.stiftung).reduce((s, p) => s + p.betrag, 0);
export const hasStiftung = (b) => (b.positionen || []).some((p) => p.stiftung);
/** Auswertungen rechnen je Position: jede Position wird zu einer Zeile {…Buchung, kategorieId, betrag, stiftung} (ohne positionen) */
export const zeilenOf = (b) => (b.positionen || []).map((p) => { const { positionen, ...rest } = b; return { ...rest, buchungId: b.id, kategorieId: p.kategorieId, betrag: p.betrag, stiftung: !!p.stiftung }; });
export const zeilen = (bs) => bs.flatMap(zeilenOf);
/** Art einer Buchung (Einnahme/Ausgabe): nach der Kategorie der ersten Position */
export const artOfBuchung = (b) => { const p = (b.positionen || [])[0]; return p ? artOf({ kategorieId: p.kategorieId, betrag: p.betrag }) : artOfKontakt(data.kontakt.get(b.kontaktId) || {}); };
/** Kurztext der Positionen für Listen: „Podologie · Stiftung“ bzw. „Podologie 91.00 (Stiftung) + Verkauf 25.00“ */
export function posText(b, ps = b.positionen || []) {
  const nm = (p) => data.buchungskategorie.get(p.kategorieId)?.name || '?';
  if (ps.length === 1) return `${nm(ps[0])}${ps[0].stiftung ? ' (Stiftung)' : ''}`;
  return ps.map((p) => `${nm(p)} ${chf(p.betrag)}${p.stiftung ? ' (Stiftung)' : ''}`).join(' + ');
}
/** Art einer Zeile (Position, siehe zeilen()) als Einnahme/Ausgabe ergibt sich aus der Buchungskategorie; Vorzeichen des Betrags (Gutschrift/Rückzahlung) ändert sie nicht. */
export const artOf = (b) => data.buchungskategorie.get(b.kategorieId)?.art || (b.betrag < 0 ? 'ausgabe' : 'einnahme');
export const artOfKontakt = (k) => (k.istLieferant ? 'ausgabe' : 'einnahme');

export function kategorieInUse(store, id) {
  if (store === 'kundenkategorie') return [...data.kontakt.values()].some((k) => k.kategorieId === id);
  return [...data.buchung2.values()].some((b) => (b.positionen || []).some((p) => p.kategorieId === id));
}

/** Mögliche Dubletten: gleicher Name UND (gleiche PLZ ODER gemeinsame Telefonnummer ODER gemeinsame E-Mail-Adresse ODER bei einem der Einträge keine weiteren Daten). */
export function findDuplicates(k, comms) {
  const nm = normalize(kontaktName(k));
  if (!nm) return [];
  const digits = (s) => String(s).replace(/\D/g, '');
  const mailKey = (s) => String(s).trim().toLowerCase();
  const phones = new Set(comms.filter((c) => c.typ === 'tel').map((c) => digits(c.wert)).filter(Boolean));
  const mails = new Set(comms.filter((c) => c.typ === 'mail').map((c) => mailKey(c.wert)).filter(Boolean));
  return [...data.kontakt.values()].filter((o) => {
    if (o.id === k.id || o.sys || o.istLieferant !== k.istLieferant) return false;
    if (normalize(kontaktName(o)) !== nm) return false;
    const samePlz = (o.plz || '').trim() === (k.plz || '').trim();
    const oc = commsOf(o.id);
    const samePhone = oc.some((c) => c.typ === 'tel' && phones.has(digits(c.wert)));
    const sameMail = oc.some((c) => c.typ === 'mail' && mails.has(mailKey(c.wert)));
    // Ohne weitere Daten (nur Name) bei einem der beiden Einträge lässt sich nichts ausschliessen: ebenfalls warnen
    const noData = (x, xc) => !(x.plz || '').trim() && !(x.ort || '').trim() && !(x.strasse || '').trim() && !xc.length;
    return samePlz || samePhone || sameMail || noData(k, comms) || noData(o, oc);
  });
}

/** Mögliche doppelte Buchung: gleicher Kontakt, gleiches Datum und gleiche Summe (ohne die Buchung selbst). */
export const findDuplicateBuchungen = (b) =>
  [...data.buchung2.values()].filter((o) => o.id !== b.id && o.kontaktId === b.kontaktId && o.datum === b.datum && posSum(o) === posSum(b));

export const buchungenOf = (kontaktId) => [...data.buchung2.values()].filter((b) => b.kontaktId === kontaktId);

/** Kontakt löschen: Buchungen bleiben erhalten und werden dem Dummy-Kontakt zugeordnet. */
export async function deleteKontakt(id) {
  const k = data.kontakt.get(id);
  if (!k || k.sys) throw new Error('Dieser Kontakt kann nicht gelöscht werden.');
  const dummy = sysKontakt(k.istLieferant ? 'dummyLieferant' : 'dummyKunde');
  const ops = [];
  buchungenOf(id).forEach((b) => ops.push({ op: 'put', store: 'buchung2', obj: { ...b, kontaktId: dummy.id } }));
  commsOf(id).forEach((c) => ops.push({ op: 'del', store: 'kommunikation', id: c.id }));
  ops.push({ op: 'del', store: 'kontakt', id });
  await batch(ops);
}

// ---- Notizen -------------------------------------------------------------
/** Neue Notiz: Titel, Text (Punkte mit „• “) und Bilder (Data-URLs, damit sie unverändert in der Sicherung mitgehen). */
export const newNotiz = (over = {}) => ({ id: uuid(), titel: '', text: '', bilder: [], created: Date.now(), modified: Date.now(), ...over });
export const notizenList = () => [...data.notiz.values()].sort((a, b) => (b.modified || 0) - (a.modified || 0));

// ---- Snapshot / Restore ----------------------------------------------------
export function snapshot() {
  const stores = {};
  STORES.forEach((s) => { stores[s] = [...data[s].values()]; });
  return { app: 'kassenbuch', schema: 2, createdAt: Date.now(), lastChange: data.meta.lastChange || 0, filters: data.meta.filters || {}, settings: { kontaktNameOrder: kontaktNameOrder() }, stores };
}

export function validateSnapshot(snap) {
  if (!snap || snap.app !== 'kassenbuch' || !snap.stores) throw new Error('Das ist keine Kassenbuch-Datensicherung.');
  for (const s of REQUIRED_STORES) if (!Array.isArray(snap.stores[s])) throw new Error(`Datensicherung unvollständig (${s}).`);
  const ids = (s) => new Set(snap.stores[s].map((o) => o.id));
  const kon = ids('kontakt'), kk = ids('kundenkategorie'), bk = ids('buchungskategorie');
  for (const b of snap.stores.buchung2 || []) {
    if (!kon.has(b.kontaktId) || !Array.isArray(b.positionen) || !b.positionen.length || b.positionen.some((p) => !bk.has(p.kategorieId) || !Number.isInteger(p.betrag))) throw new Error('Datensicherung inkonsistent (Buchung ohne Kontakt/Positionen).');
  }
  for (const c of snap.stores.kommunikation) if (!kon.has(c.kontaktId)) throw new Error('Datensicherung inkonsistent (Kommunikation ohne Kontakt).');
  for (const k of snap.stores.kontakt) if (k.kategorieId && !kk.has(k.kategorieId)) throw new Error('Datensicherung inkonsistent (Kundenkategorie).');
}

/** Schreibt Tabellen und Meta-Werte in EINER Transaktion: entweder ganz oder gar nicht (bei jedem Fehler Abbruch/Rollback). */
async function writeAll(stores, metaPut, metaDel) {
  const tx = idb.transaction([...STORES, 'meta'], 'readwrite');
  const done = txP(tx);
  done.catch(() => {}); // Fehler wird unten ausgewertet, kein „unhandled rejection“
  try {
    for (const s of STORES) {
      const os = tx.objectStore(s);
      os.clear();
      (stores[s] || []).forEach((o) => os.put(o));
    }
    const m = tx.objectStore('meta');
    for (const [key, value] of Object.entries(metaPut)) m.put({ key, value });
    for (const key of metaDel) m.delete(key);
  } catch (e) {
    try { tx.abort(); } catch { /* bereits beendet */ }
    await done.catch(() => {});
    throw e;
  }
  await done;
}

/** Nur für Tests: wird nach dem Schreiben vor dem Neuladen aufgerufen (Fehler simulieren). */
export const testHooks = { afterWrite: null };
const reload = async () => { await testHooks.afterWrite?.(); await loadAll(); };

/** Ersetzt alle lokalen Daten vollständig durch die Sicherung (PIN bleibt lokal erhalten).
 *  Alles oder nichts: bei jedem Fehler bleibt der bisherige Stand (Datenbank und Arbeitsspeicher) erhalten.
 *  Ein Fehler mit `fatal = true` bedeutet: Rollback nicht möglich, die App muss neu geladen werden. */
export async function replaceAll(snap) {
  validateSnapshot(snap);
  // Neuer Stand inkl. Systemkontakte, alles in einer Transaktion
  const stores = {};
  STORES.forEach((s) => { stores[s] = snap.stores[s] || []; });
  stores.kontakt = [...stores.kontakt, ...missingSystemKontakte(stores.kontakt)];
  const metaPut = {
    lastChange: snap.lastChange || 0, lastBackup: Date.now(), seeded: true,
    filters: snap.filters && typeof snap.filters === 'object' ? snap.filters : {},
    syncedTo: snap.createdAt,
    kontaktNameOrder: snap.settings?.kontaktNameOrder === 'vn' ? 'vn' : 'nv',
  };
  // Stand vor dem Restore (für Rollback); die betroffenen Meta-Schlüssel ergeben sich aus metaPut
  const prevStores = {};
  STORES.forEach((s) => { prevStores[s] = [...data[s].values()]; });
  const prevMeta = {}, prevDel = [];
  for (const k of Object.keys(metaPut)) { if (k in data.meta) prevMeta[k] = data.meta[k]; else prevDel.push(k); }

  try { await writeAll(stores, metaPut, []); }
  catch (e) {
    // Transaktion abgebrochen: Datenbank und Arbeitsspeicher sind unverändert, kein Rollback nötig
    throw new Error(`Die Sicherung wurde nicht eingespielt, die bisherigen Daten sind unverändert (${e.message}).`);
  }
  try { await reload(); }
  catch (e) {
    // Neuer Stand ist geschrieben, aber nicht geladen: Rollback auf den Stand vor dem Restore
    try { await writeAll(prevStores, prevMeta, prevDel); await reload(); }
    catch (e2) {
      console.error('Rollback fehlgeschlagen', e2);
      throw Object.assign(new Error(`Die Sicherung konnte nicht vollständig eingespielt werden (${e.message}) und der Rollback ist fehlgeschlagen (${e2.message}). Die App wird neu geladen.`), { fatal: true });
    }
    throw new Error(`Die Sicherung wurde nicht eingespielt, die bisherigen Daten wurden wiederhergestellt (${e.message}).`);
  }
}

export const isEmpty = () => data.buchung2.size === 0 && ![...data.kontakt.values()].some((k) => !k.sys);
export const hasUnsavedChanges = () => (data.meta.lastChange || 0) > (data.meta.lastBackup || 0);
