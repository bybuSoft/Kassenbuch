// Testdaten: Als Test markierte Daten (Testmodus in den Einstellungen) lassen sich wieder entfernen.
import * as db from './db.js';

export const hasTestData = () => [...db.data.kontakt.values(), ...db.data.buchung2.values()].some((k) => k.test);

export async function removeTestData() {
  const ids = new Set([...db.data.kontakt.values()].filter((k) => k.test).map((k) => k.id));
  const ops = [];
  [...db.data.buchung2.values()].filter((b) => b.test || ids.has(b.kontaktId)).forEach((b) => ops.push({ op: 'del', store: 'buchung2', id: b.id }));
  [...db.data.kommunikation.values()].filter((c) => c.test || ids.has(c.kontaktId)).forEach((c) => ops.push({ op: 'del', store: 'kommunikation', id: c.id }));
  ids.forEach((id) => ops.push({ op: 'del', store: 'kontakt', id }));
  if (ops.length) await db.batch(ops);
  return ids.size;
}
