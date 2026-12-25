/**
 * Firestore storage for Costco price checks.
 *
 * One document per receipt in `costco_receipts`, id = receiptId() (a hash of
 * date + total + item numbers), so confirming or photographing the same receipt
 * twice lands on the same document. Every change is a transaction, because the
 * bot and the scheduled check can touch the same receipt at once.
 *
 * Clients can't read this: firestore.rules denies everything by default.
 */
import { getDb } from './firestore.mjs';
import { addDays, receiptId, sameReceipt, WINDOW_DAYS } from './_costco.mjs';

export const RECEIPTS = 'costco_receipts';
const CONFIG = 'config';
const CONFIG_DOC = 'costco';

const ref = (id) => getDb().collection(RECEIPTS).doc(id);

/** Read-modify-write one receipt. `fn` returns the new doc, or null to leave it. */
async function mutate(id, fn) {
  const r = ref(id);
  return getDb().runTransaction(async (tx) => {
    const snap = await tx.get(r);
    const next = fn(snap.exists ? snap.data() : null);
    if (!next) return null;
    tx.set(r, next);
    return next;
  });
}

/**
 * Save a receipt, or join it to the copy already being watched.
 *
 * `rows` are the expense rows it was logged as. A receipt logged twice keeps
 * both sets, so undoing one copy doesn't stop the watch. A receipt whose rows
 * were all undone starts again from scratch.
 *
 * @returns { id, existed, doc }
 */
export async function saveReceipt({ rows = [], manual = false, ...receipt }, { today }) {
  // Prefer a copy already being watched, even if it was read slightly differently.
  const id = (await listActiveReceipts(today)).find(r => sameReceipt(r, receipt))?.id || receiptId(receipt);
  let existed = false;
  const doc = await mutate(id, (cur) => {
    existed = cur?.status === 'active';
    if (existed) {
      const better = receipt.purchaseDate && (!cur.purchaseDate || (cur.dateAssumed && !receipt.dateAssumed));
      const dated = better
        ? { purchaseDate: receipt.purchaseDate, dateAssumed: Boolean(receipt.dateAssumed), expiresOn: addDays(receipt.purchaseDate, WINDOW_DAYS) } : {};
      return { ...cur, ...dated, manual: cur.manual || manual, rows: [...cur.rows, ...rows] };
    }
    return {
      ...receipt, id, manual, rows,
      status: 'active',
      // An undated receipt is kept for 30 days from now, waiting for its date.
      expiresOn: addDays(receipt.purchaseDate || today, WINDOW_DAYS),
      alerts: {},
      savedAt: new Date().toISOString(),
    };
  });
  return { id, existed, doc };
}

/** Every receipt still inside its window, for the whole household. */
export async function listActiveReceipts(today) {
  const snap = await getDb().collection(RECEIPTS).where('expiresOn', '>=', today).get();
  return snap.docs.map(d => d.data())
    .filter(d => d.status === 'active')
    .sort((a, b) => (a.purchaseDate || '').localeCompare(b.purchaseDate || '') || a.id.localeCompare(b.id));
}

/** The watched receipt that one logging belongs to, or null. */
async function idForSplit(splitId, today) {
  if (!splitId) return null;
  return (await listActiveReceipts(today)).find(r => r.rows.some(row => row.splitId === splitId))?.id || null;
}

/** UNDO: forget the rows from one logging; stop watching when none are left. */
export async function removeSplit(splitId, today) {
  const id = await idForSplit(splitId, today);
  return id && mutate(id, (cur) => {
    if (!cur) return null;
    const rows = cur.rows.filter(r => r.splitId !== splitId);
    return { ...cur, rows, status: rows.length || cur.manual ? cur.status : 'void' };
  });
}

/** "Fix a category" can move an item to a different row. Follow it there. */
export async function syncSplit({ splitId, entries, code, category }, today) {
  const id = await idForSplit(splitId, today);
  return id && mutate(id, (cur) => cur && {
    ...cur,
    rows: [
      ...cur.rows.filter(r => r.splitId !== splitId),
      ...entries.map(e => ({ splitId, category: e.category, uuid: e.uuid, sheetId: e.sheetId })),
    ],
    items: cur.items.map(i => ((i.readCode || i.code) === code ? { ...i, category } : i)),
  });
}

/**
 * Editing a logged expense replaces its row. Follow it to the new one.
 * `purchaseDate` is set only when the edit changed the date.
 */
export async function moveRow({ from, to, purchaseDate = null }, today) {
  const id = await idForSplit(from.uuid, today);
  return id && mutate(id, (cur) => cur && {
    ...cur,
    ...(purchaseDate ? { purchaseDate, dateAssumed: false, expiresOn: addDays(purchaseDate, WINDOW_DAYS) } : {}),
    rows: cur.rows.map(r => (r.uuid === from.uuid ? { ...to, splitId: to.uuid } : r)),
    items: cur.items.map(i => (i.category === from.category ? { ...i, category: to.category } : i)),
  });
}

/** Change one of the user's own receipts. `fn(doc)` returns the new doc or null. */
export function editReceipt(id, userId, fn) {
  return mutate(id, (cur) => (cur && cur.status === 'active' && cur.userId === userId ? fn(cur) : null));
}

/** Record alerts that Telegram accepted. `updates` is { code: alert }. */
export function recordAlerts(id, updates) {
  return mutate(id, (cur) => {
    if (!cur) return null;
    const alerts = { ...cur.alerts };
    for (const [code, a] of Object.entries(updates)) {
      // A tap that landed while the message was going out wins.
      if (alerts[code]?.status === 'dismissed') continue;
      // What an earlier claim brought the price down to outlives newer alerts.
      const claimed = alerts[code]?.claimedPrice;
      alerts[code] = claimed == null ? a : { ...a, claimedPrice: claimed };
    }
    return { ...cur, alerts };
  });
}

/* ── On/off switch ───────────────────────────────────────────────────────── */

export async function alertsEnabled() {
  const snap = await getDb().collection(CONFIG).doc(CONFIG_DOC).get();
  // On unless someone sent COSTCO ALERTS OFF.
  return snap.data()?.alertsOn !== false;
}

export async function setAlertsEnabled(on) {
  await getDb().collection(CONFIG).doc(CONFIG_DOC).set({ alertsOn: Boolean(on) }, { merge: true });
}
