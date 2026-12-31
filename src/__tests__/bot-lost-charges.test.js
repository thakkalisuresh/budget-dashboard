// Charges the bot used to lose, double or misfile. Real bot code and a store
// with real claims; only Google, the AI reader and the exchange rate are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

for (const [k, v] of Object.entries({
  TELEGRAM_BOT_TOKEN: 't', GROQ_API_KEY: '', GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a',
  ALLOWED_EMAILS: 'me@example.com', VITE_TEMPLATE_SHEET_ID: 'tpl',
})) vi.stubEnv(k, v);

const h = vi.hoisted(() => ({ rows: null, failAppend: null, failDelete: null, failUpdate: null, monthDown: false, receipt: null, fx: null }));
vi.mock('../../functions/lib/firestore.mjs', () => ({ getDb: () => ({}) }));
vi.mock('../../functions/lib/_error-log.mjs', () => ({ reportError: async () => {} }));
vi.mock('../../functions/lib/_drive.mjs', () => ({
  uploadReceiptImage: async () => null, moveFile: async () => {}, buildFolderPath: async () => ({}),
  getAccessToken: async () => 't', copyFile: async () => {}, shareWithEmails: async () => {},
}));
vi.mock('../../functions/lib/_currency.mjs', () => ({ convertToUSD: (...a) => h.fx(...a) }));
vi.mock('../../functions/lib/_extraction.mjs', async (orig) => ({ ...await orig(), extractReceiptBatch: async () => h.receipt }));
vi.mock('../../functions/lib/_sheets.mjs', async (orig) => ({
  ...await orig(),
  getCurrentMonthSheetId: async () => { if (h.monthDown) throw new Error('Sheets API (503)'); return 'sheet'; },
  // Like the real one: slow, and a uuid already in the sheet isn't written again.
  appendExpense: async (row) => {
    await new Promise(r => setTimeout(r, 5));
    if (h.failAppend?.(row)) throw new Error('Sheets append failed (429)');
    const uuid = row.uuid || `new${h.rows.size}`;
    h.rows.set(uuid, { ...row, uuid });
    return { uuid, sheetId: 'sheet' };
  },
  deleteExpenseByUUID: async ({ uuid }) => { if (h.failDelete) throw new Error('Sheets (500)'); h.rows.delete(uuid); },
  updateExpenseAmountByUUID: async ({ uuid, amount, category }) => {
    if (h.failUpdate?.(category)) throw new Error('Sheets (500)');
    h.rows.get(uuid).amount = amount;
  },
  expenseRowExists: async ({ uuid }) => h.rows.has(uuid),
  getRecentExpenses: async () => [], getTotals: async () => ({ categories: [] }),
  getUserSettings: async () => ({ splitReceiptVendors: [{ name: 'Costco', patterns: ['costco'] }], llmCategorize: false }),
  getItemMemory: async () => new Map(), appendItemMemory: async () => {}, mergeTransactionNotes: async () => {},
}));

const { handleTextReply, handleMediaMessage } = await import('../../functions/lib/_bot-core.mjs');

const U = '1';
let data, claims, sent;
const store = {
  get: async (k) => structuredClone(data.get(k) ?? null),
  setJSON: async (k, v) => { data.set(k, structuredClone(v)); },
  delete: async (k) => { data.delete(k); },
  list: async ({ prefix }) => ({ blobs: [...data.keys()].filter(k => k.startsWith(prefix)).sort().map(key => ({ key })) }),
  incrementIfBelow: async () => ({ allowed: true }),
  claimOnce: async () => true,
  claimWindow: async (k) => (claims.has(k) ? { claimed: false } : (claims.add(k), { claimed: true, token: 't' })),
  settleClaim: async () => {},
  releaseClaim: async (k) => { claims.delete(k); },
};
const ctx = { store, userId: U, chatId: U, channel: 'telegram', send: async (text, kb) => { sent.push({ text, buttons: (kb || []).flat().map(b => b.callback_data) }); } };
const say = (text) => handleTextReply(ctx, text);
const photo = () => handleMediaMessage(ctx, 'aGk=', 'image/jpeg');
const last = () => sent.at(-1);
const keys = (prefix) => [...data.keys()].filter(k => k.startsWith(prefix));
const logged = () => [...h.rows.values()].map(r => [r.vendor, r.category, r.amount]);

