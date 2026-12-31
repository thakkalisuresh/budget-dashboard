// Charges waiting on a Telegram answer: adding a missing store name, the
// already-logged warning, and dropping one charge versus all of them.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test-bot-token');
vi.stubEnv('TELEGRAM_ALLOWED_USERS', '123456789');
vi.stubEnv('ALLOWED_EMAILS', 'nair.sabarish97@gmail.com');
vi.stubEnv('GROQ_API_KEY', ''); // no LLM: category comes from rules / history / extractor

const mockStore = {
  data: new Map(),
  get(key) { return Promise.resolve(this.data.has(key) ? structuredClone(this.data.get(key)) : null); },
  setJSON(key, value) { this.data.set(key, structuredClone(value)); return Promise.resolve(); },
  delete(key) { this.data.delete(key); return Promise.resolve(); },
  list({ prefix }) {
    return Promise.resolve({ blobs: [...this.data.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) });
  },
  claimOnce() { return Promise.resolve(true); },
  incrementIfBelow() { return Promise.resolve({ allowed: true, count: 1 }); },
};

const appendExpense = vi.fn();
const getRecentExpenses = vi.fn();
const getUserSettingsByEmail = vi.fn();
const reportError = vi.fn();

vi.mock('../../functions/lib/_error-log.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, reportError: (...a) => reportError(...a) };
});
vi.mock('../../functions/lib/firestore.mjs', () => ({ getDb: () => ({}) }));
vi.mock('../../functions/lib/bot-store.mjs', () => ({ createBotStore: () => mockStore }));
vi.mock('../../functions/lib/_sheets.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getCurrentMonthSheetId: vi.fn(async () => 'sheet-oct'),
    appendExpense: (...a) => appendExpense(...a),
    getRecentExpenses: (...a) => getRecentExpenses(...a),
    getUserSettingsByEmail: (...a) => getUserSettingsByEmail(...a),
  };
});
globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });

const { handleTextReply } = await import('../../functions/lib/_bot-core.mjs');

const USER = '123456789';
function makeCtx() {
  const sent = [];
  return {
    store: mockStore, userId: USER, channel: 'telegram', sent,
    send: (text, keyboard) => { sent.push({ text, keyboard }); return Promise.resolve(undefined); },
  };
}
const KEY = `category_pending:${USER}:aaaa1111`;
const park = (id = 'aaaa1111', over = {}) => mockStore.data.set(`category_pending:${USER}:${id}`, {
  id, vendor: 'Corner Market', amount: 23.45, txDate: '2026-12-15', monthName: 'December 2026', sheetId: 'sheet-dec',
  paymentMethod: 'Amex', suggested: 'Misc', email: 'nair.sabarish97@gmail.com', source: 'ios-notif-amex',
  createdAt: '2026-12-16T03:13:56.000Z', ...over,
});
const splitCharge = () => mockStore.data.set(`split_pending:${USER}:s1`, { id: 's1', vendor: 'Costco', amount: 200, txDate: '2026-12-15', createdAt: '2026-12-16T04:00:00.000Z' });
const buttons = (m) => (m.keyboard || []).flat().map(b => b.callback_data);
const has = (k) => mockStore.data.has(k);

beforeEach(() => {
  mockStore.data.clear();
  vi.clearAllMocks();
  appendExpense.mockResolvedValue({ uuid: 'tx_1', sheetId: 'sheet-written' });
  getRecentExpenses.mockResolvedValue([]);
  getUserSettingsByEmail.mockResolvedValue({});
});

describe('adding a missing store name', () => {
  it('renames the charge, asks for its category, then logs it under that store', async () => {
    park('aaaa1111', { vendor: 'American Express' });
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CATSTORE:aaaa1111');
    await handleTextReply(ctx, ' Corner Market ');
    expect(ctx.sent.at(-1).text).toContain('Corner Market · $23.45');
    expect(buttons(ctx.sent.at(-1))).not.toContain('CATSTORE:aaaa1111');
    expect(appendExpense).not.toHaveBeenCalled();
    await handleTextReply(ctx, 'CATFIX:aaaa1111:Grocery');
    expect(appendExpense.mock.calls[0][0]).toMatchObject({ vendor: 'Corner Market', category: 'Grocery', amount: 23.45 });
  });

  it.each(['CATFIX:aaaa1111:Misc', 'CANCEL', 'edit:menu'])('%s is not taken as the name, and ends the question', async (tap) => {
    park('aaaa1111', { vendor: 'Unknown store' });
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CATSTORE:aaaa1111');
    await handleTextReply(ctx, tap);
    expect(has(`awaiting_store:${USER}`)).toBe(false);
    if (has(KEY)) expect(mockStore.data.get(KEY).vendor).toBe('Unknown store');
  });
});

