// Auswertungen: Perioden, Kundenkategorien, Seniorenzentrum-Liste, Treuhänder-Export (Excel)
import * as db from './db.js';
import { h, chf, today, isoDate, fmtDate, fmtDateTime, monthOf, monthLabel, monthShort, lastDayOfMonth, shiftMonth, saveBlob, collator } from './util.js';
import { field, checkField, segmented, toast, printNode } from './ui.js';
import { buildXlsx, XLSX_MIME } from './xlsx.js';
import { periodBar } from './periodbar.js';
import { nav } from './nav.js';
import { ALTE_BUCHUNGEN } from './features.js';

const state = {
  tab: 'perioden',
  custom: false, from: '', to: '',
  vj: false, level: 'monat', year: '',
};
const FKEYS = ['tab', 'custom', 'from', 'to', 'vj', 'level', 'year'];
let senKats = null; // Auswahl der Kundenliste: wird nicht gespeichert, Vorgabe alle Kategorien (null = Vorgabe)
let senZahl = 'stiftung'; // Zahlungsart der Kundenliste: 'stiftung' (Vorgabe), 'alle' oder 'bar'; nicht gespeichert
let senSum = true; // Kundenliste: Beträge je Kunde und Tag zusammenfassen (Vorgabe ja); nicht gespeichert
let senAlt = false; // Kundenliste: Datenquelle alt (Store „buchung“, vor der Migration); nur wählbar, solange es beide Datenstrukturen gibt
let senKatsAlt = null; // Kategorienauswahl für die alten Daten (Vorgabe Stiftung)
/** Beim Öffnen der Auswertungen und beim Reiterwechsel zurück auf die Vorgabe */
export const resetAuswertungen = () => { senKats = null; senZahl = 'stiftung'; senSum = true; senAlt = false; senKatsAlt = null; };
const saveState = () => db.saveFilter('auswertungen', Object.fromEntries(FKEYS.map((k) => [k, state[k]]))); // Filter werden mitgesichert
const opened = new Set(); // aufgeklappte Drilldown-Zeilen (Schlüssel = Lieferant)
const REPORTS = [
  ['perioden', 'Perioden'], ['kategorien', 'Kategorien'], ['senioren', 'Kundenliste'], ['treuhaender', 'Treuhänder'],
];

const inRange = (b) => b.datum >= state.from && b.datum <= state.to;
const sum = (arr) => arr.reduce((s, b) => s + b.betrag, 0);
const th = (...c) => h('thead', {}, h('tr', {}, ...c.map((x, i) => h('th', { class: x.num ? 'num' : '' }, x.t ?? x))));

export function auswertungenScreen() {
  Object.assign(state, db.getFilter('auswertungen'));
  if (!state.custom) { // Vorgabe: aktueller Monat, bei der Kundenliste der Vormonat
    const mo = state.tab === 'senioren' ? shiftMonth(monthOf(today()), -1) : monthOf(today());
    state.from = `${mo}-01`; state.to = lastDayOfMonth(mo);
  } // nach Monatswechsel wieder der aktuelle Monat
  const tabs = segmented(REPORTS.map(([value, label]) => ({ value, label })), state.tab, (v) => { state.tab = v; resetAuswertungen(); saveState(); nav.refresh(); });
  tabs.classList.add('compact');
  const body = { perioden, kategorien, senioren, treuhaender }[state.tab]();
  const vjBtn = state.tab === 'perioden' || state.tab === 'kategorien'
    ? h('button', { type: 'button', class: `btn small toggle${state.vj ? ' on' : ''}`, 'aria-pressed': String(state.vj), title: 'Vorjahresvergleich', onclick: () => { state.vj = !state.vj; saveState(); nav.refresh(); } }, 'VJ-Vergleich') : null;
  const bar = state.tab === 'treuhaender' ? yearBar() : periodBar({ from: state.from, to: state.to, extra: vjBtn, onSet: (f, t) => { state.from = f; state.to = t; state.custom = true; saveState(); nav.refresh(); } });
  // Kopfbereich (Reiter + Periode) bleibt beim Scrollen stehen
  return {
    title: 'Auswertungen', back: 'menu',
    actions: body._print ? [h('button', { class: 'btn', onclick: body._print }, 'Drucken / PDF')] : [],
    node: h('div', { class: 'stack' }, h('div', { class: 'sticky-head' }, tabs, bar), body),
  };
}

