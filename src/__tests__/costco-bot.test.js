// Costco price checks end to end: receipt photo → YES → saved items → scheduled
// check → Telegram alert → button. Real bot, store and rules; only Google,
// Telegram, the AI reader and Costco's page are faked.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { Buffer } from 'node:buffer';
import { createFakeDb } from './helpers/fake-firestore.js';
import { savingsPage } from './helpers/costco-page.js';

vi.useFakeTimers({ toFake: ['Date'] });
afterAll(() => { vi.useRealTimers(); });
for (const [k, v] of Object.entries({
  TELEGRAM_BOT_TOKEN: 't', GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a', VITE_TEMPLATE_SHEET_ID: 'tpl', ALLOWED_EMAILS: 'me@x.com',
})) vi.stubEnv(k, v);

const h = vi.hoisted(() => ({ db: null, split: true, extraction: null, rows: new Set(), n: 0, uuids: 0, sent: [], ok: true, errors: [], failRead: null, slowMs: 0 }));

const store = {
  data: new Map(),
  async get(k) { if (h.failRead && k.startsWith(h.failRead)) throw new Error('unavailable'); return structuredClone(this.data.get(k) ?? null); },
  async setJSON(k, v) { this.data.set(k, structuredClone(v)); },
  async delete(k) { this.data.delete(k); },
  async list({ prefix }) { return { blobs: [...this.data.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) }; },
  async incrementIfBelow() { return { allowed: true, count: 1 }; },
};

vi.mock('../../functions/lib/firestore.mjs', () => ({ getDb: () => h.db }));
vi.mock('../../functions/lib/_error-log.mjs', () => ({ reportError: async (code, e) => { h.errors.push([code, e.message]); } }));
vi.mock('../../functions/lib/_extraction.mjs', async (orig) => ({ ...(await orig()), extractReceiptBatch: async () => { if (h.slowMs) vi.setSystemTime(Date.now() + h.slowMs); return h.extraction; } }));
vi.mock('../../functions/lib/_telegram.mjs', async (orig) => ({
  ...(await orig()),
  sendMessage: async (chatId, text, markup) => { h.sent.push({ chatId, text, markup }); return { ok: h.ok, status: h.ok ? 200 : 400 }; },
}));
vi.mock('../../functions/lib/_drive.mjs', () => ({
  uploadReceiptImage: async () => ({ fileId: 'photo' }), moveFile: async () => ({}), buildFolderPath: async () => ({ folderId: 'f' }),
  getAccessToken: async () => 't', copyFile: async () => ({}), shareWithEmails: async () => ({}),
}));
vi.mock('../../functions/lib/_item-llm.mjs', () => ({ categorizeItemsBatch: async ({ items }) => ({ results: items.map(() => null) }) }));
vi.mock('../../functions/lib/_sheets.mjs', () => ({
  getCurrentMonthSheetId: async () => 'sheet', getUserSettings: async () => ({ splitReceiptVendors: h.split ? [{ name: 'Costco', patterns: ['costco'] }] : [], llmCategorize: false }),
  appendExpense: async () => { const uuid = `tx_${++h.n}`; h.rows.add(uuid); return { uuid }; },
  deleteExpenseByUUID: async ({ uuid }) => { h.rows.delete(uuid); }, updateExpenseAmountByUUID: async () => ({}),
  expenseRowExists: async ({ uuid }) => h.rows.has(uuid), generateUUID: () => `new_${++h.uuids}`,
  getRecentExpenses: async () => [], getItemMemory: async () => new Map(), appendItemMemory: async () => true,
  mergeTransactionNotes: async () => true, memoryUserId: () => 'me@x.com', getTotals: async () => ({}),
  writeSalaryAmount: async () => ({}), writeBudgetAmount: async () => ({}), addCategory: async () => ({}),
  checkMonthExists: async () => true, getLatestMonthData: async () => ({}), createMonth: async () => ({}), addSmartRule: async () => 'added',
}));

const { handleMediaMessage, handleTextReply, handleAttachMedia } = await import('../../functions/lib/_bot-core.mjs');
const { runCostcoCheck, fetchSavings } = await import('../../functions/lib/_costco-check.mjs');
const { CATEGORIES } = await import('../../functions/lib/_extraction.mjs');
const { parseSavingsPage } = await import('../../functions/lib/_costco.mjs');