beforeEach(() => {
  data = new Map(); claims = new Set(); sent = [];
  Object.assign(h, { rows: new Map(), failAppend: null, failDelete: null, failUpdate: null, monthDown: false, fx: async () => { throw new Error('rates down'); } });
});
afterEach(() => vi.useRealTimers());

const receipt = (over = {}) => {
  h.receipt = { ok: true, transactions: [{
    store_name: 'Costco', total_amount: 100, purchase_date: '2026-12-30', currency: 'USD', reward_category: 'Grocery',
    items: [{ name: 'zzqx', amount: 60 }, { name: 'bananas', amount: 40 }], ...over,
  }] };
};
const waiting = (over = {}) => {
  const id = over.id || 'p';
  data.set(`split_pending:${U}:${id}`, { id, vendor: 'Costco', amount: 100, category: 'Grocery', txDate: '2026-12-30', month: 'December', year: 2026, createdAt: '2026-12-30T10:00:00Z', ...over });
};
const confirm = (id, vendor, amount, receivedAt, over = {}) => data.set(`confirm:${U}:${id}`, {
  id, month: 'December', year: 2026, receivedAt,
  extraction: { store_name: vendor, total_amount: amount, purchase_date: '2026-12-30', reward_category: 'Misc' }, ...over,
});
const split = (over = {}) => data.set(`split_confirm:${U}:x`, {
  id: 'x', vendor: 'Costco', totalAmount: 100, amount: 100, month: 'December', year: 2026, txDate: '2026-12-30',
  groups: { Grocery: 60, Health: 40 }, autoItems: [], items: [], currentIndex: 0, receivedAt: new Date().toISOString(), ...over,
});
const theSplit = () => data.get(keys('split_confirm:')[0]);
const later = (minutes) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + minutes * 60000); };

describe('a split left unfinished', () => {
  it('is kept past the hour, and YES picks it up instead of logging it', async () => {
    waiting(); receipt();
    await photo();
    expect(keys('split_pending:')).toEqual([]);
    later(24 * 60);
    await say('YES');
    expect(keys('split_confirm:')).toHaveLength(1);
    expect(logged()).toEqual([]);
    expect(last().text).toContain('zzqx');
  });

  it('can be finished from the reminder', async () => {
    split({ receivedAt: '2026-01-01T00:00:00Z' });
    await say('SPLITGO:x');
    expect(last().buttons).toContain('SPLITYES:x');
    await say('SPLITYES:x');
    expect(logged()).toHaveLength(2);
    expect(keys('split_')).toEqual([]);
  });

  it("can be dropped with Don't log this", async () => {
    split();
    await say('SPLITDROP:x');
    expect(keys('split_')).toEqual([]);
    expect(last().text).toContain('$100.00');
  });

  it('CANCEL puts the wallet charge back to waiting', async () => {
    waiting(); receipt();
    await photo();
    await say('CANCEL');
    expect(keys('split_')).toEqual([`split_pending:${U}:p`]);
  });

  it('CANCEL ALL counts it among the waiting charges', async () => {
    split({ receivedAt: '2026-01-01T00:00:00Z' });
    await say('CANCEL ALL');
    expect(last().text).toContain('Costco');
    expect(keys('split_confirm:')).toHaveLength(1);
  });

  it('YES before every item has a category asks again', async () => {
    split({ groups: { Grocery: 40 }, items: [{ name: 'shirt', amount: 60 }] });
    await say('YES');
    expect(logged()).toEqual([]);
    expect(last().text).toContain('shirt');
  });
});

