// ════════════════════════════════════════════════════════════════════════════
// sheetSpendFormula.js — the data behind the "Cards Summary" and "By Person"
// tabs, as something a Google Sheets QUERY can read.
//
// The category tabs, not History: History is a log, so adding it up kept
// counting deleted expenses. Same rule as sheetSpend.js, which does this for
// the app's own Cards and Split views.
// ════════════════════════════════════════════════════════════════════════════
import {
  escapeFormulaString, escapeSheetRef, getEffectiveSheetMap, getTabCategories, isV2EligibleMonth,
} from './sheetHelpers.js';

// Months before June 2026 have no card on the row, only in History.
const LOGGED = {
  data: 'History!A:K', headers: 1,
  category: 'C', vendor: 'D', amount: 'E', date: 'J', card: 'K',
  where: "K IS NOT NULL AND K <> '' AND NOT B MATCHES '(?i).*(delet|renam|undo|edited).*'",
};

/**
 * `tabNames`: the tabs this spreadsheet has. A formula naming one it lacks
 * fails as a whole, so only those are used.
 */
export function spendSource(tabNames, monthName = '') {
  const map = getEffectiveSheetMap();
  const categories = getTabCategories().filter(c => tabNames.includes(map[c].sheet));
  if (!isV2EligibleMonth(monthName) || categories.length === 0) return LOGGED;

  // Per tab: category, date, vendor, amount, card. Some dates are text and some
  // are real dates, and QUERY drops whichever kind is rarer, so all become text.
  const blocks = categories.map(category => {
    const tab = `'${escapeSheetRef(map[category].sheet)}'!`;
    const date = `${tab}C2:C`;
    return `IF(LEN(${tab}F2:F),"${escapeFormulaString(category)}",""),`
      + `IF(ISNUMBER(${date}),TEXT(${date},"yyyy-mm-dd"),${date}),${tab}D2:F`;
  });
  return {
    data: `ARRAYFORMULA({${blocks.join(';')}})`, headers: 0,
    category: 'Col1', date: 'Col2', vendor: 'Col3', amount: 'Col4', card: 'Col5',
    where: "Col5 IS NOT NULL AND Col5 <> ''",
  };
}