/** Treuhänder: immer ein ganzes Jahr (Vorgabe: Vorjahr) */
function yearBar() {
  const cy = new Date().getFullYear();
  const years = new Set([cy, cy - 1, +selYear(), ...db.buchungenList().map((b) => +b.datum.slice(0, 4))]);
  const sel = h('select', { 'aria-label': 'Jahr', onchange: () => { state.year = sel.value; saveState(); nav.refresh(); } }, ...[...years].sort((a, b) => b - a).map((y) => h('option', { value: String(y) }, String(y))));
  sel.value = selYear();
  return field('Jahr', sel);
}

// ---- Vorjahresvergleich (optional) -------------------------------------------------------
const shiftYear = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return isoDate(new Date(y - 1, m - 1, Math.min(d, new Date(y - 1, m, 0).getDate())));
};
const prevRange = (b) => b.datum >= shiftYear(state.from) && b.datum <= shiftYear(state.to);

/** Tabelle mit optionaler Vorjahresspalte. rows: [name, aktuell, vorjahr, [anzahl]] */
function compareTable(title, firstCol, rows, cls, { count = false } = {}) {
  const vj = state.vj;
  const tot = rows.reduce((t, r) => [t[0] + r[1], t[1] + r[2]], [0, 0]);
  const diff = (a, b) => h('td', { class: `num ${(a - b >= 0) === (cls !== 'out') ? 'in' : 'out'}` }, `${a - b > 0 ? '+' : ''}${chf(a - b)}`);
  return h('div', { class: 'card' }, h('h3', {}, title),
    h('table', { class: 'tbl amt' },
      th(firstCol, ...(count ? [{ t: 'Anzahl', num: 1 }] : []), { t: 'Betrag', num: 1 }, ...(vj ? [{ t: 'Vorjahr', num: 1 }, { t: 'Diff.', num: 1 }] : [])),
      h('tbody', {}, ...rows.flatMap(([n, v, p, c, kids, key]) => {
        const cells = (cnt, vv, pp) => [...(count ? [h('td', { class: 'num' }, cnt ?? '')] : []), h('td', { class: 'num' }, chf(vv)), ...(vj ? [h('td', { class: 'num' }, chf(pp)), diff(vv, pp)] : [])];
        const main = h('tr', {}, h('td', {}, n), ...cells(c, v, p));
        if (!kids || !kids.length) return [main];
        const kidRows = kids.map(([kn, kv, kp, kc]) => { const r = h('tr', { class: 'kid' }, h('td', {}, kn), ...cells(kc, kv, kp)); r.hidden = !opened.has(key); return r; });
        main.classList.add('drill'); main.title = 'Antippen: Aufteilung nach Kategorie';
        main.classList.toggle('open', opened.has(key));
        Object.entries({ tabindex: '0', role: 'button', 'aria-expanded': String(opened.has(key)) }).forEach(([a, b]) => main.setAttribute(a, b));
        const toggle = () => { // aufgeklappte Zeilen bleiben beim Neuzeichnen (z. B. VJ-Vergleich) offen
          const open = !opened.has(key); if (open) opened.add(key); else opened.delete(key);
          main.classList.toggle('open', open); main.setAttribute('aria-expanded', String(open)); kidRows.forEach((r) => { r.hidden = !open; });
        };
        main.addEventListener('click', toggle);
        main.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        return [main, ...kidRows];
      }),
        h('tr', { class: 'total' }, h('td', {}, 'Total'), ...(count ? [h('td', {})] : []), h('td', { class: `num ${cls}` }, chf(tot[0])),
          ...(vj ? [h('td', { class: 'num' }, chf(tot[1])), diff(tot[0], tot[1])] : [])))));
}