describe('two splits waiting', () => {
  it("a category button files the item of its own split", async () => {
    receipt(); await photo();
    const first = last().buttons.find(b => b.startsWith('SPLITCAT:0:Health'));
    receipt({ total_amount: 70, items: [{ name: 'qqvv', amount: 70 }] }); await photo();
    await say(first);
    const [a, b] = keys('split_confirm:').map(k => data.get(k)).sort((x, y) => y.totalAmount - x.totalAmount);
    expect(a.groups.Health).toBe(60);
    expect(b.currentIndex).toBe(0);
  });
});

describe('a split Google only partly saves', () => {
  it('says what is missing and YES retries only that', async () => {
    split();
    h.failAppend = (r) => r.category === 'Health';
    await say('YES');
    expect(last().text).toMatch(/\$40\.00 of \$100\.00 is NOT saved/);
    expect(theSplit().amount).toBe(40);
    h.failAppend = null;
    await say('YES');
    expect(logged()).toEqual([['Costco', 'Grocery', 60], ['Costco', 'Health', 40]]);
    expect(keys('split_')).toEqual([]);
  });

  it('Continue on the reminder retries the rest', async () => {
    split();
    h.failAppend = (r) => r.category === 'Health';
    await say('YES');
    h.failAppend = null;
    await say('SPLITGO:x');
    expect(logged()).toHaveLength(2);
  });

  it('CANCEL after a partial save does not bring the whole charge back', async () => {
    split({ charge: { id: 'p', vendor: 'Costco', amount: 100 } });
    h.failAppend = (r) => r.category === 'Health';
    await say('YES');
    await say('CANCEL');
    expect(keys('split_')).toEqual([]);
  });

  it('CANCEL after nothing saved does', async () => {
    split({ charge: { id: 'p', vendor: 'Costco', amount: 100 } });
    h.failAppend = () => true;
    await say('YES');
    await say('CANCEL');
    expect(keys('split_')).toEqual([`split_pending:${U}:p`]);
  });
});

describe('which waiting charge a receipt belongs to', () => {
  it("another store's receipt leaves the charge alone", async () => {
    waiting(); receipt({ store_name: 'Target', total_amount: 25, items: [{ name: 'bananas', amount: 25 }] });
    await photo();
    expect(keys('split_')).toEqual([`split_pending:${U}:p`]);
    expect(keys('confirm:')).toHaveLength(1);
  });

  it('picks the charge with the same amount', async () => {
    waiting({ id: 'a', amount: 30 }); waiting({ id: 'b', amount: 100 }); receipt();
    await photo();
    expect(keys('split_pending:')).toEqual([`split_pending:${U}:a`]);
    expect(theSplit().charge.id).toBe('b');
  });

  it('asks when the amount differs, and Same uses what the bank charged', async () => {
    waiting({ amount: 95 }); receipt({ items: [{ name: 'bananas', amount: 100 }] });
    await photo();
    expect(last().text).toContain('Same purchase?');
    expect(keys('split_pending:')).toHaveLength(1);
    await say(last().buttons.find(b => b.startsWith('SPLITSAME:')));
    expect(keys('split_pending:')).toEqual([]);
    await say('YES');
    expect(logged().reduce((sum, r) => sum + r[2], 0)).toBeCloseTo(95);
  });

  it('Separate keeps the charge waiting', async () => {
    waiting({ amount: 95 }); receipt();
    await photo();
    await say(last().buttons.find(b => b.startsWith('SPLITSEP:')));
    expect(keys('split_pending:')).toHaveLength(1);
    expect(theSplit().totalAmount).toBe(100);
  });

  it('SKIP keeps the charge when the month sheet cannot be opened', async () => {
    waiting(); h.monthDown = true;
    await say('SKIP');
    expect(keys('split_pending:')).toHaveLength(1);
  });
});

