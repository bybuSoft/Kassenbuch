// Datensicherung (verschlüsselt) und Restore
import * as db from './db.js';
import { h, saveBlob, pickFile, fmtDateTime } from './util.js';
import { encryptJson, decryptJson } from './crypto.js';
import { VERSION } from './version.js';
import { passwordDlg, confirmDlg, alertDlg, toast, showModal } from './ui.js';
import { nav } from './nav.js';
import { offline } from './net.js';

// Prüfwert (SHA-256) des in dieser Sitzung verwendeten Backup-Passworts – nur im Arbeitsspeicher, nie gespeichert.
// Damit wird ab dem zweiten Backup (und nach einem Restore) ein Tippfehler erkannt, ohne das Passwort erneut bestätigen zu müssen.
let sessionPassHash = null;
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const p2 = (n) => String(n).padStart(2, '0');

/** Gerätename für den Dateinamen: nur Buchstaben/Ziffern/_ (Rest wird zu _) */
const safeDevice = (s) => String(s || '').trim().replace(/[^A-Za-z0-9äöüÄÖÜéèàÉÈÀ_]+/g, '_').replace(/^_+|_+$/g, '');

export function backupFilename(d = new Date(), device = db.deviceName()) {
  const dev = safeDevice(device);
  // Reihenfolge: Datum-Zeit (inkl. Sekunden) / Gerät / Version
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}${dev ? '-' + dev : ''}-v${VERSION}.enc`;
}

/** Gerätename und Zeitpunkt aus dem Dateinamen einer Sicherung lesen (neues und altes Namensschema) */
export function parseBackupFilename(name) {
  const mk = (y, mo, d, h, mi, s, dev) => ({ device: (dev || '').replace(/_/g, ' '), date: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime() });
  let m = /^(?:kassenbuch-)?(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(?!v\d)([^-]+))?(?:-v.*)?\.enc$/i.exec(name || '');
  if (m) return mk(m[1], m[2], m[3], m[4], m[5], m[6], m[7]);
  m = /^kassenbuch-(?:(.+?)-)?(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-v.*)?\.enc$/i.exec(name || ''); // älteres Schema: Gerät vor dem Datum
  if (m) return mk(m[2], m[3], m[4], m[5], m[6], m[7], m[1]);
  return { device: '', date: null };
}

// ---- Standardordner (File System Access API: Chrome/Edge am Desktop/Android; nicht auf iPhone/iPad) ----
export const folderSupported = () => typeof window.showDirectoryPicker === 'function';
export const backupFolder = () => db.data.meta.backupDir || null;

export async function chooseBackupFolder() {
  const handle = await window.showDirectoryPicker({ id: 'kassenbuch-backup', mode: 'readwrite' });
  await db.setMeta('backupDir', handle);
  return handle;
}
/** Namen (und Dateien) der .enc-Dateien im Ordner, mit Zeitlimit */
const listEnc = (dir, withFile = false) => withTimeout((async () => {
  const out = [];
  for await (const [name, entry] of dir.entries()) if (entry.kind === 'file' && /\.enc$/i.test(name)) out.push(withFile ? await entry.getFile() : name);
  return out;
})(), 10000, 'Standardordner lesen');
export const clearBackupFolder = () => db.setMeta('backupDir', null);

export const pruneSettings = () => ({ on: !!db.data.meta.pruneOld, keep: Math.max(1, Number(db.data.meta.pruneKeep) || 5) });

/** Löscht ältere Sicherungsdateien (.enc im Namensschema der App, unabhängig vom Gerät) im Standardordner; die jüngsten `keep` bleiben. Andere Dateien (Excel usw.) bleiben unberührt. */
export async function pruneBackups(dir, keep, justWritten) {
  const files = [];
  for await (const [name, entry] of dir.entries()) {
    if (entry.kind !== 'file' || !/\.enc$/i.test(name)) continue;
    const info = parseBackupFilename(name);
    if (info.date) files.push({ name, date: info.date });
  }
  files.sort((a, b) => b.date - a.date);
  let n = 0;
  for (const f of files.slice(keep)) {
    if (f.name === justWritten) continue;
    try { await dir.removeEntry(f.name); n++; } catch (e) { console.error(e); }
  }
  return n;
}

/** Wartet höchstens `ms` auf p; hängende Ordnerzugriffe (z. B. Android) werden so zu einem Fehler statt zu einem stillen Stillstand. */
const withTimeout = (p, ms = 10000, what = 'Ordnerzugriff') => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: keine Antwort (Zeitüberschreitung)`)), ms))]);