/** Gruppiert Buchungen (aktuell/Vorjahr) nach keyFn und liefert [name, summe, vorjahr, anzahl] */
function groupRows(cur, prev, keyFn, nameFn) {
  const m = new Map();
  // o: [aktuell, Vorjahr, Menge der Buchungen (Anzahl zählt Buchungen, nicht Positionen)]
  const add = (arr, i) => arr.forEach((b) => { const k = keyFn(b); const o = m.get(k) || [0, 0, new Set()]; o[i] += db.artOf(b) === 'ausgabe' ? -b.betrag : b.betrag; if (i === 0) o[2].add(b.buchungId); m.set(k, o); });
  add(cur, 0); if (state.vj) add(prev, 1);
  return [...m].map(([k, o]) => [nameFn(k), o[0], o[1], o[2].size]).sort((a, b) => collator.compare(a[0], b[0]));
}

// ---- Perioden ---------------------------------------------------------------
function perioden() {
  const all = db.zeilen(db.buchungenList());
  const bs = all.filter(inRange), pv = state.vj ? all.filter(prevRange) : [];
  const isE = (b) => db.artOf(b) === 'einnahme', isA = (b) => db.artOf(b) === 'ausgabe';
  const ein = sum(bs.filter(isE)), aus = -sum(bs.filter(isA));
  const pein = sum(pv.filter(isE)), paus = -sum(pv.filter(isA));
  const catName = (id) => db.data.buchungskategorie.get(id)?.name || '?';
  const byCat = (art) => groupRows(bs.filter((b) => db.artOf(b) === art), pv.filter((b) => db.artOf(b) === art), (b) => b.kategorieId, catName);
  const sm = (label, v, p, cls) => h('div', {}, h('span', { class: 'muted' }, label), h('strong', { class: cls }, chf(v)), state.vj ? h('span', { class: 'muted' }, `Vorjahr ${chf(p)}`) : null);
  const months = new Map();
  const addM = (arr, vj) => arr.forEach((b) => {
    const mo = vj ? `${+monthOf(b.datum).slice(0, 4) + 1}${monthOf(b.datum).slice(4)}` : monthOf(b.datum);
    const o = months.get(mo) || { e: 0, a: 0, pe: 0, pa: 0 };
    if (db.artOf(b) === 'einnahme') o[vj ? 'pe' : 'e'] += b.betrag; else o[vj ? 'pa' : 'a'] -= b.betrag;
    months.set(mo, o);
  });
  addM(bs, false); addM(pv, true);
  const monthRows = [...months].sort().filter(([, o]) => o.e || o.a || !state.vj).map(([mo, o]) => h('tr', {}, h('td', {}, monthShort(mo)),
    h('td', { class: 'num' }, chf(o.e)), h('td', { class: 'num' }, chf(o.a)), h('td', { class: 'num' }, chf(o.e - o.a)),
    ...(state.vj ? [h('td', { class: 'num' }, chf(o.pe - o.pa))] : [])));
  return h('div', { class: 'stack' },
    h('div', { class: 'summary' }, sm('Einnahmen (Kunden)', ein, pein, 'in'), sm('Ausgaben (Lieferanten)', aus, paus, 'out'), sm('Saldo', ein - aus, pein - paus, '')),
    compareTable('Einnahmen (Kunden) nach Kategorie', 'Kategorie', byCat('einnahme'), 'in'),
    compareTable('Ausgaben (Lieferanten) nach Kategorie', 'Kategorie', byCat('ausgabe'), 'out'),
    compareTable('Einnahmen (Kunden) nach Zahlungsart', 'Zahlungsart', groupRows(bs.filter(isE), pv.filter(isE), (b) => (b.stiftung ? 'Stiftung' : 'Bar'), (n) => n), 'in'),
    h('div', { class: 'card' }, h('h3', {}, 'Nach Monat'),
      h('table', { class: 'tbl amt' }, th('Monat', { t: 'Einnahmen', num: 1 }, { t: 'Ausgaben', num: 1 }, { t: 'Saldo', num: 1 }, ...(state.vj ? [{ t: 'Saldo Vorjahr', num: 1 }] : [])), h('tbody', {}, ...monthRows))));
}