const USER = '42';
let replies;
const ctx = (userId = USER) => ({ store, userId, chatId: Number(userId), channel: 'telegram', send: async (text, kb) => { replies.push({ text, kb }); } });
const say = (text, userId) => handleTextReply(ctx(userId), text);
const last = () => replies[replies.length - 1].text;
const at = (day) => vi.setSystemTime(new Date(`${day}T17:00:00Z`));

const RECEIPT = {
  store_name: 'COSTCO WHOLESALE', purchase_date: '2026-12-10', total_amount: 52.95, tax_amount: 0, currency: 'USD',
  payment_method: null, reward_category: 'Grocery', is_transfer: false, warehouse: 'Kirkland #8',
  items: [
    { name: 'ORG MILK', code: '1000001', amount: 14.99, item_category: 'Grocery' },
    { name: 'CHICKEN <BIG>', code: '1000002', amount: 37.96, item_category: 'Grocery' },
  ],
  discounts: [], multi_buys: [{ quantity: 4, unit_price: 9.49 }],
};
const photo = async (over = {}, userId) => {
  h.extraction = { ok: true, transactions: [{ ...structuredClone(RECEIPT), ...over }] };
  await handleMediaMessage(ctx(userId), 'aGk=', 'image/jpeg');
};
const log = async (over, userId) => { await photo(over, userId); await say('YES', userId); };
const receipts = () => [...h.db.docs.values()].filter(d => d.items);

const page = (milk = { price: '9.99', off: '5' }, valid = '12/21/26 - 1/18/27') => savingsPage({
  valid, products: [{ name: 'Milk', code: '1000001', ...milk }],
});
const check = (html = page(), opts = {}) => runCostcoCheck({ fetchSale: async (today) => parseSavingsPage(html, today), ...opts });

beforeEach(async () => {
  Object.assign(h, { db: createFakeDb(), split: true, extraction: null, rows: new Set(), n: 0, uuids: 0, sent: [], ok: true, errors: [], failRead: null, slowMs: 0 });
  store.data.clear();
  replies = [];
  at('2026-12-10');
});