async function folderAccess(handle) {
  // Mit Zeitlimit: auf manchen Geräten (z. B. Android) kann die Abfrage hängen -> dann Fallback auf Dateiauswahl/Download
  const opt = { mode: 'readwrite' };
  const check = (async () => {
    if ((await handle.queryPermission(opt)) === 'granted') return true;
    return (await handle.requestPermission(opt)) === 'granted';
  })().catch(() => false);
  return Promise.race([check, new Promise((r) => setTimeout(() => r(false), 15000))]);
}

export async function makeBackup(pass) {
  const snap = { ...db.snapshot(), appVersion: VERSION };
  const text = await encryptJson(snap, pass);
  return { blob: new Blob([text], { type: 'application/octet-stream' }), filename: backupFilename(new Date(snap.createdAt)), createdAt: snap.createdAt };
}

export async function startBackup() {
  try { return await runBackup(); }
  catch (e) { console.error(e); await alertDlg(`${e?.name || 'Fehler'}: ${e?.message || e}`, { title: 'Datensicherung fehlgeschlagen' }); return false; }
}

async function runBackup() {
  const hint = 'Die Sicherung wird mit diesem Passwort verschlüsselt. Das Passwort wird nirgends gespeichert – ohne Passwort kann die Sicherung nicht mehr gelesen werden.';
  let pass;
  for (;;) {
    // Erste Sicherung der Sitzung: Passwort zweimal eingeben. Danach einmal, Vergleich mit dem bisherigen Passwort.
    pass = await passwordDlg({ title: 'Datensicherung', hint, confirmField: !sessionPassHash, ok: 'Sichern' });
    if (!pass) return false;
    if (!sessionPassHash || (await sha256(pass)) === sessionPassHash) break;
    const useNew = await confirmDlg('Das Passwort stimmt nicht mit dem Passwort überein, das du in dieser Sitzung bisher verwendet hast (Tippfehler?).\n\nWenn du ein neues Passwort verwenden willst, musst du es zweimal eingeben.', {
      title: 'Anderes Passwort', ok: 'Neues Passwort verwenden', cancel: 'Nochmal eingeben', danger: true });
    if (!useNew) continue;
    pass = await passwordDlg({ title: 'Neues Passwort', hint, confirmField: true, ok: 'Sichern' });
    if (!pass) return false;
    break;
  }
  toast('Sicherung wird erstellt …');
  const { blob, filename, createdAt } = await makeBackup(pass);
  let res;
  const dir = backupFolder();
  if (dir && folderSupported() && await folderAccess(dir)) {
    try {
      await withTimeout((async () => {
        const w = await (await dir.getFileHandle(filename, { create: true })).createWritable();
        await w.write(blob); await w.close();
      })(), 20000, 'Standardordner schreiben');
      res = 'folder';
      const ps = pruneSettings();
      if (ps.on) {
        try { const n = await pruneBackups(dir, ps.keep, filename); if (n) toast(`Sicherung gespeichert, ${n} ältere Sicherung${n === 1 ? '' : 'en'} gelöscht`); } catch (e) { console.error(e); }
      }
    } catch (e) { toast(`Standardordner nicht beschreibbar (${e.message}) – Datei wird heruntergeladen`, 'err'); }
  }
  if (!res) res = await saveBlob(blob, filename, { share: true });
  if (res === 'cancelled') { toast('Datensicherung abgebrochen'); return false; }
  sessionPassHash = await sha256(pass);
  await db.setMeta('lastBackup', Date.now());
  await db.setMeta('syncedTo', createdAt); // Stand der Daten = Zeitpunkt dieser Sicherung
  toast(res === 'folder' ? `Datensicherung im Ordner „${dir.name}“ gespeichert: ${filename}` : res === 'shared' ? 'Datensicherung gespeichert' : `Datensicherung heruntergeladen: ${filename}`);
  nav.refresh();
  return true;
}

// ---- Daten prüfen: jüngste Sicherung (nur Dateiname) mit dem lokalen Stand vergleichen ----------------
/** Jüngste Sicherung im Standardordner bzw. aus der gewählten Dateiauswahl. null = abgebrochen, {none:true} = keine gefunden. */
export async function latestBackupInfo() {
  try { return await findLatestBackup(); }
  catch (e) { console.error(e); await alertDlg(`${e?.name || 'Fehler'}: ${e?.message || e}`, { title: 'Daten prüfen fehlgeschlagen' }); return null; }
}

