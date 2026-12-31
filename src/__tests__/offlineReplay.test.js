import { describe, it, expect, vi, beforeEach } from 'vitest';

const store = {};
vi.stubGlobal('localStorage', {
  getItem: (k) => store[k] ?? null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
});
vi.stubGlobal('navigator', { onLine: true });

const { addOrUpdateExpense } = await import('../sheetExpenses.js');
const { replayQueue } = await import('../offlineReplay.js');
const { getQueue, enqueue } = await import('../offlineQueue.js');

const TRAVEL = ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'Booking Method', 'UUID'];
const MONTHS = [{ name: 'July 2026', sheetId: 'july' }, { name: 'June 2026', sheetId: 'june' }];

/** In-memory sheets: { sheetId: { tab: rows } }. Row writes land, so replays can see them. */
let sheets;
let failAfterWrite;
global.fetch = vi.fn(async (url, options = {}) => {
  const u = decodeURIComponent(url);
  const [, sheetId] = /spreadsheets\/([^/?:]+)/.exec(u);
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  if (u.includes('?fields=')) return ok({ sheets: [{ properties: { title: 'History' } }] });
  const [, tab, row] = /'([^']+)'!A(\d*)/.exec(u);
  const rows = (sheets[sheetId][tab] ??= [['Timestamp']]);
  if (options.method === 'PUT') {
    rows[Number(row) - 1] = JSON.parse(options.body).values[0];
    if (failAfterWrite && tab !== 'History') { failAfterWrite = false; throw new Error('connection lost'); }
    return ok({});
  }
  return ok({ values: rows });
});

const travelRows = (id) => sheets[id].Travel.slice(1);
const drain = (months = MONTHS) => replayQueue({ accessToken: 't', months, addExpense: addOrUpdateExpense });

beforeEach(() => {
  Object.keys(store).forEach(k => delete store[k]);
  sheets = { june: { Travel: [TRAVEL] }, july: { Travel: [TRAVEL] } };
  failAfterWrite = false;
  navigator.onLine = true;
});

async function addOffline() {
  navigator.onLine = false;
  await addOrUpdateExpense('Travel', 'Delta', 120, 't', 'june', 'June 2026', 'manual',
    '2026-06-28', 'Chase Sapphire Reserve', 'direct');
  navigator.onLine = true;
}

describe('offline replay', () => {
  it('writes every field to the sheet the expense was entered in', async () => {
    await addOffline();
    expect(await drain()).toBe(1);
    expect(travelRows('july')).toEqual([]);
    expect(travelRows('june')).toHaveLength(1);
    expect(travelRows('june')[0].slice(0, 7)).toEqual(
      ['June', 2026, '2026-06-28', 'Delta', 120, 'Chase Sapphire Reserve', 'direct']);
    expect(getQueue()).toEqual([]);
  });

  it('does not write a second row when the first response was lost', async () => {
    await addOffline();
    failAfterWrite = true;
    expect(await drain()).toBe(0);
    expect(getQueue()).toHaveLength(1);
    expect(await drain()).toBe(1);
    expect(travelRows('june')).toHaveLength(1);
    expect(getQueue()).toEqual([]);
  });

  it('dates an expense entered without a date on the day it was entered', async () => {
    navigator.onLine = false;
    await addOrUpdateExpense('Travel', 'Delta', 120, 't', 'june', 'June 2026');
    navigator.onLine = true;
    expect(getQueue()[0].payload.txDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  // Items queued by the previous version carry no sheetId.
  it('sends an older queued item to the sheet of its own month', async () => {
    enqueue({ type: 'add_expense', payload: { categoryName: 'Travel', vendorName: 'Delta', amount: 9, monthName: 'June 2026', source: 'manual', txDate: '2026-06-01', paymentMethod: '' } });
    await drain();
    expect(travelRows('june')).toHaveLength(1);
    expect(travelRows('july')).toEqual([]);
  });

  it('keeps an older item queued when its month cannot be found', async () => {
    enqueue({ type: 'add_expense', payload: { categoryName: 'Travel', vendorName: 'Delta', amount: 9, monthName: 'May 2026', source: 'manual' } });
    expect(await drain()).toBe(0);
    expect(getQueue()).toHaveLength(1);
  });

  it('stops, rather than re-queueing copies, if the connection drops', async () => {
    await addOffline();
    navigator.onLine = false;
    expect(await drain()).toBe(0);
    expect(getQueue()).toHaveLength(1);
  });
});