describe('saving a receipt', () => {
  it('watches the items once the receipt is logged', async () => {
    await photo();
    expect(receipts()).toEqual([]);
    await say('YES');
    expect(last()).toContain('👀 Watching 2 items for price drops until Jan 9.');
    expect(last()).toContain('Next: Mon, Dec 14. Last: Thu, Jan 7.');
    expect(receipts()[0]).toMatchObject({
      status: 'active', userId: USER, chatId: '42', purchaseDate: '2026-12-10', expiresOn: '2027-01-09', warehouse: 'Kirkland #8',
      items: [{ code: '1000001', category: 'Grocery' }, { code: '1000002', lines: [{ qty: 4, each: 9.49, gross: 9.49 }] }],
    });
    expect(h.errors).toEqual([]);
  });
  it('saves once when YES is tapped twice at the same moment', async () => {
    await photo();
    await Promise.all([say('YES'), say('YES')]);
    expect(receipts()).toHaveLength(1);
  });
  it('still logs the expense when price checks cannot be saved', async () => {
    h.db.state.failTransactions = true;
    await log();
    expect(last()).toContain('✅ Logged COSTCO');
    expect(last()).toContain('CST-002');
  });
  it('cannot log twice when the price-check save hangs', async () => {
    await photo();
    h.db.runTransaction = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const first = say('YES');
      await vi.advanceTimersByTimeAsync(3000);
      await say('YES');
      expect(h.rows.size).toBe(1);
      await vi.advanceTimersByTimeAsync(6000);
      await first;
      expect(last()).toContain('✅ Logged COSTCO');
      expect(last()).toContain('CST-002');
    } finally {
      vi.useFakeTimers({ toFake: ['Date'] });
    }
  });
  it('recognises the same receipt when a digit or the date is read differently', async () => {
    await log();
    const [a, b] = RECEIPT.items;
    await log({ items: [a, { ...b, code: '1000007' }] });
    await log({ purchase_date: null });
    expect(receipts()).toHaveLength(1);
    at('2026-12-24');
    await check();
    expect(h.sent[0].text).toContain('about $5.00 to claim');
  });
  it('watches every receipt in one photo as each is approved', async () => {
    const second = { ...structuredClone(RECEIPT), purchase_date: '2026-12-09', total_amount: 14.99, items: [RECEIPT.items[0]], multi_buys: [] };
    h.extraction = { ok: true, transactions: [structuredClone(RECEIPT), second] };
    await handleMediaMessage(ctx(), 'aGk=', 'image/jpeg');
    expect(receipts()).toEqual([]);
    await say('YES');
    expect(last()).toContain('👀 Watching 2 items');
    await say('YES');
    expect(last()).toContain('👀 Watching 1 item ');
    expect(receipts()).toHaveLength(2);
    expect(replies.map(r => r.text).join()).not.toContain('COSTCO ADD');
    at('2026-12-24');
    expect((await check()).drops).toBe(2);
  });
  it('does not watch a receipt that was cancelled', async () => {
    await photo();
    await say('CANCEL');
    expect(receipts()).toEqual([]);
  });

  describe('logged as one expense, without a category split', () => {
    beforeEach(async () => { h.split = false; await log(); });

    it('is watched and checked all the same', async () => {
      expect(last()).toContain('Receipt logged!');
      expect(last()).toContain('👀 Watching 2 items for price drops until Jan 9.');
      expect(receipts()[0].rows).toEqual([{ splitId: 'tx_1', category: 'Grocery', uuid: 'tx_1', sheetId: 'sheet' }]);
      at('2026-12-24');
      expect((await check()).sent).toBe(1);
    });
    it('UNDO stops it', async () => {
      await say('UNDO');
      expect(receipts()[0].status).toBe('void');
    });
    const toHealth = () => say(`edit:lastcat:${CATEGORIES.indexOf('Health')}`);
    it('is still watched after its category is edited', async () => {
      await toHealth();
      expect(receipts()[0]).toMatchObject({ rows: [{ splitId: 'tx_2', uuid: 'tx_2', category: 'Health' }], items: [{ category: 'Health' }, { category: 'Health' }] });
      at('2026-12-24');
      expect((await check()).sent).toBe(1);
    });
    it('UNDO still stops it after an edit', async () => {
      await toHealth();
      await say('UNDO');
      expect(receipts()[0].status).toBe('void');
    });
    it('takes a corrected date from the edited expense', async () => {
      await say('edit:lf:date');
      await say('2026-12-08');
      expect(receipts()[0]).toMatchObject({ purchaseDate: '2026-12-08', expiresOn: '2027-01-07' });
    });
  });

  it('starts when a photo is attached to a typed Costco expense', async () => {
    const entry = { uuid: 'tx_9', category: 'Grocery', vendor: 'Costco', amount: 52.95, sheetId: 'sheet', year: 2026, month: 'December' };
    h.rows.add('tx_9');
    h.extraction = { ok: true, transactions: [structuredClone(RECEIPT)] };
    await handleAttachMedia(ctx(), 'aGk=', 'image/jpeg', entry);
    expect(last()).toContain('Receipt attached!');
    expect(last()).toContain('👀 Watching 2 items');
    await handleAttachMedia(ctx(), 'aGk=', 'image/jpeg', { ...entry, vendor: 'Safeway' });
    expect(last()).not.toContain('👀');
    h.extraction = { ok: false, error: 'illegible' };
    await handleAttachMedia(ctx(), 'aGk=', 'image/jpeg', entry);
    expect(last()).toContain('Receipt attached!');
  });
  it('ignores other shops and Costco Gas', async () => {
    await log({ store_name: 'Safeway' });
    await log({ store_name: 'Costco Gas' });
    expect(receipts()).toEqual([]);
  });
  it('assumes today when the photo cuts off the date, and takes a correction', async () => {
    await log({ purchase_date: null });
    expect(last()).toContain('so I assumed today');
    expect(receipts()[0]).toMatchObject({ purchaseDate: '2026-12-10', dateAssumed: true });
    await say('COSTCO');
    expect(last()).toContain('Dec 10 (assumed)');
    await say('COSTCO DATE 12/9');
    expect(last()).toContain('until Jan 8');
    expect(last()).not.toContain('assumed');
    expect(receipts()[0]).toMatchObject({ purchaseDate: '2026-12-09', dateAssumed: false });
  });
  it('takes the real date from a later copy, and never the other way round', async () => {
    await log({ purchase_date: null });
    await log({ purchase_date: '2026-12-08' });
    await log({ purchase_date: null });
    expect(receipts()).toHaveLength(1);
    expect(receipts()[0]).toMatchObject({ purchaseDate: '2026-12-08', dateAssumed: false, expiresOn: '2027-01-07' });
  });
  it('asks instead of assuming for a past receipt sent with ADD', async () => {
    await say('COSTCO ADD');
    await photo({ purchase_date: null });
    expect(last()).toContain('COSTCO DATE');
    expect(receipts()[0].purchaseDate).toBeNull();
    at('2026-12-24');
    expect((await check()).drops).toBe(0);
    await say('COSTCO DATE 12/9');
    expect((await check()).sent).toBe(1);
  });
});