describe('already-logged warning', () => {
  const row = { vendor: 'Corner Market Foods', amount: 23.45, category: 'Grocery', txDate: '2026-12-15', uuid: 'x' };

  it('shows the match and logs only after "Log anyway"', async () => {
    park();
    getRecentExpenses.mockResolvedValue([row]);
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CATFIX:aaaa1111:Grocery');
    expect(appendExpense).not.toHaveBeenCalled();
    expect(ctx.sent.at(-1).text).toContain('In your sheet: Corner Market Foods · $23.45 on 2026-12-15 (Grocery)');
    expect(buttons(ctx.sent.at(-1))).toEqual(['CATDUP:aaaa1111:Grocery', 'CATSKIP:aaaa1111']);
    await handleTextReply(ctx, 'CATDUP:aaaa1111:Grocery');
    expect(appendExpense).toHaveBeenCalledTimes(1);
    expect(has(KEY)).toBe(false);
  });

  it('matches on amount and date alone when the store is unknown', async () => {
    park('aaaa1111', { vendor: 'American Express' });
    getRecentExpenses.mockResolvedValue([row]);
    await handleTextReply(makeCtx(), 'CATFIX:aaaa1111:Grocery');
    expect(appendExpense).not.toHaveBeenCalled();
  });

  it.each([
    ['another store', { ...row, vendor: 'Safeway' }],
    ['another amount', { ...row, amount: 12 }],
    ['another week', { ...row, txDate: '2026-12-05' }],
  ])('logs straight away when the sheet only has %s', async (_n, other) => {
    park();
    getRecentExpenses.mockResolvedValue([other]);
    await handleTextReply(makeCtx(), 'CATFIX:aaaa1111:Grocery');
    expect(appendExpense).toHaveBeenCalledTimes(1);
  });

  it('logs when the sheet cannot be read', async () => {
    park();
    getRecentExpenses.mockRejectedValue(new Error('sheets down'));
    await handleTextReply(makeCtx(), 'CATFIX:aaaa1111:Grocery');
    expect(appendExpense).toHaveBeenCalledTimes(1);
  });

  it('does not log a charge that went away during the check', async () => {
    park();
    getRecentExpenses.mockImplementation(async () => { mockStore.data.delete(KEY); return []; });
    await handleTextReply(makeCtx(), 'CATFIX:aaaa1111:Grocery');
    expect(appendExpense).not.toHaveBeenCalled();
  });
});

describe('cancelling', () => {
  it('"Don\'t log this" drops only its own charge', async () => {
    park(); park('bbbb2222'); splitCharge();
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CATSKIP:aaaa1111');
    expect(ctx.sent.at(-1).text).toBe("OK, Corner Market · $23.45 won't be logged.");
    expect([has(KEY), has(`category_pending:${USER}:bbbb2222`), has(`split_pending:${USER}:s1`)]).toEqual([false, true, true]);
    await handleTextReply(ctx, 'SPLITSKIP:s1');
    expect(has(`split_pending:${USER}:s1`)).toBe(false);
    expect(has(`category_pending:${USER}:bbbb2222`)).toBe(true);
  });

  it('CANCEL stops the current action and leaves waiting charges', async () => {
    park(); splitCharge();
    mockStore.data.set(`confirm:${USER}:r1`, { id: 'r1', extraction: {} });
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CANCEL');
    expect(has(`confirm:${USER}:r1`)).toBe(false);
    expect(has(KEY)).toBe(true);
    expect(ctx.sent.at(-1).text).toMatch(/^Cancelled\.\n\n2 charges are still waiting/);
  });

  it('the Done button after fixing a split cancels nothing', async () => {
    park();
    await handleTextReply(makeCtx(), 'SPLITFIXDONE');
    expect(has(KEY)).toBe(true);
  });

  it('CANCEL ALL lists the charges, and drops only those listed once confirmed', async () => {
    park(); splitCharge();
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CANCEL ALL');
    const ask = ctx.sent.at(-1);
    expect(ask.text).toContain('Cancel all 2 charges?');
    expect(ask.text).toContain('• Costco · $200.00 · 2026-12-15');
    expect(has(KEY)).toBe(true);
    park('late0000');
    await handleTextReply(ctx, buttons(ask)[0]);
    expect([has(KEY), has(`split_pending:${USER}:s1`), has(`category_pending:${USER}:late0000`)]).toEqual([false, false, true]);
    expect(ctx.sent.at(-1).text).toBe('Cancelled 2 charges. Nothing was logged.');
    await handleTextReply(ctx, buttons(ask)[0]); // a second tap
    expect(ctx.sent.at(-1).text).toContain('expired');
  });

  it('Keep drops nothing', async () => {
    park();
    const ctx = makeCtx();
    await handleTextReply(ctx, 'CANCEL ALL');
    await handleTextReply(ctx, 'CANCELALL:keep');
    expect(has(KEY)).toBe(true);
  });

  it('CANCEL ALL during a batch abandons the batch, not the waiting charges', async () => {
    park();
    mockStore.data.set(`confirm:${USER}:r1`, { id: 'r1', batchTotal: 2, batchIndex: 1, extraction: {} });
    mockStore.data.set(`confirm:${USER}:r2`, { id: 'r2', batchTotal: 2, batchIndex: 2, extraction: {} });
    await handleTextReply(makeCtx(), 'CANCEL ALL');
    expect([has(`confirm:${USER}:r1`), has(`confirm:${USER}:r2`), has(KEY)]).toEqual([false, false, true]);
  });
});
