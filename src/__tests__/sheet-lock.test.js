// Saving to a category tab: two saves at once, and custom categories.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFakeDb } from './helpers/fake-firestore.js';

const db = createFakeDb();
vi.stubEnv('VITE_TEMPLATE_SHEET_ID', 'template-sheet-id');
vi.mock('firebase-admin/firestore', () => ({
  FieldPath: { documentId: () => '__name__' },
  Timestamp: { fromMillis: (ms) => ({ ms }) },
}));
vi.mock('../../functions/lib/firestore.mjs', () => ({ getDb: () => db }));
vi.mock('../../functions/lib/_drive.mjs', () => ({
  getAccessToken: async () => 'token', copyFile: async () => ({}), shareWithEmails: async () => ({}),
}));

const { appendExpense, deleteExpenseByUUID } = await import('../../functions/lib/_sheets.mjs');
const { withTabLock } = await import('../../functions/lib/_sheet-lock.mjs');

const HEADER = ['Month', 'Year', 'Date', 'Description', 'Amount'];
let tabs;
let failPuts;
const reply = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });

beforeEach(() => {
  db.docs.clear();
  db.state.failTransactions = false;
  failPuts = false;
  tabs = { Misc: [HEADER], Pets: [HEADER], "Kid's": [HEADER], Old: [['Month', 'Year', 'Description', 'Amount']], History: [] };
  globalThis.fetch = vi.fn(async (url, opts = {}) => {
    await new Promise(r => setTimeout(r, 1));
    const u = decodeURIComponent(url);
    if (u.includes('?fields=')) return reply({ sheets: Object.keys(tabs).map((title, i) => ({ properties: { title, sheetId: i } })) });
    if (u.includes(':batchUpdate')) return reply({});
    const [, ref, row] = /values\/'((?:[^']|'')+)'!A?(\d*)/.exec(u) || /values\/'((?:[^']|'')+)'()/.exec(u);
    const rows = tabs[ref.replace(/''/g, "'")];
    if (!rows) return reply({ error: { message: `Unable to parse range: ${ref}` } }, 400);
    if (opts.method === 'PUT') {
      if (failPuts) return reply({ error: { message: 'no' } }, 403);
      rows[Number(row) - 1] = JSON.parse(opts.body).values[0];
    }
    if (u.includes('!F:H')) return reply({ values: rows.map(r => r.slice(5, 8)) });
    return reply({ values: structuredClone(rows) });
  });
});
afterEach(() => vi.useRealTimers());

const charge = (over) => ({ category: 'Misc', vendor: 'V', amount: 1, sheetId: 's', monthName: 'December 2026', ...over });

describe('two saves to one tab', () => {
  it('use two rows', async () => {
    await Promise.all([1, 2, 3].map(n => appendExpense(charge({ vendor: `V${n}`, amount: n }))));
    expect(tabs.Misc.slice(1).map(r => r[3]).sort()).toEqual(['V1', 'V2', 'V3']);
  });

  it('write a repeated uuid once', async () => {
    await Promise.all([1, 2].map(() => appendExpense(charge({ uuid: 'tx_100_same' }))));
    expect(tabs.Misc).toHaveLength(2);
  });

  it('release the lock after a failed save', async () => {
    failPuts = true;
    await expect(appendExpense(charge())).rejects.toThrow('403');
    expect(db.docs.size).toBe(0);
  });

  it('still save when Firestore is down', async () => {
    db.state.failTransactions = true;
    await appendExpense(charge());
    expect(tabs.Misc).toHaveLength(2);
  });

  it('take over a lock whose holder died', async () => {
    vi.useFakeTimers();
    withTabLock('s', 'Misc', () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(10);
    const second = withTabLock('s', 'Misc', async () => 'saved');
    await vi.advanceTimersByTimeAsync(9000);
    expect(await second).toBe('saved');
  });
});

describe('custom categories', () => {
  it('save to, and delete from, the tab of that name', async () => {
    const { uuid } = await appendExpense(charge({ category: 'Pets', vendor: 'Vet', amount: 40 }));
    expect(tabs.Pets[1].slice(2)).toEqual([expect.any(String), 'Vet', 40, '', uuid]);
    await expect(deleteExpenseByUUID({ category: 'Pets', uuid, sheetId: 's' })).resolves.toBeUndefined();
  });

  it('quote a tab name with an apostrophe', async () => {
    await appendExpense(charge({ category: "Kid's" }));
    expect(tabs["Kid's"]).toHaveLength(2);
  });

  it('are refused when there is no such tab, or its columns differ', async () => {
    await expect(appendExpense(charge({ category: 'Nope' }))).rejects.toThrow('Unknown category: Nope');
    await expect(appendExpense(charge({ category: 'Old' }))).rejects.toThrow('older layout');
    expect(tabs.Old).toHaveLength(1);
  });
});