describe('the scheduled check', () => {
  beforeEach(async () => { await log(); at('2026-12-24'); });

  it('sends one alert, with buttons, and does not repeat it', async () => {
    expect(await check()).toMatchObject({ drops: 1, sent: 1 });
    const [m] = h.sent;
    expect(m.chatId).toBe('42');
    expect(m.text).toContain('Paid $14.99, now $9.99. Get back about <b>$5.00</b>');
    expect(m.text).toContain('Ask by Jan 9 · bought Dec 10 at Kirkland #8');
    for (const b of m.markup.flat()) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    at('2026-12-28');
    expect((await check()).sent).toBe(0);
  });
  it('stays quiet when nothing dropped', async () => {
    expect(await check(savingsPage({ valid: '12/21/26 - 1/18/27', products: [{ name: 'X', code: '7777777', off: '2' }] }))).toMatchObject({ drops: 0, sent: 0 });
  });
  it('speaks up again for a better price', async () => {
    await check();
    expect((await check(page({ price: '7.99', off: '7' }))).sent).toBe(1);
    expect(h.sent[1].text).toContain('$7.00');
  });
  it('speaks up when a new sale starts after an unclaimed one ended', async () => {
    await check(page(undefined, '12/21/26 - 12/27/26'));
    at('2026-12-31');
    expect((await check(page(undefined, '12/28/26 - 1/18/27'))).sent).toBe(1);
    expect(h.sent[1].text).toContain('Ask by Jan 9');
  });
  it('gives one last call within 3 days of the deadline', async () => {
    await check();
    at('2027-01-07');
    expect((await check()).sent).toBe(1);
    expect(h.sent[1].text).toContain('last call');
    at('2027-01-08');
    expect((await check()).sent).toBe(0);
  });
  it('tries again when Telegram refuses the message', async () => {
    h.ok = false;
    expect((await check()).sent).toBe(0);
    expect(h.errors[0][0]).toBe('CST-003');
    h.ok = true;
    expect((await check()).sent).toBe(1);
  });
  it('is on without being asked, and says so with the next check', async () => {
    expect(h.db.docs.has('config/costco')).toBe(false);
    await say('COSTCO');
    expect(last()).toContain('Next check: Mon, Dec 28 at 8 AM');
    expect((await check()).sent).toBe(1);
  });
  it('says when alerts are off, or no check is left before the deadline', async () => {
    await say('COSTCO ADD');
    await photo({ purchase_date: '2026-11-25' });
    expect(last()).toContain("until Dec 25.\nThat's before my next check");
    await photo({ purchase_date: '2026-11-29', total_amount: 50 });
    expect(last()).toContain('One check left: Mon, Dec 28');
    await say('COSTCO ALERTS OFF');
    await photo({ purchase_date: '2026-12-20', total_amount: 51 });
    expect(last()).toContain('Alerts are off');
    await say('COSTCO');
    expect(last()).toContain('Alerts are off');
  });
  it('sends nothing while alerts are off, then sends what it held back', async () => {
    await say('COSTCO ALERTS OFF');
    expect(await check()).toMatchObject({ drops: 1, sent: 0, muted: true });
    await say('COSTCO ALERTS ON');
    expect((await check()).sent).toBe(1);
  });
  it('does not alert on an expense that was deleted elsewhere', async () => {
    h.rows.clear();
    expect((await check()).drops).toBe(0);
  });
  it('reports an unreadable page instead of claiming no drops, and still compares receipts', async () => {
    await log({ purchase_date: '2026-12-20', total_amount: 12.99, multi_buys: [], items: [{ name: 'ORG MILK', code: '1000001', amount: 12.99, item_category: 'Grocery' }] });
    const r = await runCostcoCheck({ fetchSale: async () => { throw new Error('HTTP 403'); } });
    expect(r).toMatchObject({ pageError: 'HTTP 403', sent: 1 });
    expect(h.errors).toEqual([['CST-001', 'HTTP 403']]);
    expect(h.sent[0].text).toContain('Seen on your Dec 20 receipt');
  });
  it('escapes product names', async () => {
    await check(savingsPage({ valid: '12/21/26 - 1/18/27', products: [{ name: 'C', code: '1000002', off: '2' }] }));
    expect(h.sent[0].text).toContain('CHICKEN &lt;BIG&gt;');
    expect(h.sent[0].text).toContain('× 4');
  });
});

