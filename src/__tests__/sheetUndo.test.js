import { describe, it, expect, vi, beforeEach } from 'vitest';

const custom = {};
vi.mock('../customCategories.js', () => ({ getCustomCategories: () => custom }));
vi.stubGlobal('navigator', { onLine: true });

const { undoHistoryEntry } = await import('../sheetUndo.js');
const { updateVendorAmounts, updateVendorName } = await import('../sheetExpenses.js');
const { fetchHistory } = await import('../sheetHistory.js');
const { fetchDetailRows, invalidateDetailCache } = await import('../sheetDetail.js');

const MONTH = 'July 2026';
const V2     = ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'UUID'];
const TRAVEL = ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'Booking Method', 'UUID'];
const HIST   = ['Timestamp', 'Action', 'Category', 'Vendor', 'Amount', 'Details', 'Reserved', 'User', 'UUID', 'TxDate', 'Payment Method', 'Booking Method'];

/** In-memory spreadsheet: writes land in `tabs`, so assertions are on the resulting rows. */
let tabs;
const col = (letter) => letter.charCodeAt(0) - 65;
globalThis.fetch = vi.fn(async (url, options = {}) => {
  const u = decodeURIComponent(url);
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (u.includes('?fields=')) return ok({ sheets: [{ properties: { title: 'History' } }] });
  if (u.includes(':batchClear')) {
    const [, tab, c1, row, c2] = /'([^']+)'!([A-Z])(\d+):([A-Z])\d+/.exec(JSON.parse(options.body).ranges[0]);
    const r = tabs[tab][row - 1];
    for (let c = col(c1); c <= col(c2) && c < r.length; c++) r[c] = '';
    return ok({});
  }
  const [, tab, c1, row] = /'([^']+)'!([A-Z])(\d*)/.exec(u);
  const rows = (tabs[tab] ??= [[]]);
  if (options.method === 'PUT') {
    const r = (rows[row - 1] ??= []);
    JSON.parse(options.body).values[0].forEach((v, i) => { r[col(c1) + i] = v; });
    return ok({});
  }
  return ok({ values: rows });
});

const live = (tab) => tabs[tab].slice(1).filter(r => r.some(c => c !== '' && c != null));
const lastHistory = async () => (await fetchHistory('s', 't'))[0];
const undo = (entry) => undoHistoryEntry('s', 't', { details: '', uuid: '', ...entry }, MONTH);

const COSTCO_50 = ['July', 2026, '2026-07-03', 'Costco', 50, 'Amex', 'tx_a'];
const COSTCO_20 = ['July', 2026, '2026-07-09', 'Costco', 20, 'Visa', 'tx_b'];
const DELTA     = ['July', 2026, '2026-07-05', 'Delta', 120, 'CSR', 'direct', 'tx_d'];

beforeEach(() => {
  for (const k of Object.keys(custom)) delete custom[k];
  invalidateDetailCache('s');
  tabs = {
    Grocery: [V2, [...COSTCO_50], [...COSTCO_20]],
    Travel:  [TRAVEL, [...DELTA]],
    History: [HIST],
  };
});

describe('undo an add', () => {
  it.each(['Added', 'Receipt Scan', 'Import', 'Recurring', 'Split', 'Telegram Receipt'])(
    '%s removes exactly the row it added', async (action) => {
      await undo({ action, category: 'Grocery', vendor: 'Costco', amount: 20, uuid: 'tx_b' });
      expect(live('Grocery')).toEqual([COSTCO_50]);
      expect((await lastHistory()).action).toBe('Undo');
    });

  it('works on Travel, whose ID is one column further right', async () => {
    await undo({ action: 'Added', category: 'Travel', vendor: 'Delta', amount: 120, uuid: 'tx_d' });
    expect(live('Travel')).toEqual([]);
  });

  it('works on a custom category', async () => {
    custom.Pets = { sheet: 'Pets', descCol: 3, amtCol: 4 };
    tabs.Pets = [V2, ['July', 2026, '2026-07-01', 'Vet', 80, '', 'tx_p']];
    await undo({ action: 'Added', category: 'Pets', vendor: 'Vet', amount: 80, uuid: 'tx_p' });
    expect(live('Pets')).toEqual([]);
  });

  it('without an ID, uses vendor and amount when only one row fits', async () => {
    await undo({ action: 'Added', category: 'Grocery', vendor: 'Costco', amount: 20 });
    expect(live('Grocery')).toEqual([COSTCO_50]);
  });

  it('without an ID, refuses to choose between identical rows', async () => {
    tabs.Grocery.push(['July', 2026, '2026-07-20', 'Costco', 20, '', 'tx_c']);
    await expect(undo({ action: 'Added', category: 'Grocery', vendor: 'Costco', amount: 20 }))
      .rejects.toThrow(/more than one/i);
    expect(live('Grocery')).toHaveLength(3);
    expect(live('History')).toEqual([]);
  });

  it('reports a row that is already gone instead of logging a success', async () => {
    await expect(undo({ action: 'Added', category: 'Grocery', vendor: 'Costco', amount: 20, uuid: 'tx_gone' }))
      .rejects.toThrow(/no longer/i);
    expect(live('History')).toEqual([]);
  });
});

