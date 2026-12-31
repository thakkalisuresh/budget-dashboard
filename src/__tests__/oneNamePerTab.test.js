// 'Utilities' and its old misspelling name the same tab. Reading both counted every row twice,
// and offered each Utilities expense as a duplicate of itself.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getTabCategories } from '../sheetHelpers.js';
import { invalidateDetailCache } from '../sheetDetail.js';
import { fetchMonthSpend } from '../sheetSpend.js';
import { scanMonth } from '../recurringScan.js';
import { scanDuplicates } from '../duplicateScan.js';

const HEAD = ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'UUID'];
beforeEach(() => {
  invalidateDetailCache('s');
  global.fetch = vi.fn(async (url) => ({
    ok: true,
    json: async () => ({ values: [HEAD, ...(decodeURIComponent(url).includes("'Utilities'!")
      ? [['October', 2026, '2026-10-02', 'Power Co', 50, 'Card', 'tx_1']] : [])] }),
  }));
});

describe('one category name per tab', () => {
  it('lists each tab once', () => {
    const names = getTabCategories();
    expect(names).toContain('Utilities');
    expect(names).not.toContain('Utilties');
    expect(names).toContain('Grocery');
  });

  it('counts a Utilities expense once', async () => {
    expect((await fetchMonthSpend('s', 't', 'October 2026')).entries).toHaveLength(1);
    expect((await scanMonth({ sheetId: 's', name: 'October 2026' }, 't')).transactions).toHaveLength(1);
  });

  it('does not call a Utilities expense a duplicate of itself', async () => {
    expect(await scanDuplicates(getTabCategories(), 't', 's')).toEqual([]);
  });
});
