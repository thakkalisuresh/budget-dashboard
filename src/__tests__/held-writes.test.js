import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb } from './helpers/fake-firestore.js';

const { appendMock, sendMock, recurringMock } = vi.hoisted(() => ({
  recurringMock: vi.fn(async () => null),
  appendMock: vi.fn(),
  sendMock: vi.fn(async () => ({ ok: true })),
}));
vi.mock('firebase-admin/firestore', () => ({
  FieldPath: { documentId: () => '__name__' },
  Timestamp: { fromMillis: (ms) => ({ ms }) },
}));
vi.mock('../../functions/lib/_sheets.mjs', () => ({ appendExpense: appendMock, matchRecurringCharge: recurringMock }));
vi.mock('../../functions/lib/_telegram.mjs', () => ({ sendMessage: sendMock }));

const { createBotStore } = await import('../../functions/lib/bot-store.mjs');
const { HELD_PREFIX, holdWrite, retryHeldWrites } = await import('../../functions/lib/_held-writes.mjs');

// Real claims over the in-memory Firestore; blobs in a Map (the fake has no orderBy).
const db = createFakeDb();
const claims = createBotStore(db);
const data = new Map();
const store = {
  claimWindow: (...a) => claims.claimWindow(...a),
  releaseClaim: (...a) => claims.releaseClaim(...a),
  get: async (k) => (data.has(k) ? structuredClone(data.get(k)) : null),
  setJSON: async (k, v) => { data.set(k, structuredClone(v)); },
  delete: async (k) => { data.delete(k); },
  list: async ({ prefix }) => ({ blobs: [...data.keys()].filter(k => k.startsWith(prefix)).sort().map(key => ({ key })) }),
};
const charge = (over = {}) => ({
  uuid: 'tx_3740_aaaaaaaa', vendor: "Trader Joe's", amount: 37.4, category: 'Grocery', txDate: '2026-12-26',
  sheetId: 'sheet-dec', monthName: 'December 2026', paymentMethod: 'Amex', channel: 'wallet', ...over,
});

beforeEach(() => {
  data.clear();
  db.docs.clear();
  appendMock.mockReset().mockResolvedValue({});
  sendMock.mockReset().mockResolvedValue({ ok: true });
});

describe('holdWrite', () => {
  it('keeps the whole charge and messages only for the first one held', async () => {
    await holdWrite(store, charge(), { chatId: '111' });
    await holdWrite(store, charge({ uuid: 'tx_1049_bbbbbbbb', vendor: 'Safeway', amount: 10.49 }), { chatId: '111' });
    expect(data.get(`${HELD_PREFIX}tx_3740_aaaaaaaa`)).toMatchObject(charge());
    expect(data.size).toBe(2);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1]).toContain("Trader Joe's");
  });

  it('a Telegram failure does not lose the held charge', async () => {
    sendMock.mockRejectedValue(new Error('tg down'));
    await holdWrite(store, charge(), { chatId: '111' });
    expect(data.size).toBe(1);
  });

  it('throws when the charge could not be stored', async () => {
    await expect(holdWrite({ ...store, setJSON: async () => { throw new Error('firestore down'); } }, charge(), {})).rejects.toThrow('firestore down');
  });
});

describe('retryHeldWrites', () => {
  it('saves with the original uuid, clears the hold and says so once', async () => {
    await holdWrite(store, charge(), {});
    expect(await retryHeldWrites(store, { chatId: '111' })).toEqual({ saved: 1, stillHeld: 0 });
    expect(appendMock).toHaveBeenCalledWith(expect.objectContaining(charge()));
    expect(data.size).toBe(0);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1]).toContain('$37.40');
  });

  it('keeps a charge that fails again, saves the others, and can retry it at once', async () => {
    await holdWrite(store, charge(), {});
    await holdWrite(store, charge({ uuid: 'tx_1049_bbbbbbbb', vendor: 'Safeway', amount: 10.49 }), {});
    appendMock.mockRejectedValueOnce(new Error('Sheets API (403)'));
    expect(await retryHeldWrites(store, {})).toEqual({ saved: 1, stillHeld: 1 });
    expect(await retryHeldWrites(store, {})).toEqual({ saved: 1, stillHeld: 0 });
  });

  it('clears a charge the new month already holds as a recurring expense, without adding it', async () => {
    await holdWrite(store, charge(), {});
    recurringMock.mockResolvedValueOnce({ category: 'Grocery', vendor: "Trader Joe's", amount: 37.4 });
    expect(await retryHeldWrites(store, {})).toEqual({ saved: 1, stillHeld: 0 });
    expect(appendMock).not.toHaveBeenCalled();
    expect(data.size).toBe(0);
  });

  it('two retries at the same time write once', async () => {
    await holdWrite(store, charge(), {});
    await Promise.all([retryHeldWrites(store, {}), retryHeldWrites(store, {})]);
    expect(appendMock).toHaveBeenCalledTimes(1);
  });

  it('only the daily run reports charges that are still stuck', async () => {
    await holdWrite(store, charge(), {});
    appendMock.mockRejectedValue(new Error('Sheets API (403): no permission'));
    await retryHeldWrites(store, { chatId: '111' });
    expect(sendMock).not.toHaveBeenCalled();
    await retryHeldWrites(store, { chatId: '111', reportStuck: true });
    expect(sendMock.mock.calls[0][1]).toMatch(/Trader Joe's[\s\S]*403/);
  });

  it('does nothing when nothing is held', async () => {
    expect(await retryHeldWrites(store, { chatId: '111', reportStuck: true })).toEqual({ saved: 0, stillHeld: 0 });
    expect(sendMock).not.toHaveBeenCalled();
  });
});
