// Infobox nach der PIN-Eingabe: weist auf Neuerungen hin. Sie erscheint bei jedem Entsperren, bis „Nicht mehr anzeigen“
// angekreuzt und mit „OK“ bestätigt wurde (lokal je Gerät, nicht in der Datensicherung). Ein neuer Inhalt (INFO.id) erscheint wieder.
import * as db from './db.js';
import { h } from './util.js';
import { showModal, checkField } from './ui.js';

export const INFO = {
  id: '2026-12-a',
  title: 'Neu in dieser Version',
  items: [
    'Im Kunden ist Vorname/Name auf Name/Vorname umgestellt.',
    'Buchungen können nun an jeder Stelle bearbeitet werden (Knopf „Bearbeiten“).',
  ],
};

export const infoPending = () => db.data.meta.infoSeen !== INFO.id;

/** Zeigt die Infobox, falls sie noch nicht bestätigt wurde. */
export async function showInfoBox() {
  if (!infoPending()) return;
  const nie = h('input', { type: 'checkbox', checked: false }); // Vorgabe: nicht angekreuzt, die Box erscheint beim nächsten Mal wieder
  const ctl = showModal({
    title: INFO.title, dismissable: false,
    body: h('div', { class: 'stack' }, h('ul', { class: 'infolist' }, ...INFO.items.map((t) => h('li', {}, t))), checkField('Nicht mehr anzeigen', nie)),
    buttons: [{ label: 'OK', cls: 'primary', onClick: async () => { if (nie.checked) await db.setMeta('infoSeen', INFO.id); } }],
  });
  await ctl.closed;
}
