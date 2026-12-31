/**
 * Charges waiting on an answer in Telegram: a category, a receipt, a final
 * amount, or the rest of a split. None of them is in a sheet yet, so dropping one loses it.
 */
import { AMOUNT_PENDING_PREFIX } from './_amount-pending.mjs';

const waitingPrefixes = (chatId) => [
  `category_pending:${chatId}:`, `split_pending:${chatId}:`, `split_confirm:${chatId}:`, `${AMOUNT_PENDING_PREFIX}${chatId}:`,
];

async function waitingKeys(store, chatId) {
  const lists = await Promise.all(waitingPrefixes(chatId).map(prefix => store.list({ prefix })));
  return lists.flatMap(l => (l.blobs || []).map(b => b.key));
}

/** How many charges this chat has waiting; 0 when they can't be read. */
export async function countWaiting(store, chatId) {
  try { return (await waitingKeys(store, chatId)).length; }
  catch { return 0; }
}

/** The chat's waiting charges as [{ key, blob }], oldest first. */
export async function listWaiting(store, chatId) {
  const keys = await waitingKeys(store, chatId);
  const items = await Promise.all(keys.map(async key => ({ key, blob: await store.get(key, { type: 'json' }) })));
  return items.filter(i => i.blob)
    .sort((a, b) => String(a.blob.createdAt).localeCompare(String(b.blob.createdAt)));
}

/**
 * Buttons under a receipt prompt or its reminder: SKIP, plus one "Don't log"
 * per charge. `items` is [{ id, vendor, amount }].
 */
export function kbSplitPending(items) {
  return [
    [{ text: '⏭ SKIP (log as one expense)', callback_data: 'SKIP' }],
    ...items.map(i => [{
      text: items.length === 1 ? "🚫 Don't log this" : `🚫 Don't log ${i.vendor} $${Number(i.amount).toFixed(2)}`,
      callback_data: `SPLITSKIP:${i.id}`,
    }]),
  ];
}