describe('two quick taps save once', () => {
  it.each([
    ['receipt YES', () => confirm('a', 'Shop', 5, '2026-12-31'), 'YES', 1],
    ['receipt button', () => confirm('a', 'Shop', 5, '2026-12-31'), 'YES:a', 1],
    ['split YES', () => split(), 'YES', 2],
    ['split SKIP', () => waiting(), 'SKIP', 1],
    ['category pick', () => data.set(`category_pending:${U}:c`, { id: 'c', vendor: 'Shop', amount: 5, txDate: '2026-12-30', monthName: 'December 2026', sheetId: 'sheet' }), 'CATFIX:c:Misc', 1],
    ['recurring expenses for a new month', () => data.set(`new_month_wizard:${U}`, { stage: 4, monthName: 'January 2027', createdSheetId: 'sheet', recurringExpenses: [{ category: 'Misc', vendor: 'Rent', amount: 9 }], expires: new Date(Date.now() + 1e6).toISOString() }), 'YES', 1],
    ['$0 hold amount', () => data.set(`amount_pending:${U}:g`, { id: 'g', vendor: 'Shell', category: 'Gas', txDate: '2026-12-30', monthName: 'December 2026', sheetId: 'sheet', createdAt: '2026-12-30' }), '42.10', 1],
  ])('%s', async (_, setup, text, rows) => {
    setup();
    await Promise.all([say(text), say(text)]);
    expect(h.rows.size).toBe(rows);
    expect(claims.size).toBe(0);
  });
});

describe('which receipt YES means', () => {
  it('the one shown last, not the first in the store', async () => {
    receipt({ store_name: 'First', items: [] }); await photo();
    receipt({ store_name: 'Second', items: [] }); await photo();
    await say('YES');
    expect(logged().map(r => r[0])).toEqual(['Second']);
    await say('YES');                      // the older one is shown before it is logged
    expect(logged()).toHaveLength(1);
    expect(last().text).toContain('First');
    await say('YES');
    expect(logged().map(r => r[0])).toEqual(['Second', 'First']);
  });

  it('shows the newest first when it is unclear', async () => {
    confirm('zzz', 'Newest', 5, '2026-12-31'); confirm('aaa', 'Old', 99, '2026-11-01');
    await say('YES');
    expect(logged()).toEqual([]);
    expect(last().text).toContain('Newest');
  });

  it("a button acts on its own receipt, and CANCEL leaves the others", async () => {
    confirm('a', 'Shop A', 5, '2026-12-30'); confirm('b', 'Shop B', 6, '2026-12-31');
    await say('CANCEL:b');
    await say('YES:a');
    expect(logged().map(r => r[0])).toEqual(['Shop A']);
    await say('YES:b');
    expect(h.rows.size).toBe(1);
  });

  it('a receipt sent during a split gets the YES; the split stays', async () => {
    split();
    receipt({ store_name: 'Cafe', items: [] }); await photo();
    await say('YES');
    expect(logged().map(r => r[0])).toEqual(['Cafe']);
    expect(keys('split_confirm:')).toHaveLength(1);
  });

  it('CANCEL drops only what is on screen', async () => {
    split();
    confirm('batch_000', 'One', 1, '2026-12-30', { batchIndex: 1, batchTotal: 2 });
    receipt({ store_name: 'Cafe', items: [] }); await photo();
    await say('CANCEL');
    expect(keys('confirm:')).toEqual([`confirm:${U}:batch_000`]);
    expect(keys('split_confirm:')).toHaveLength(1);
    await say('SPLITGO:x');
    await say('CANCEL');
    expect(keys('split_')).toEqual([]);
    expect(keys('confirm:')).toHaveLength(1);
  });

  it('a bare number answers the wizard, not a $0 hold', async () => {
    data.set(`amount_pending:${U}:g`, { id: 'g', vendor: 'Shell', txDate: '2026-12-30', monthName: 'December 2026', sheetId: 'sheet', createdAt: '2026-12-30' });
    data.set(`new_month_wizard:${U}`, { stage: 1, monthName: 'January 2027', prevBudgets: [], recurringExpenses: [], expires: new Date(Date.now() + 1e6).toISOString() });
    await say('5500');
    expect(logged()).toEqual([]);
    expect(keys('amount_pending:')).toHaveLength(1);
  });
});