async function findLatestBackup() {
  let names = [];
  let dir = backupFolder();
  if (!dir && folderSupported()) {
    // noch kein Standardordner: einmal Ordner wählen und merken, danach werden die Dateinamen automatisch gelesen
    try { dir = await chooseBackupFolder(); toast(`Ordner „${dir.name}“ als Standardordner gemerkt`); }
    catch (e) { if (e.name === 'AbortError') return null; toast(`Ordnerauswahl nicht möglich (${e.message}) – bitte Dateien wählen`, 'err'); dir = null; }
  }
  let fromDir = false;
  if (dir && folderSupported() && await folderAccess(dir)) {
    try { names = await listEnc(dir); fromDir = true; }
    catch (e) { toast(`Standardordner nicht lesbar (${e.message}) – bitte Dateien wählen`, 'err'); names = []; }
  }
  if (!fromDir) {
    const picked = await pickFile({ multiple: true });
    if (!picked.length) return null;
    names = picked.map((f) => f.name);
  }
  const infos = names.map((name) => ({ name, ...parseBackupFilename(name) })).filter((i) => i.date).sort((a, b) => b.date - a.date);
  return infos[0] || { none: true };
}

/** Bewertung: level 'ok' (grün), 'warn' (gelb), 'red' (rot) oder 'none' (keine Sicherung gefunden, keine Daten) */
export function compareWithLocal(info) {
  const last = db.data.meta.lastChange || 0;
  const synced = db.data.meta.syncedTo ?? db.data.meta.lastBackup ?? 0; // letzter gesicherter/wiederhergestellter Stand
  const dirty = last > synced;                                          // lokale Änderungen seit diesem Stand
  const hasData = !db.isEmpty();
  const sec = (t) => Math.floor(t / 1000);
  if (info.none) {
    return hasData ? { level: 'red', noBackup: true, dirty: true, text: 'ACHTUNG: Es wurde keine Sicherung gefunden, die lokalen Daten sind nicht gesichert. Bitte jetzt sichern.' }
      : { level: 'none', text: 'Es wurde keine Sicherung gefunden und es sind keine lokalen Daten vorhanden.' };
  }
  const newer = sec(info.date) > sec(synced);
  const from = `${info.device ? `Gerät „${info.device}“` : 'unbekanntes Gerät'}, ${fmtDateTime(info.date)}`;
  const same = info.device && info.device === db.deviceName() ? ' (dieses Gerät)' : '';
  if (dirty && newer) return { level: 'red', dirty: true, text: `ACHTUNG: Es gibt eine neuere Sicherung (${from}${same}) UND lokale Änderungen, die noch nicht gesichert sind. Ein Restore würde die lokalen Änderungen überschreiben.` };
  if (dirty) return { level: 'warn', dirty: true, text: `Die lokalen Änderungen sind noch nicht gesichert (letzte Änderung ${fmtDateTime(last)}, letzte Sicherung ${from}${same}). Bitte sichern.` };
  if (newer) return { level: 'warn', text: `Es gibt eine neuere Sicherung (${from}${same}) als den lokalen Stand. Lokal wurde nichts geändert – ein Restore wird empfohlen.` };
  return { level: 'ok', text: `Die lokalen Daten sind aktuell (jüngste Sicherung: ${from}${same}). Es ist kein Restore nötig.` };
}

/** „Beenden“: Backupdialog mit Abbruchmöglichkeit; nach erfolgreicher Sicherung wird die App beendet. */
export async function beenden() {
  if (!db.hasUnsavedChanges()) {
    // Alles gesichert: keine Frage nach nochmaliger Sicherung, nur Abbrechen oder OK
    const ctl = showModal({
      title: 'Beenden', body: h('p', { class: 'pre' }, 'Alle Änderungen sind gesichert.'),
      buttons: [{ label: 'Abbrechen', value: 'cancel' }, { label: 'OK', cls: 'primary', value: 'quit' }],
    });
    if ((await ctl.closed) === 'quit') nav.exit();
    return;
  }
  const ctl = showModal({
    title: 'Beenden',
    body: h('p', { class: 'pre' }, 'Es gibt ungesicherte Änderungen.\n\nVor dem Beenden eine Datensicherung erstellen?' + (offline() ? '\n\nOhne Internet nicht möglich.' : '')),
    buttons: [{ label: 'Abbrechen', value: 'cancel' }, { label: 'Ohne Sicherung beenden', value: 'quit' }, { label: 'Sichern & beenden', cls: 'primary', value: 'backup', disabled: offline() }],
  });
  const r = await ctl.closed;
  if (r === 'quit') nav.exit();
  else if (r === 'backup' && await startBackup()) nav.exit();
}