// ---- Kategorien: Kunden (nach Kundenkategorie) und Lieferanten (nach Lieferant) -----------------
function kategorien() {
  const all = db.zeilen(db.buchungenList());
  const sel = (arr) => arr.filter((b) => db.artOf(b) === 'einnahme');
  const lie = (arr) => arr.filter((b) => db.artOf(b) === 'ausgabe');
  const cur = all.filter(inRange), prev = state.vj ? all.filter(prevRange) : [];
  const katOf = (b) => db.data.kontakt.get(b.kontaktId)?.kategorieId || '';
  const kundenRows = groupRows(sel(cur), sel(prev), katOf, (id) => (id ? db.data.kundenkategorie.get(id)?.name || '?' : '(ohne Kategorie)'));
  const catName = (id) => db.data.buchungskategorie.get(id)?.name || '?';
  // Je Lieferant (nach Kontakt-ID) eine Zeile mit Drilldown nach Buchungskategorie
  const liefName = (id) => db.kontaktName(db.data.kontakt.get(id)) || '?';
  const lieferantRows = [...new Set([...lie(cur), ...lie(prev)].map((b) => b.kontaktId))].map((id) => {
    const of = (arr) => arr.filter((b) => b.kontaktId === id);
    const [row] = groupRows(of(lie(cur)), of(lie(prev)), () => id, liefName);
    row[4] = groupRows(of(lie(cur)), of(lie(prev)), (b) => b.kategorieId, catName);
    row[5] = id;
    return row;
  }).sort((x, y) => collator.compare(x[0], y[0]));
  return h('div', { class: 'stack' },
    compareTable('Kunden: Einnahmen nach Kundenkategorie', 'Kategorie', kundenRows, 'in', { count: true }),
    compareTable('Lieferanten: Ausgaben nach Lieferant (antippen für Kategorien)', 'Lieferant', lieferantRows, 'out', { count: true }));
}

