/**
 * One writer at a time per category tab.
 *
 * appendExpense reads a tab to find its last row, then writes the row below. Two
 * saves doing that together picked the same row and one charge vanished, with
 * both reporting success. Only server-side saves take this lock; the web app
 * writes to the sheet directly.
 */
import { createHash } from 'node:crypto';
import { getDb } from './firestore.mjs';
import { createBotStore } from './bot-store.mjs';

// Longer than a normal read + write, shorter than MAX_WAIT_MS, so a lock left by
// a crashed run is always taken over before a waiting caller gives up.
const TAKEOVER_MS = 8_000;
const MAX_WAIT_MS = 10_000;
const POLL_MS     = 150;

export async function withTabLock(sheetId, tab, fn) {
  // Hashed: a tab name may contain "/", which a Firestore document id cannot.
  const key = `sheet-lock:${createHash('sha256').update(`${sheetId}|${tab}`).digest('hex').slice(0, 32)}`;
  let store = null;
  let claim = null;
  const deadline = Date.now() + MAX_WAIT_MS;
  while (!claim?.claimed) {
    try {
      store ||= createBotStore(getDb());
      claim = await store.claimWindow(key, { windowMs: TAKEOVER_MS, takeoverMs: TAKEOVER_MS });
    } catch (e) {
      // A Firestore problem must not stop a charge being saved.
      console.warn('sheet-lock: unavailable, saving without it', e?.message);
      return await fn();
    }
    if (claim.claimed) break;
    if (Date.now() >= deadline) throw new Error(`Sheet tab ${tab} is busy. Try again.`);
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  try {
    return await fn();
  } finally {
    await store.releaseClaim(key, claim.token).catch(() => {});
  }
}