/** Auswahlliste mit Gerätename und Zeitpunkt (aus dem Dateinamen). Gibt File, 'other' oder null zurück. */
async function chooseFromList(files, { other = false } = {}) {
  const infos = files.map((f) => ({ f, ...parseBackupFilename(f.name) })).sort((a, b) => (b.date || 0) - (a.date || 0));
  const ctl = showModal({
    title: 'Welche Sicherung einspielen?',
    body: h('div', { class: 'list' }, ...(infos.length ? infos.map((i) => h('button', { type: 'button', class: 'row', onclick: () => ctl.close(i.f) },
      h('div', { class: 'row-main' }, h('strong', {}, i.device || 'Ohne Gerätename'), h('span', { class: 'muted' }, i.date ? fmtDateTime(i.date) : '')),
      h('div', { class: 'row-sub muted' }, i.f.name))) : [h('p', { class: 'muted pad' }, 'Keine Sicherungen im Standardordner gefunden.')])),
    buttons: [{ label: 'Abbrechen', value: null }, ...(other ? [{ label: 'Andere Datei…', value: 'other' }] : [])],
  });
  return (await ctl.closed) || null;
}

export async function startRestore() {
  let file = null;
  const dir = backupFolder();
  if (dir && folderSupported() && await folderAccess(dir)) {
    try {
      const found = await listEnc(dir, true);
      const r = await chooseFromList(found, { other: true });
      if (!r) return;
      if (r !== 'other') file = r;
    } catch (e) { toast(`Standardordner nicht lesbar (${e.message})`, 'err'); }
  }
  if (!file) {
    const files = await pickFile({ multiple: true });
    if (!files.length) return;
    file = files.length === 1 ? files[0] : await chooseFromList(files);
    if (!file) return;
  }
  const fileInfo = parseBackupFilename(file.name);
  const text = await file.text();
  const pass = await passwordDlg({ title: 'Passwort der Datensicherung', ok: 'Entschlüsseln', min: 1 });
  if (!pass) return;
  let snap;
  try {
    snap = await decryptJson(text, pass);
    db.validateSnapshot(snap);
  } catch (e) { await alertDlg(e.message, { title: 'Restore nicht möglich' }); return; }

  const local = db.data.meta.lastChange || 0;
  const lines = [
    `Datei: ${file.name}`,
    fileInfo.device ? `Gerät: ${fileInfo.device}` : null,
    `Datensicherung vom: ${fmtDateTime(snap.createdAt)}`,
    `Letzte Änderung der Daten in der Sicherung: ${fmtDateTime(snap.lastChange)}`,
    `Letzte Änderung der lokalen Daten: ${local ? fmtDateTime(local) : 'keine Daten vorhanden'}`,
    `Inhalt der Sicherung: ${(snap.stores.buchung2 || []).length} Buchungen, ${snap.stores.kontakt.filter((k) => !k.sys).length} Kontakte`,
    (snap.stores.buchung || []).length ? `Die Sicherung enthält ${snap.stores.buchung.length} alte Buchungen (frühere Struktur). Diese werden nicht mehr übernommen.` : '',
  ];
  let warn = '';
  if (local && local > (snap.lastChange || 0)) warn = '\n\nACHTUNG: Die lokalen Daten sind neuer als die Sicherung.\nWillst du die lokalen Daten wirklich überschreiben?';
  else if (local && db.hasUnsavedChanges()) warn = '\n\nHinweis: Die lokalen Daten enthalten Änderungen, die noch nicht gesichert wurden.';
  const ok = await confirmDlg(lines.filter(Boolean).join('\n') + warn + '\n\nDie lokalen Daten werden durch die Sicherung ersetzt.', {
    title: 'Restore', ok: warn.includes('ACHTUNG') ? 'Ja, lokale Daten überschreiben' : 'Restore durchführen', danger: !!warn,
  });
  if (!ok) return;
  // Alles oder nichts: replaceAll schreibt in einer Transaktion und macht bei jedem Fehler einen Rollback
  try { await db.replaceAll(snap); }
  catch (e) {
    await alertDlg(e.message, { title: 'Restore fehlgeschlagen' });
    if (e.fatal && typeof location !== 'undefined') location.reload(); // Speicherstand evtl. veraltet: nicht weiterarbeiten
    return;
  }
  sessionPassHash = await sha256(pass);
  toast('Datensicherung wurde eingespielt');
  nav.go('buchung');
}