// ---- Kundenliste (z. B. Seniorenzentrum): Vorname, Name, Betrag, gruppiert nach Tag, Total pro Monat ---------
function senioren() {
  // Datenquelle: neu (Positionen) oder alt (vor der Migration). Die Wahl gibt es nur, solange beide Datenstrukturen vorhanden sind.
  const both = ALTE_BUCHUNGEN && db.data.buchung.size > 0;
  const alt = both && senAlt;
  // Alte Daten: Kategorie je Buchung inkl. „Stiftung“ (Vorgabe Stiftung). Neue Daten: Kategorien ohne Stiftung, Zahlungsart je Position.
  const kats = alt ? db.kategorienList('buchungskategorie', 'einnahme') : db.erfassKategorien('einnahme');
  // Mehrfachauswahl, nicht gespeichert; Vorgabe neu: alle Einnahme-Kategorien und Zahlungsart Stiftung
  let sel = alt ? senKatsAlt : senKats;
  if (!sel) sel = alt ? (kats.some((c) => c.name === 'Stiftung') ? kats.filter((c) => c.name === 'Stiftung') : kats.slice(0, 1)).map((c) => c.id) : kats.map((c) => c.id);
  sel = sel.filter((id) => kats.some((c) => c.id === id));
  if (alt) senKatsAlt = sel; else senKats = sel;
  const chosen = new Set(sel);
  const setKats = (ids) => { if (alt) senKatsAlt = ids; else senKats = ids; nav.refresh(); };
  const allOn = kats.length > 0 && kats.every((c) => chosen.has(c.id));
  const kboxes = [checkField('Alle', h('input', { type: 'checkbox', checked: allOn, onchange: (e) => setKats(e.target.checked ? kats.map((c) => c.id) : []) })),
    ...kats.map((c) => checkField(c.name, h('input', { type: 'checkbox', checked: chosen.has(c.id), onchange: (e) => setKats(kats.filter((x) => (x.id === c.id ? e.target.checked : chosen.has(x.id))).map((x) => x.id)) })))];
  const zahlSel = segmented([{ value: 'stiftung', label: 'Stiftung' }, { value: 'bar', label: 'Bar' }, { value: 'alle', label: 'Alle' }], senZahl, (v) => { senZahl = v; nav.refresh(); });
  // Zusammengefasst: eine Zeile je Kunde und Tag, ohne Kategorie und Zahlungsart
  const multi = chosen.size > 1 && !senSum;
  const showZahl = !alt && senZahl === 'alle' && !senSum;
  const quelle = alt ? db.altBuchungenList() : db.zeilen(db.buchungenList());
  const bs = quelle.filter(inRange).filter((b) => db.artOf(b) === 'einnahme' && chosen.has(b.kategorieId)
    && (alt || senZahl === 'alle' || (senZahl === 'stiftung') === b.stiftung))
    .sort((a, b) => (a.datum < b.datum ? -1 : a.datum > b.datum ? 1 : (a.created || 0) - (b.created || 0)));
  const out = h('div', { class: 'report' });
  const katName = allOn ? 'alle Buchungskategorien' : kats.filter((c) => chosen.has(c.id)).map((c) => c.name).join(', ');
  const zahlName = { stiftung: 'Zahlungsart Stiftung', bar: 'Zahlungsart bar', alle: 'alle Zahlungsarten' }[senZahl];
  const eig = db.eigene();
  out.append(h('p', {}, h('strong', {}, db.kontaktName(eig))), h('h3', {}, `Kundenliste${katName ? ` ${katName}` : ''}${alt ? ' – alte Daten' : ` – ${zahlName}`}`),
    h('p', { class: 'muted' }, `${fmtDate(state.from)} – ${fmtDate(state.to)}`, h('br'), `Erstellt: ${fmtDateTime(Date.now())}`));
  if (!chosen.size) out.append(h('p', { class: 'muted' }, 'Bitte mindestens eine Buchungskategorie wählen.'));
  else if (!bs.length) out.append(h('p', { class: 'muted' }, alt ? 'Keine alten Buchungen für die gewählten Buchungskategorien im gewählten Zeitraum.' : 'Keine Buchungen für die gewählten Buchungskategorien und die Zahlungsart im gewählten Zeitraum.'));
  else {
    // je Kunde eine Gruppe (Name, Vorname), darin Positionen nach Datum aufsteigend, mit Zwischensumme
    const groups = new Map();
    bs.forEach((b) => { (groups.get(b.kontaktId) || groups.set(b.kontaktId, []).get(b.kontaktId)).push(b); });
    const list = [...groups].map(([id, arr]) => ({ k: db.data.kontakt.get(id) || {}, arr }))
      .sort((x, y) => db.compareKontakte(x.k, y.k));
    const cols = 2 + (multi ? 1 : 0) + (showZahl ? 1 : 0);
    const rows = [];
    for (const { k, arr } of list) {
      const kat = db.data.kundenkategorie.get(k.kategorieId)?.name;
      const info = [kat, k.stock ? `Stock ${k.stock}` : ''].filter(Boolean).join(' · ');
      rows.push(h('tr', { class: 'daytr' }, h('td', { colspan: cols }, [[k.name, k.vorname].filter(Boolean).join(' ') || db.kontaktName(k), info].filter(Boolean).join(' – '))));
      // je Kunde und Tag eine Zeile mit der Summe (nur Datum und Betrag), sonst jede Position einzeln
      const lines = senSum ? [...arr.reduce((m, b) => m.set(b.datum, (m.get(b.datum) || 0) + b.betrag), new Map())].map(([datum, betrag]) => ({ datum, betrag })) : arr;
      lines.forEach((b) => rows.push(h('tr', {}, h('td', {}, fmtDate(b.datum)), ...(multi ? [h('td', {}, db.data.buchungskategorie.get(b.kategorieId)?.name || '?')] : []),
        ...(showZahl ? [h('td', {}, b.stiftung ? 'Stiftung' : 'Bar')] : []), h('td', { class: 'num' }, chf(b.betrag)))));
      rows.push(h('tr', { class: 'total' }, h('td', { colspan: cols - 1 }, 'Total'), h('td', { class: 'num' }, chf(sum(arr)))));
    }
    rows.push(h('tr', { class: 'total' }, h('td', { colspan: cols - 1 }, `Gesamttotal (${list.length} Kunde${list.length === 1 ? '' : 'n'})`), h('td', { class: 'num' }, chf(sum(bs)))));
    out.append(h('table', { class: 'tbl amt' }, th('Datum', ...(multi ? ['Buchungskategorie'] : []), ...(showZahl ? ['Zahlungsart'] : []), { t: 'Betrag (CHF)', num: 1 }), h('tbody', {}, ...rows)));
  }
  const quelleSel = both ? segmented([{ value: 'neu', label: 'Neu' }, { value: 'alt', label: 'Alt (vor Migration)' }], alt ? 'alt' : 'neu', (v) => { senAlt = v === 'alt'; nav.refresh(); }) : null;
  const node = h('div', { class: 'stack' },
    quelleSel ? field('Daten (nur bis zum Entfernen der alten Struktur)', quelleSel) : null,
    h('fieldset', { class: 'fs' }, h('legend', {}, 'Buchungskategorien'), h('div', { class: 'checks' }, ...kboxes)),
    alt ? null : field('Zahlungsart', zahlSel),
    checkField('Beträge je Kunde und Tag zusammenfassen (ohne Kategorie)', h('input', { type: 'checkbox', checked: senSum, onchange: (e) => { senSum = e.target.checked; nav.refresh(); } })),
    h('div', { class: 'card' }, out));
  if (chosen.size) node._print = () => printNode(out.cloneNode(true));
  return node;
}