describe('editing a saved expense', () => {
  beforeEach(() => {
    h.rows.set('u', { uuid: 'u', vendor: 'Shop', category: 'Misc', amount: 5 });
    data.set(`lastlog:${U}`, { uuid: 'u', category: 'Misc', vendor: 'Shop', amount: 5, sheetId: 'sheet', monthName: 'December 2026', loggedAt: new Date().toISOString() });
  });

  it('keeps the original when the new row cannot be saved', async () => {
    h.failAppend = () => true;
    await say('edit:lastcat:0');
    expect([...h.rows.keys()]).toEqual(['u']);
    expect(last().text).toContain('nothing was changed');
  });

  it('says so when the old row cannot be removed', async () => {
    h.failDelete = true;
    await say('edit:lastcat:0');
    expect(h.rows.size).toBe(2);
    expect(last().text).toContain("couldn't be removed");
    expect(data.get(`lastlog:${U}`).uuid).not.toBe('u');
  });

  it('does not bring back an entry deleted in the dashboard', async () => {
    h.rows.clear();
    await say('edit:lastcat:0');
    expect(h.rows.size).toBe(0);
  });
});

describe('moving an item between categories of a logged split', () => {
  beforeEach(async () => {
    split({ groups: { Grocery: 60, Health: 40 }, autoItems: [{ name: 'soap', amount: 10, category: 'Grocery' }, { name: 'rice', amount: 50, category: 'Grocery' }] });
    await say('YES');
  });
  const move = async () => {
    await say(last().buttons.find(b => b.startsWith('SPLITFIX:')));
    await say(last().buttons[0]);
    await say(last().buttons.find(b => b.endsWith(':Health')) || last().buttons.find(b => b.includes('Health')));
  };

  it('moves it', async () => {
    await move();
    expect(logged()).toEqual([['Costco', 'Grocery', 50], ['Costco', 'Health', 50]]);
  });

  it('changes nothing when the second half fails', async () => {
    h.failUpdate = (category) => category === 'Grocery';
    await move();
    expect(logged()).toEqual([['Costco', 'Grocery', 60], ['Costco', 'Health', 40]]);
  });
});

describe('foreign receipts', () => {
  const rate = async (amount) => ({ amount: amount / 80, rate: 80, original: amount, originalCurrency: 'INR' });

  it('never logs an unconverted amount as dollars', async () => {
    receipt({ store_name: 'Cafe', currency: 'INR', total_amount: 5000, items: [] });
    await photo();
    expect(last().text).toContain('5000 INR');
    expect(last().text).not.toContain('$5000');
    await say('YES');
    expect(logged()).toEqual([]);
    h.fx = rate;
    await say('YES');                      // converts and shows the result first
    expect(logged()).toEqual([]);
    expect(last().text).toContain('$62.5');
    await say('YES');
    expect(logged()[0][2]).toBe(62.5);
  });

  it('a typed dollar total settles it', async () => {
    receipt({ store_name: 'Cafe', currency: 'INR', total_amount: 5000, items: [] });
    await photo();
    await say('amount: 60.25');
    await say('YES');
    expect(logged()[0][2]).toBe(60.25);
  });

  it('converts the lines of a split as well as the total', async () => {
    h.fx = rate; waiting();
    receipt({ currency: 'INR', total_amount: 8000, items: [{ name: 'bananas', amount: 5000 }, { name: 'shampoo', amount: 3000 }] });
    await photo();
    while (last().buttons.some(b => b.startsWith('SPLITCAT:'))) await say(last().buttons.find(b => b.startsWith('SPLITCAT:')));
    await say('YES');
    expect(h.rows.size).toBeGreaterThan(0);
    expect(logged().reduce((sum, r) => sum + r[2], 0)).toBeCloseTo(100);
  });

  it('an unconverted receipt leaves the waiting charge alone', async () => {
    waiting(); receipt({ currency: 'INR', total_amount: 8000 });
    await photo();
    expect(keys('split_')).toEqual([`split_pending:${U}:p`]);
    expect(last().text).toContain('still waiting');
  });
});
