// ════════════════════════════════════════════════════════════════════════════
// sheetSpend.js — one month's spending for the Cards, Split and calendar views.
//
// Read from the category tabs, not from History. History is a log of actions:
// adding up its "Added" lines kept counting deleted and edited expenses at
// their old amounts and missed recurring ones entirely.
// ════════════════════════════════════════════════════════════════════════════
import { fetchDetailRows, invalidateDetailCache } from './sheetDetail.js';
import { fetchHistory } from './sheetHistory.js';
import { getAllCategoryNames, isV2EligibleMonth } from './sheetHelpers.js';

// Months before June 2026 have no date or card on the row, only in History.
const LOGGED_SPEND = new Set(['Added', 'Receipt Scan', 'Import', 'Updated', 'WhatsApp Receipt', 'Telegram Receipt']);

/**
 * { entries, failed }: every expense in the month, newest first, and the
 * categories that could not be read. A caller must not present entries as the
 * whole month when `failed` isn't empty. `fresh` skips the 2-minute row cache.
 */
export async function fetchMonthSpend(sheetId, accessToken, monthName = '', { fresh = false } = {}) {
  if (!isV2EligibleMonth(monthName)) {
    const history = await fetchHistory(sheetId, accessToken);
    return { entries: history.filter(e => LOGGED_SPEND.has(e.action)), failed: [] };
  }

  if (fresh) invalidateDetailCache(sheetId);
  const failed = [];
  const perCategory = await Promise.all(getAllCategoryNames().map(async (category) => {
    try {
      const rows = await fetchDetailRows(category, accessToken, sheetId, monthName);
      return rows.flatMap(row => row.amounts.filter(a => a > 0).map((amount, i) => ({
        id: `${category}:${row.rowIndex}:${i}`,
        category,
        vendor: row.description,
        amount,
        txDate: row.date || '',
        paymentMethod: row.paymentMethod || '',
      })));
    } catch {
      failed.push(category);
      return [];
    }
  }));
  const entries = perCategory.flat().sort((a, b) => b.txDate.localeCompare(a.txDate));
  return { entries, failed };
}

/** What to say when some categories are missing from the totals; '' when none are. */
export const partialSpendNote = (failed) => failed.length === 0 ? ''
  : `Couldn't read ${failed.join(', ')}, so these totals are incomplete. Refresh to try again.`;