// ---- Treuhänder-Export ---------------------------------------------------------------
/** Anzahl Buchungen, bei denen die Kategorie nicht zum Kontakttyp passt (Kunde: Einnahme, Lieferant: Ausgabe) */
export const unstimmigeBuchungen = (bs) => new Set(bs.filter((b) => { const k = db.data.kontakt.get(b.kontaktId); return k && db.artOf(b) !== db.artOfKontakt(k); }).map((b) => b.buchungId)).size;

export const LEVELS = [['einzel', 'Einzelbuchung'], ['tag', 'Tag'], ['monat', 'Monat'], ['jahr', 'Jahr']];
const selYear = () => state.year || String(new Date().getFullYear() - 1); // Vorgabe: Vorjahr (bei jedem Aufruf aktuell)
const levelLabel = (l) => LEVELS.find(([v]) => v === l)?.[1] || 'Monat';

/**
 * Daten für den Treuhänder-Export. level: 'einzel' | 'tag' | 'monat' | 'jahr'.
 * Personenbezug: Namen nur bei Lieferanten (nie bei Kunden), keine Buchungstexte.
 */
export function treuhaenderRows(from, to, level = 'monat', now = Date.now()) {
  const bs = db.zeilen(db.buchungenList()).filter((b) => b.datum >= from && b.datum <= to); // je Position eine Zeile
  const B = (s) => ({ s, b: true });
  const eig = db.eigene();
  const firma = [[B(db.kontaktName(eig))], ...[eig.strasse, [eig.plz, eig.ort].filter(Boolean).join(' ')].filter(Boolean).map((l) => [l]), ['Zeitraum', `${fmtDate(from)} – ${fmtDate(to)}`], ['Erzeugt', fmtDateTime(now)], ['Zusammenfassung', levelLabel(level)]];

  const periodKey = (b) => (level === 'jahr' ? b.datum.slice(0, 4) : level === 'monat' ? b.datum.slice(0, 7) : b.datum);
  // Immer ein echtes Excel-Datum (für den Import beim Treuhänder): bei Monat/Jahr der letzte Tag der Periode
  const periodCell = (k) => ({ d: level === 'jahr' ? `${k}-12-31` : level === 'monat' ? lastDayOfMonth(k) : k });
  const items = bs.map((b) => {
    const k = db.data.kontakt.get(b.kontaktId);
    const lief = !!k?.istLieferant;
    return { b, per: periodKey(b), lief: lief ? (db.kontaktName(k) || '?') : '', liefId: lief ? b.kontaktId : '',
      kk: lief ? '' : (db.data.kundenkategorie.get(k?.kategorieId)?.name || ''), bk: db.data.buchungskategorie.get(b.kategorieId)?.name || '',
      zahl: lief ? '' : (b.stiftung ? 'Stiftung' : 'Bar') }; // Zahlungsart nur bei Kunden (Lieferanten bezahlt die Firma bar/auf Rechnung)
  });
  let lines;
  if (level === 'einzel') lines = items.map((i) => ({ ...i, betrag: i.b.betrag, created: i.b.created || 0 }));
  else {
    const m = new Map();
    for (const i of items) { const key = [i.per, i.liefId, i.kk, i.bk, i.zahl].join('\u0001'); const o = m.get(key); if (o) o.betrag += i.b.betrag; else m.set(key, { ...i, betrag: i.b.betrag }); }
    lines = [...m.values()];
  }
  lines.sort((x, y) => (x.per < y.per ? -1 : x.per > y.per ? 1 : collator.compare(x.lief, y.lief) || collator.compare(x.kk, y.kk) || collator.compare(x.bk, y.bk) || collator.compare(x.zahl, y.zahl) || (x.created || 0) - (y.created || 0)));
  const buchungen = [[B('Datum'), B('Lieferant'), B('Kundenkategorie'), B('Buchungskategorie'), B('Zahlungsart'), B('Betrag CHF')],
    ...lines.map((l) => [periodCell(l.per), l.lief, l.kk, l.bk, l.zahl, { n: l.betrag / 100, f: 'money' }])];
  return { firma, buchungen, count: new Set(bs.map((b) => b.buchungId)).size, unstimmig: unstimmigeBuchungen(bs) };
}

