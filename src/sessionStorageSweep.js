// ════════════════════════════════════════════════════════════════════════════
// sessionStorageSweep.js — what is removed from the device when a session ends.
//
// Signing out and expiring are different events. Signing out is a request to
// forget everything. Expiry just means Google's 1-hour token ran out — often
// because the phone was offline — so it must not take unsynced expenses, the
// PIN or Face ID setup with it.
// ════════════════════════════════════════════════════════════════════════════

const SHEET_DATA_PREFIXES = ['budget_data_cache_', 'budget_ledger_cache_', 'budget_invest_cache_'];

function removeLocalKeys(shouldRemove) {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
    keys.filter(k => k && shouldRemove(k)).forEach(k => localStorage.removeItem(k));
  } catch { /* non-fatal */ }
}

/** Best-effort: clear service-worker caches so financial responses don't linger. */
async function deleteCaches(shouldDelete) {
  try {
    if (typeof caches === 'undefined') return;
    const keys = await caches.keys();
    await Promise.all(keys.filter(shouldDelete).map(k => caches.delete(k)));
  } catch { /* non-fatal */ }
}

/** Explicit sign-out: every budget_* key (queue, PIN, biometrics, caches…). */
export async function sweepOnSignOut() {
  removeLocalKeys(k => k.startsWith('budget_') || k === 'theme');
  await deleteCaches(() => true);
}

/** Token expiry: only cached sheet data. The app shell stays, so it opens offline. */
export async function sweepOnExpiry() {
  removeLocalKeys(k => SHEET_DATA_PREFIXES.some(p => k.startsWith(p)));
  await deleteCaches(k => k === 'sheets-api');
}
