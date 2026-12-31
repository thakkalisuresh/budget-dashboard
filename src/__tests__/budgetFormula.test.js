import { it, expect, vi } from 'vitest';

globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
const { writeBudgetAmounts } = await import('../sheetTotals.js');

// Column C is "remaining", and the app reads a budget as spent + remaining. A
// plain number there makes the budget grow by every dollar spent.
it('writes a new month\'s budgets as "budget minus spent"', async () => {
  await writeBudgetAmounts('s', [{ rowNum: 5, amount: 400 }, { rowNum: 6, amount: 0 }], 't');
  const writes = fetch.mock.calls.map(([url, o]) => [
    /!C\d+/.exec(decodeURIComponent(url))[0], JSON.parse(o.body).values[0][0],
  ]);
  expect(writes).toEqual([['!C5', '=400-B5'], ['!C6', '=0-B6']]);
});
