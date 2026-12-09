// Infobox nach der PIN-Eingabe: weist auf Neuerungen hin. Sie erscheint einmal je Inhalt (INFO.id) und Gerät;
// „OK“ merkt sich die Kenntnisnahme (lokal, nicht in der Datensicherung). Für neue Hinweise INFO.id und items anpassen.
import * as db from './db.js';
import { h } from './util.js';
import { showModal } from './ui.js';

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
  const ctl = showModal({
    title: INFO.title, dismissable: false,
    body: h('ul', { class: 'infolist' }, ...INFO.items.map((t) => h('li', {}, t))),
    buttons: [{ label: 'OK', cls: 'primary', onClick: async () => { await db.setMeta('infoSeen', INFO.id); } }],
  });
  await ctl.closed;
}