describe('fetchSavings', () => {
  const get = (html) => async () => ({ buffer: Buffer.from(html) });
  it('rejects a page it cannot trust', async () => {
    await expect(fetchSavings('2026-12-24', { get: get('<p>Access denied</p>') })).rejects.toThrow('no sale dates');
    await expect(fetchSavings('2026-12-24', { get: get(page()) })).rejects.toThrow('only 1 priced items');
  });
  it('accepts the gap between two sales', async () => {
    expect((await fetchSavings('2027-01-20', { get: get(page()) })).current).toBe(false);
  });
});

describe('buttons', () => {
  let yes, no;
  beforeEach(async () => {
    await log(); at('2026-12-24'); await check();
    [yes, no] = h.sent[0].markup[0].map(b => b.callback_data);
  });
  it('claimed: quiet, unless it drops further', async () => {
    await say(yes);
    await say(yes);
    expect(last()).toContain('claimed ($5.00)');
    expect((await check()).sent).toBe(0);
    expect((await check(page({ price: '8.99', off: '6' }))).sent).toBe(1);
    expect(h.sent[1].text).toContain('Paid $9.99, now $8.99');
    // That one untapped: the claimed $9.99 still counts, not the original price.
    expect((await check(page({ price: '7.99', off: '7' }))).sent).toBe(1);
    expect(h.sent[2].text).toContain('Paid $9.99, now $7.99. Get back about <b>$2.00</b>');
  });
  it('an old button claims the price it showed', async () => {
    await check(page({ price: '7.99', off: '7' }));
    await say(yes);
    expect(last()).toContain('claimed at $9.99');
    expect((await check(page({ price: '7.99', off: '7' }))).sent).toBe(1);
    expect(h.sent[2].text).toContain('Paid $9.99, now $7.99');
  });
  it('not a match: never again', async () => {
    await say(no);
    expect((await check(page({ price: '5.99', off: '9' }))).sent).toBe(0);
  });
  it("cannot change someone else's receipt", async () => {
    await say(no, '99');
    expect(last()).toContain('not watching');
    expect(receipts()[0].alerts['1000001'].status).toBe('open');
  });
});

describe('undo and corrections', () => {
  it('stops watching on UNDO, and starts again if the receipt is re-sent', async () => {
    await log();
    await say('UNDO');
    expect(receipts()[0].status).toBe('void');
    await log();
    expect(receipts()).toHaveLength(1);
    expect(receipts()[0]).toMatchObject({ status: 'active', rows: [{ uuid: 'tx_2' }] });
  });
  it('keeps watching when only the accidental second copy is undone', async () => {
    await log();
    await log();
    expect(last()).toContain('Already watching');
    await say('UNDO');
    expect(receipts()[0]).toMatchObject({ status: 'active', rows: [{ uuid: 'tx_1' }] });
  });
  it('follows an item moved with "Fix a category"', async () => {
    await log();
    const { splitId } = store.data.get(`lastlog:${USER}`);
    await say(`SPLITFIXCAT:${splitId}:0:Health`);
    expect(receipts()[0].items[0].category).toBe('Health');
    at('2026-12-24');
    expect((await check()).sent).toBe(1);
  });
  it('follows it even after its item number was corrected', async () => {
    await log();
    await say('COSTCO');
    await say('COSTCO FIX 1 number 1000009');
    const { splitId } = store.data.get(`lastlog:${USER}`);
    await say(`SPLITFIXCAT:${splitId}:0:Health`);
    expect(receipts()[0].items[0]).toMatchObject({ code: '1000009', category: 'Health' });
  });
});

