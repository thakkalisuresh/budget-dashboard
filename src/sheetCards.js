import { apiFetch } from './sheetApi.js';
import { spendSource } from './sheetSpendFormula.js';

const CARDS_SHEET = 'Cards Summary';
const _cardsReady = new Set();

export function cardsSummaryFormula(src) {
  const { data, headers, vendor, amount, date, card, where } = src;
  return `=IFERROR(QUERY(${data},"SELECT ${card}, SUM(${amount}), COUNT(${amount}), MAX(${date}), MAX(${vendor}) WHERE ${where} GROUP BY ${card} ORDER BY SUM(${amount}) DESC LABEL ${card} 'Card', SUM(${amount}) 'Total Spend', COUNT(${amount}) 'Transactions', MAX(${date}) 'Last Date', MAX(${vendor}) 'Last Vendor'",${headers}),{"No card data yet","","","",""})`;
}

/**
 * Ensure the per-month "Cards Summary" tab exists with the current formula.
 * Written once per session even when the tab is there, so months created with
 * an older formula are corrected when they are opened.
 */
export async function ensureCardsSummarySheet(sheetId, accessToken, monthName = '') {
  if (_cardsReady.has(sheetId)) return;

  const auth = { Authorization: `Bearer ${accessToken}` };
  const authJson = { ...auth, 'Content-Type': 'application/json' };

  const meta = await apiFetch(sheetId, '?fields=sheets.properties.title', { headers: auth });
  const tabNames = (meta.sheets || []).map(s => s.properties?.title);

  if (!tabNames.includes(CARDS_SHEET)) {
    await apiFetch(sheetId, ':batchUpdate', {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: CARDS_SHEET } } }] }),
    });
  }

  await apiFetch(sheetId, '/values:batchUpdate', {
    method: 'POST',
    headers: authJson,
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      data: [
        { range: `'${CARDS_SHEET}'!A1:A2`, values: [['Cards Summary'], ['Auto-updating · expenses with a card, from June 2026 onwards']] },
        { range: `'${CARDS_SHEET}'!A4`, values: [[cardsSummaryFormula(spendSource(tabNames, monthName))]] },
      ],
    }),
  });

  _cardsReady.add(sheetId);
}
