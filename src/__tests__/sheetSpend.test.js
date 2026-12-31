// Cards, Split and the calendar count what is in the sheet, not what History logged.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchMonthSpend, partialSpendNote } from '../sheetSpend.js';
import { fetchDetailRows, invalidateDetailCache } from '../sheetDetail.js';

const HEAD = ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'UUID'];
let tabs, broken, hold;
const reads = (tab) => fetch.mock.calls.filter(([u]) => decodeURIComponent(u).includes(`'${tab}'!`)).length;

beforeEach(() => {
  invalidateDetailCache('s');
  broken = new Set();
  hold = null;
  tabs = {
    Thakkali: [HEAD,
      ['October', 2026, '2026-10-14', 'Streambox', 8.00, 'Amex', 'tx_800_a'],
      [],
      ['October', 2026, '2026-10-26', 'Songbox', 14.00, 'Quicksilver', 'tx_1400_b']],
    Grocery: [HEAD, ['October', 2026, '2026-10-20', 'Corner Shop', 40, '', 'tx_4000_c']],
    History: [['Timestamp'],
      ['2026-09-30T12:00:00Z', 'Recurring', 'Thakkali', 'Streambox', 8.00, '', '', 'me', 'tx_800_a', '2026-10-01', 'Amex'],
      ['2026-10-14T12:00:00Z', 'WhatsApp Receipt', 'Thakkali', 'Streamboxcombill', 8.00, '', 'tx_800_x', 'wallet-bot', '', '2026-10-14', 'Amex'],
      ['2026-10-31T12:00:00Z', 'Deleted', 'Thakkali', 'Streamboxcombill', 8.00, '', '', '', 'tx_800_x', '2026-10-14']],
  };
  global.fetch = vi.fn(async (url) => {
    if (hold) await hold;
    const tab = /'([^']+)'!/.exec(decodeURIComponent(url))[1];
    if (broken.has(tab)) return { ok: false, status: 429 };
    return { ok: true, json: async () => ({ values: tabs[tab] || [HEAD] }) };
  });
});

describe('fetchMonthSpend', () => {
  it('counts a recurring expense and not the deleted copy of it, newest first', async () => {
    const { entries, failed } = await fetchMonthSpend('s', 't', 'October 2026');
    expect(failed).toEqual([]);
    expect(entries.map(e => [e.txDate, e.vendor, e.amount, e.paymentMethod])).toEqual([
      ['2026-10-26', 'Songbox', 14.00, 'Quicksilver'],
      ['2026-10-20', 'Corner Shop', 40, ''],
      ['2026-10-14', 'Streambox', 8.00, 'Amex'],
    ]);
    expect(new Set(entries.map(e => e.id)).size).toBe(3);
  });

  it('names a category it could not read instead of quietly leaving it out', async () => {
    broken.add('Grocery');
    const { entries, failed } = await fetchMonthSpend('s', 't', 'October 2026');
    expect(entries).toHaveLength(2);
    expect(failed).toEqual(['Grocery']);
    expect(partialSpendNote(failed)).toContain('Grocery');
    expect(partialSpendNote([])).toBe('');
  });

  it('refresh reads the sheet again', async () => {
    await fetchMonthSpend('s', 't', 'October 2026');
    tabs.Thakkali.pop();
    expect((await fetchMonthSpend('s', 't', 'October 2026')).entries).toHaveLength(3);
    expect((await fetchMonthSpend('s', 't', 'October 2026', { fresh: true })).entries).toHaveLength(2);
  });

  it('uses History for months whose rows carry no date or card', async () => {
    const { entries } = await fetchMonthSpend('s', 't', 'April 2026');
    expect(entries.map(e => e.vendor)).toEqual(['Streamboxcombill']);
  });
});

describe('fetchDetailRows shared reads', () => {
  it('asks once when two views open together', async () => {
    await Promise.all([fetchMonthSpend('s', 't', 'October 2026'), fetchMonthSpend('s', 't', 'October 2026')]);
    expect(reads('Thakkali')).toBe(1);
  });

  it('does not cache rows read before a write', async () => {
    let release;
    hold = new Promise(r => { release = r; });
    const old = fetchDetailRows('Thakkali', 't', 's', 'October 2026');
    invalidateDetailCache('s', 'Thakkali');
    release();
    await old;
    await fetchDetailRows('Thakkali', 't', 's', 'October 2026');
    expect(reads('Thakkali')).toBe(2);
  });

  it('tries again after a failed read', async () => {
    broken.add('Thakkali');
    await expect(fetchDetailRows('Thakkali', 't', 's', 'October 2026')).rejects.toThrow();
    broken.clear();
    expect(await fetchDetailRows('Thakkali', 't', 's', 'October 2026')).toHaveLength(2);
  });
});