describe('COSTCO commands', () => {
  it('ADD saves without logging, even if the receipt was sent before', async () => {
    await say('COSTCO ADD');
    await photo();
    await photo();
    expect(last()).toContain('Already watching 2 items');
    expect(last()).toContain('Not logged as an expense');
    expect(h.rows.size).toBe(0);
    await say('COSTCO DONE');
    await photo();
    expect(last()).toContain('split summary');
    at('2026-12-24');
    expect((await check()).sent).toBe(1);
  });
  it('ADD turns itself off', async () => {
    await say('COSTCO ADD');
    vi.setSystemTime(new Date('2026-12-10T17:11:00Z'));
    await photo();
    expect(last()).toContain('split summary');
  });
  it('ADD covers a photo that takes longer to read than the mode lasts', async () => {
    await say('COSTCO ADD');
    vi.setSystemTime(Date.now() + 9.9 * 60_000);
    h.slowMs = 20_000;
    await photo();
    expect(last()).toContain('Not logged as an expense');
  });
  it('asks for the photo again when it cannot tell whether ADD is on', async () => {
    await say('COSTCO ADD');
    h.failRead = 'awaiting_costco';
    await photo();
    expect(last()).toContain('send it again');
    expect([...store.data.keys()].some(k => k.startsWith('split_confirm'))).toBe(false);
  });
  it('ADD works while the bot is waiting for another answer', async () => {
    store.data.set(`awaiting_add:${USER}`, { amount: 45.23, missing: 'vendor', expires: '2026-12-11T00:00:00Z' });
    await say('COSTCO ADD');
    await photo();
    expect(last()).toContain('Not logged as an expense');
  });
  it.each([['COSTCO FIX 3 12.99', 'what to change'], ['COSTCO FIX 3 price', 'what to change'], ['COSTCO REMOVE 3 4', 'One at a time'], ['COSTCO ALERTS 5', 'ALERTS ON'], ['COSTCO DATE soon', 'date on the receipt']])(
    'explains %s instead of offering to log it', async (text, reply) => {
      await say(text);
      expect(last()).toContain(reply);
      expect([...store.data.keys()].some(k => k.startsWith('confirm:'))).toBe(false);
    });
  it('DATE understands a month name', async () => {
    at('2027-01-04');
    await log({ purchase_date: null });
    await say('COSTCO DATE Dec 20');
    expect(receipts()[0].purchaseDate).toBe('2026-12-20');
  });
  it('correcting only the number keeps a doubtful price flagged', async () => {
    await log({ discounts: [{ applies_to_code: '1000003', amount: 4 }], total_amount: 48.95 });
    await say('COSTCO');
    await say('COSTCO FIX 1 number 1000003');
    expect(last()).toContain('Still unsure what you paid');
    expect(receipts()[0].items[0].uncertain).toBe(true);
  });
  it('ADD explains receipts it cannot use', async () => {
    await say('COSTCO ADD');
    await photo({ purchase_date: '2026-10-01' });
    expect(last()).toContain('more than 30 days ago');
    await photo({ store_name: 'Safeway' });
    expect(last()).toContain("couldn't read Costco items");
    expect(receipts()).toEqual([]);
  });
  it('lists, fixes and removes items by number', async () => {
    await log();
    await say('COSTCO');
    expect(last()).toContain('1. ORG MILK · $14.99 · 1000001');
    expect(last()).toContain('2. CHICKEN &lt;BIG&gt; · $9.49 × 4 · 1000002');
    await say('COSTCO FIX 1 price 16.98');
    await say('COSTCO FIX 1 number 1000009');
    await say('COSTCO FIX #1 qty 2');
    expect(last()).toContain('$8.49 × 2 · 1000009');
    await say('COSTCO FIX 1 number 1000002');
    expect(last()).toContain('already on this receipt');
    await say('COSTCO REMOVE 2');
    expect(receipts()[0].items.map(i => i.code)).toEqual(['1000009']);
    await say('COSTCO REMOVE 7');
    expect(last()).toContain("don't have that number");
  });
  it('a corrected price makes a doubtful item count again', async () => {
    await log({ discounts: [{ applies_to_code: null, amount: 1 }], total_amount: 51.95 });
    expect(last()).toContain('2 need checking');
    at('2026-12-24');
    expect((await check()).drops).toBe(0);
    await say('COSTCO');
    await say('COSTCO FIX 1 price 13.99');
    expect((await check()).sent).toBe(1);
  });
  it('CHECK reports without sending or recording', async () => {
    await log();
    at('2026-12-24');
    const r = await check(page(), { dryRun: true });
    expect(r).toMatchObject({ drops: 1, sent: 0 });
    expect(receipts()[0].alerts).toEqual({});
    expect(h.sent).toEqual([]);
  });
  it('leaves ordinary Costco messages alone', async () => {
    await say('Costco 45.23 Grocery');
    expect(last()).toContain('Store: Costco');
  });
});
