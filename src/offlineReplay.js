import { getQueue, dequeue, updateRetries } from './offlineQueue.js';

/**
 * The transaction ID for a queued item. Derived from the item rather than
 * minted per attempt: if a write lands but its response is lost, the retry
 * carries the same ID and addOrUpdateExpense can see the row is already there.
 */
function replayUuid(item) {
  const cents = Math.round(Math.abs(item.payload.amount) * 100);
  return `tx_${cents}_${item.id.replace(/-/g, '').slice(0, 8)}`;
}

/**
 * Send queued expenses to the sheet they were entered in — not whichever month
 * is open now. Items queued before sheetId was recorded are matched by month
 * name, and stay queued if that month isn't known. Returns how many synced.
 */
export async function replayQueue({ accessToken, months, addExpense }) {
  let synced = 0;
  for (const item of getQueue()) {
    if (item.type !== 'add_expense') continue;
    // Offline again: addExpense would queue a second copy instead of writing.
    if (!navigator.onLine) break;
    const { categoryName, vendorName, amount, monthName, source, txDate, paymentMethod, bookingMethod } = item.payload;
    const sheetId = item.payload.sheetId || months.find(m => m.name === monthName)?.sheetId;
    if (!sheetId) continue;
    try {
      await addExpense(
        categoryName, vendorName, amount, accessToken, sheetId, monthName,
        source, txDate, paymentMethod, bookingMethod, replayUuid(item),
      );
      dequeue(item.id);
      synced++;
    } catch {
      updateRetries(item.id, item.retries + 1);
    }
  }
  return synced;
}