function treuhaender() {
  const from = `${selYear()}-01-01`, to = `${selYear()}-12-31`;
  const { count, unstimmig } = treuhaenderRows(from, to, state.level);
  const eig = db.eigene();
  const levels = segmented(LEVELS.map(([value, label]) => ({ value, label })), state.level, (v) => { state.level = v; saveState(); nav.refresh(); });
  return h('div', { class: 'stack' },
    h('div', { class: 'card stack' },
      h('h3', {}, 'Export für den Treuhänder (Excel)'),
      h('p', { class: 'notice' }, 'Hinweis: Es werden keine personenbezogenen Daten exportiert. Kunden erscheinen nur mit ihrer Kategorie und der Zahlungsart (Bar/Stiftung), ohne Name und Buchungstext; bei Lieferanten steht der Name.'),
      unstimmig ? h('p', { class: 'notice' }, `Hinweis: ${unstimmig} Buchung${unstimmig === 1 ? '' : 'en'} mit unstimmiger Zuordnung (Kategorie passt nicht zum Kontakttyp, z. B. nach Typwechsel eines Kontakts). Bitte vor dem Versand prüfen.`) : null,
      field('Zusammenfassungsebene', levels),
      h('p', { class: 'muted' }, `${count} Buchungen im Jahr ${selYear()}.`),
      h('button', { class: 'btn primary', disabled: !count, onclick: async () => {
        const { firma, buchungen } = treuhaenderRows(from, to, state.level);
        let firmaTab = db.kontaktName(eig).slice(0, 31).replace(/[\\/?*[\]:]/g, ' ').trim() || 'Firma';
        if (firmaTab.toLowerCase() === 'buchungen') firmaTab = 'Firma';
        const bytes = buildXlsx([
          { name: firmaTab, rows: firma, widths: [24, 30] },
          { name: 'Buchungen', rows: buchungen, widths: [14, 30, 24, 24, 12, 14] },
        ]);
        const name = `kassenbuch-treuhaender-${selYear()}.xlsx`;
        await saveBlob(new Blob([bytes], { type: XLSX_MIME }), name);
        toast(`Excel erstellt: ${name}`);
      } }, 'Excel-Datei erstellen'),
      h('p', { class: 'muted' }, `Absender: ${db.kontaktName(eig)}`)));
}