/** Make a change through the real writer, then undo the entry it logged. */
const rowOf = async (cat, uuid) =>
  (await fetchDetailRows(cat, 't', 's', MONTH)).find(r => r.uuids.includes(uuid));

describe('undo a change the app logged', () => {
  it('Edited restores the amount on the edited row only', async () => {
    const row = await rowOf('Grocery', 'tx_b');
    await updateVendorAmounts('Grocery', row.rowIndex, [25], 't', 's', 'Costco', 20, row.uuids, true, row);
    expect(live('Grocery')[1][4]).toBe(25);
    await undo(await lastHistory());
    expect(live('Grocery')).toEqual([COSTCO_50, COSTCO_20].map(r => expect.arrayContaining(r)));
    expect(live('Grocery').map(r => Number(r[4]))).toEqual([50, 20]);
    expect(live('Grocery').map(r => r[3])).toEqual(['Costco', 'Costco']);
  });

  it('Renamed restores the vendor, not the date column', async () => {
    const row = await rowOf('Grocery', 'tx_b');
    await updateVendorName('Grocery', row.rowIndex, 'Costco Gas', 't', 's', 'Costco', true, 'tx_b');
    await undo(await lastHistory());
    expect(live('Grocery')).toEqual([COSTCO_50, COSTCO_20]);
  });

  it.each([['Grocery', 'tx_b', COSTCO_20], ['Travel', 'tx_d', DELTA]])(
    'Deleted restores the whole %s row, date, card and ID included', async (cat, uuid, original) => {
      const row = await rowOf(cat, uuid);
      await updateVendorAmounts(cat, row.rowIndex, [], 't', 's', row.description, row.amounts[0], [], true, row);
      expect(live(cat)).not.toContainEqual(original);
      const deleted = await lastHistory();
      await undo(deleted);
      expect(live(cat)).toContainEqual(original);
      // A second click must not add another copy
      await expect(undo(deleted)).rejects.toThrow(/already/i);
    });

  it('restores an older Deleted entry from the entry that first logged it', async () => {
    tabs.Grocery = [V2, [...COSTCO_50]];
    tabs.History.push(['2026-07-09T00:00:00Z', 'Added', 'Grocery', 'Costco', 20, '', '', '', 'tx_b', '2026-07-09', 'Visa', '']);
    await undo({ action: 'Deleted', category: 'Grocery', vendor: 'Costco', amount: 20 });
    expect(live('Grocery')).toContainEqual(COSTCO_20);
  });

  it('refuses an older Deleted entry it cannot trace', async () => {
    await expect(undo({ action: 'Deleted', category: 'Grocery', vendor: 'Target', amount: 30 }))
      .rejects.toThrow(/by hand/i);
    expect(live('Grocery')).toEqual([COSTCO_50, COSTCO_20]);
  });
});

describe('months before June 2026 (one row per vendor)', () => {
  const V1 = ['Month', 'Year', 'Description', 'Amount'];
  const undoMay = (entry) => undoHistoryEntry('s', 't', { details: '', uuid: '', ...entry }, 'May 2026');

  beforeEach(() => { tabs.Grocery = [V1, ['May', 2026, 'Costco', '=50+20', 'tx_a', 'tx_b']]; });

  it('removes one amount and its ID', async () => {
    await undoMay({ action: 'Updated', category: 'Grocery', vendor: 'Costco', amount: 20, uuid: 'tx_b' });
    expect(live('Grocery')[0].slice(0, 6)).toEqual(['May', 2026, 'Costco', '50', 'tx_a', '']);
  });

  it('puts a deleted amount back on its vendor row', async () => {
    await undoMay({ action: 'Deleted', category: 'Grocery', vendor: 'Costco', amount: 5 });
    expect(live('Grocery')[0][3]).toBe('=50+20+5');
  });
});

it('refuses actions it cannot reverse', async () => {
  await expect(undo({ action: 'Budget Updated', category: 'Grocery', amount: 400 })).rejects.toThrow();
  expect(live('History')).toEqual([]);
});
