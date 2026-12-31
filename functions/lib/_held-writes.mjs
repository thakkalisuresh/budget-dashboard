/**
 * Wallet charges that could not be saved (Google refused, or the month or category
 * tab does not exist yet), held until they can be.
 *
 * Nobody re-sends a bank notification, so a refused write used to lose the
 * charge (December 2026: full Google storage made every sheet read-only and five
 * charges vanished). Each is kept as a `write_pending:<uuid>` blob and retried
 * after the next wallet charge that saves, and by the 08:00 job.
 *
 * The uuid is fixed before the first attempt. appendExpense skips a uuid that is
 * already in the sheet, so a write that landed but reported failure is not doubled.
 */
import { appendExpense, matchRecurringCharge } from './_sheets.mjs';
import { sendMessage } from './_telegram.mjs';
import { tgHeld, tgHeldSaved, tgHeldStuck } from './_wallet-messages.mjs';

export const HELD_PREFIX = 'write_pending:';
// Longer than either caller's timeout, so a claim is only taken over once its run is dead.
const RETRY_CLAIM_MS = 3 * 60 * 1000;

async function notify(chatId, text) {
  if (!chatId) return;
  try { await sendMessage(chatId, text); }
  catch (e) { console.warn('held-writes: message failed to send', e?.message); }
}

/** Hold a charge. Throws only if it could not be stored, i.e. it really is lost. */
export async function holdWrite(store, charge, { chatId, reason } = {}) {
  await store.setJSON(`${HELD_PREFIX}${charge.uuid}`, { ...charge, createdAt: new Date().toISOString() });
  // One message per outage, not one per charge: the phone banner covers each one.
  const { blobs } = await store.list({ prefix: HELD_PREFIX, limit: 2 }).catch(() => ({ blobs: [] }));
  if (blobs.length <= 1) await notify(chatId, tgHeld(charge, reason));
}

/** Try to save held charges, oldest first. A failure leaves that charge held. */
export async function retryHeldWrites(store, { chatId, limit = 5, reportStuck = false } = {}) {
  const { blobs } = await store.list({ prefix: HELD_PREFIX });
  const held = (await Promise.all(blobs.map(async ({ key }) => ({ key, charge: await store.get(key, { type: 'json' }) }))))
    .filter(h => h.charge)
    .sort((a, b) => String(a.charge.createdAt).localeCompare(String(b.charge.createdAt)));

  const saved = [];
  const stuck = [];
  let lastError = '';
  for (const { key, charge } of held.slice(0, limit)) {
    const claimKey = `wretry:${charge.uuid}`;
    const claim = await store.claimWindow(claimKey, { windowMs: RETRY_CLAIM_MS, takeoverMs: RETRY_CLAIM_MS });
    if (!claim.claimed) continue; // another run has it
    try {
      // Re-read under the claim: another run may have saved it since the list.
      if (await store.get(key, { type: 'json' })) {
        // The month may have been created since, with this charge as a recurring expense.
        if (!await matchRecurringCharge(charge)) await appendExpense(charge);
        await store.delete(key);
        saved.push(charge);
      }
    } catch (e) {
      stuck.push(charge);
      lastError = e?.message || '';
      console.warn(`held-writes: ${charge.vendor} $${charge.amount} still refused:`, lastError);
    } finally {
      await store.releaseClaim(claimKey, claim.token).catch(() => {});
    }
  }

  if (saved.length) await notify(chatId, tgHeldSaved(saved));
  if (reportStuck && stuck.length) await notify(chatId, tgHeldStuck(stuck, lastError));
  return { saved: saved.length, stillHeld: stuck.length };
}
