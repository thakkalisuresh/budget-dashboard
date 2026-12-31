import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logged = {}; // sheetId → rows in Grocery
vi.mock('../sheetsApi.js', async (orig) => ({
  ...(await orig()),
  fetchDetailRows: async (cat, _token, sheetId) => (cat === 'Grocery' && logged[sheetId]) || [],
}));

const { purchaseDate, checkDuplicatesByMonth } = await import('../receiptHelpers.js');
const { todayIso } = await import('../sheetHelpers.js');

const JUNE = { sheetId: 'jun', name: 'June 2026' };
const JULY = { sheetId: 'jul', name: 'July 2026' };
const realTz = process.env.TZ;

beforeEach(() => {
  for (const k of Object.keys(logged)) delete logged[k];
  vi.useFakeTimers({ now: new Date(2026, 6, 10, 12) });
});
afterEach(() => { vi.useRealTimers(); process.env.TZ = realTz; });

it('todayIso is the local day, not the UTC one', () => {
  process.env.TZ = 'America/Los_Angeles';
  vi.setSystemTime(new Date('2026-07-01T01:30:00Z')); // 6:30pm on June 30
  expect(todayIso()).toBe('2026-06-30');
});

describe('purchaseDate', () => {
  it('uses the date printed on the receipt', () => {
    expect(purchaseDate('06/28/2026')).toBe('2026-06-28');
    expect(purchaseDate('2026-07-03')).toBe('2026-07-03');
    expect(purchaseDate('12/28')).toBe('2025-12-28');
  });

  it.each([[null], [''], ['smudged'], ['13/45/2026'], ['08/01/2026']])(
    'falls back to today for %j (missing, unreadable or in the future)', (raw) => {
      expect(purchaseDate(raw)).toBe('2026-07-10');
    });
});

describe('checkDuplicatesByMonth', () => {
  const tx = (date, amount = 15) => ({ vendor: 'Costco', amount, category: 'Grocery', date });
  const check = (txs, months = [JULY, JUNE]) => checkDuplicatesByMonth(txs, 't', months, JULY, []);

  it('sends each row to the month it was bought in, keeping the order', async () => {
    const out = await check([tx('07/02'), tx('06/28'), tx('07/03'), tx(null)]);
    expect(out.map(t => [t.txDate, t.target.name])).toEqual([
      ['2026-07-02', 'July 2026'],
      ['2026-06-28', 'June 2026'],
      ['2026-07-03', 'July 2026'],
      ['2026-07-10', 'July 2026'],
    ]);
  });

  it('keeps a row in the open month when its own month has no sheet', async () => {
    const [t] = await check([tx('05/28/2026')]);
    expect(t.txDate).toBe('2026-05-28');
    expect(t.target).toEqual(JULY);
  });

  it('looks for duplicates in the sheet the row would be saved to', async () => {
    logged.jun = [{ description: 'Costco', amounts: [15] }];
    const out = await check([tx('07/02'), tx('06/28')]);
    expect(out.map(t => t.isDuplicate)).toEqual([false, true]);
    expect(out.map(t => t.selected)).toEqual([true, false]);
  });
});
