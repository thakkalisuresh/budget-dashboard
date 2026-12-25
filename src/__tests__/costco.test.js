// The Costco price rules, on made-up receipts and a made-up savings page where
// the right answer is known.
import { describe, it, expect } from 'vitest';
import {
  buildCostcoItems, claimByDate, costcoCode, findDrops, isCostcoPurchase, isWarehouseClosed,
  parseSavingsPage, receiptId,
} from '../../functions/lib/_costco.mjs';
import { savingsPage } from './helpers/costco-page.js';

const item = (code, amount, extra = {}) => ({ name: `ITEM ${code}`, code, amount, ...extra });
const one = (r) => { expect(r.items).toHaveLength(1); return r.items[0]; };

describe('claim-by date', () => {
  it('is 30 days after purchase, or the end of the sale if sooner', () => {
    expect(claimByDate({ purchaseDate: '2026-12-10' })).toBe('2027-01-09');
    expect(claimByDate({ purchaseDate: '2026-12-10', saleEnd: '2027-01-05' })).toBe('2027-01-05');
  });
  it('moves back a day when the warehouse is closed, but not for online orders', () => {
    expect(claimByDate({ purchaseDate: '2026-11-25' })).toBe('2026-12-24');
    expect(claimByDate({ purchaseDate: '2026-11-25', online: true })).toBe('2026-12-25');
    expect(claimByDate({ purchaseDate: '2026-12-02' })).toBe('2026-12-31');
  });
  it('knows the moving holidays', () => {
    for (const d of ['2026-04-05', '2027-03-28', '2026-05-25', '2026-09-07', '2026-11-26']) expect(isWarehouseClosed(d)).toBe(true);
    for (const d of ['2026-05-18', '2026-09-14', '2026-11-19', '2026-12-24']) expect(isWarehouseClosed(d)).toBe(false);
  });
});

describe('buildCostcoItems', () => {
  it('nets an instant saving into the price paid', () => {
    const it1 = one(buildCostcoItems({ items: [item('1860911', 17.99)], discounts: [{ applies_to_code: '1860911', amount: 4 }], total_amount: 13.99 }));
    expect(it1.lines).toEqual([{ qty: 1, each: 13.99, gross: 17.99 }]);
    expect(it1.uncertain).toBe(false);
  });
  it('splits a multi-buy line into a unit price', () => {
    expect(one(buildCostcoItems({ items: [item('1111111', 14.97)], multi_buys: [{ quantity: 3, unit_price: 4.99 }] })).lines)
      .toEqual([{ qty: 3, each: 4.99, gross: 4.99 }]);
  });
  it('handles one saving covering a whole multi-buy line, and one per unit', () => {
    const line = [item('1111111', 39.98)];
    const multi_buys = [{ quantity: 2, unit_price: 19.99 }];
    expect(one(buildCostcoItems({ items: line, multi_buys, discounts: [{ applies_to_code: '1111111', amount: 8 }], total_amount: 31.98 })).lines)
      .toEqual([{ qty: 2, each: 15.99, gross: 19.99 }]);
    expect(one(buildCostcoItems({ items: line, multi_buys, discounts: [{ applies_to_code: '1111111', amount: 4 }, { applies_to_code: '1111111', amount: 4 }], total_amount: 31.98 })).lines)
      .toEqual([{ qty: 2, each: 15.99, gross: 19.99 }]);
  });
  it('keeps units apart when only one got the saving', () => {
    expect(one(buildCostcoItems({ items: [item('1111111', 9.99), item('1111111', 9.99)], discounts: [{ applies_to_code: '1111111', amount: 2 }], total_amount: 17.98 })).lines)
      .toEqual([{ qty: 1, each: 7.99, gross: 9.99 }, { qty: 1, each: 9.99, gross: 9.99 }]);
  });
  it('treats a negative item line as a saving', () => {
    expect(one(buildCostcoItems({ items: [item('1111111', 9.99), item('1111111', -2)], total_amount: 7.99 })).lines[0].each).toBe(7.99);
  });
  it('flags only the likely item when a saving has one digit misread', () => {
    const { items } = buildCostcoItems({ items: [item('1860911', 17.99), item('2222222', 5.99)], discounts: [{ applies_to_code: '1860917', amount: 4 }], total_amount: 19.98 });
    expect(items.map(i => [i.code, i.uncertain])).toEqual([['1860911', true], ['2222222', false]]);
  });
  it('flags every item when a saving matches nothing', () => {
    const { items } = buildCostcoItems({ items: [item('1860911', 17.99), item('2222222', 5.99)], discounts: [{ applies_to_code: null, amount: 4 }], total_amount: 19.98 });
    expect(items.every(i => i.uncertain)).toBe(true);
  });
  it('gives "2 @" to the item it adds up to, not the one printed before it', () => {
    // From a real receipt: the reader credited "2 @ 5.29" to the shirt above.
    const { items } = buildCostcoItems({ items: [item('2023676', 14.99), item('1738408', 10.58)], multi_buys: [{ quantity: 2, unit_price: 5.29 }] });
    expect(items.map(i => [i.lines[0].qty, i.lines[0].each, i.uncertain])).toEqual([[1, 14.99, false], [2, 5.29, false]]);
  });
  it('distrusts items when a "2 @" line fits more than one, or none', () => {
    const flags = (amounts, m) => buildCostcoItems({ items: amounts.map((a, i) => item(`100000${i}`, a)), multi_buys: [m] }).items.map(i => i.uncertain);
    expect(flags([9.98, 9.98, 5], { quantity: 2, unit_price: 4.99 })).toEqual([true, true, false]);
    // The reader returned the unit price instead of the line total.
    expect(flags([4.99, 5.99], { quantity: 3, unit_price: 4.99 })).toEqual([true, false]);
    expect(flags([7, 8], { quantity: 2, unit_price: 4.99 })).toEqual([true, true]);
  });
  it('ignores an invented "3 @" line when the receipt adds up without it', () => {
    // From a real photo: the reader made up "3 @ 2.46".
    const flags = (amounts, m, total) => buildCostcoItems({ items: amounts.map((a, i) => item(`100000${i}`, a)), multi_buys: [m], tax_amount: 1.58, total_amount: total }).items.map(i => i.uncertain);
    expect(flags([7.39, 7.49, 15.69], { quantity: 3, unit_price: 2.46 }, 32.15)).toEqual([false, false, false]);
    // It doesn't add up: any price could be wrong.
    expect(flags([7.39, 7.49, 15.69], { quantity: 3, unit_price: 2.46 }, 40)).toEqual([true, true, true]);
    // It adds up, but "2 @ 5.29" was misread: only the eggs are in doubt.
    expect(flags([10.58, 7.49], { quantity: 3, unit_price: 5.29 }, 19.65)).toEqual([true, false]);
    expect(flags([10.58, 7.49], { quantity: 2, unit_price: 5.20 }, 19.65)).toEqual([true, false]);
  });
  it('marks weights, and skips lines without an item number', () => {
    const r = buildCostcoItems({ items: [item('33333', 18.42, { sold_by_weight: true }), item('44444', 7.1), item(null, 3)], multi_buys: [{ quantity: 1.42, unit_price: 5 }] });
    expect(r.items.map(i => i.byWeight)).toEqual([true, true]);
    expect(r.skipped).toBe(1);
  });
  it('reads item numbers through prefixes and padding', () => {
    expect(costcoCode('E 0001860911')).toBe('1860911');
    expect(costcoCode("'1860911")).toBe('1860911');
    expect(costcoCode('ABC')).toBe(null);
  });
  it('leaves fuel alone', () => {
    expect(isCostcoPurchase('COSTCO WHOLESALE #8')).toBe(true);
    expect(isCostcoPurchase('Costco Gas')).toBe(false);
    expect(isCostcoPurchase('Safeway')).toBe(false);
  });
  it('gives the same receipt the same id in any item order', () => {
    const a = { purchaseDate: '2026-12-10', total: 20, items: [{ code: '1' }, { code: '2' }] };
    expect(receiptId(a)).toBe(receiptId({ ...a, items: [...a.items].reverse() }));
    expect(receiptId(a)).not.toBe(receiptId({ ...a, total: 21 }));
  });
});

describe('parseSavingsPage', () => {
  const page = savingsPage({
    valid: '12/21/26 - 1/18/27',
    products: [
      { name: 'Socks & Co', code: '1000001', price: '9.99', off: '5' },
      { name: 'Meatballs', code: '1000002', off: '3.50', channel: 'Warehouse Only', limit: null },
      { name: 'Sofa', code: '1000003', price: '1,399.99', off: '500', channel: 'Online Only', limit: 5 },
      { name: 'No discount', code: '1000004', price: '12.99' },
      { name: 'Many flavours', code: null, off: '7' },
    ],
  });
  it('reads final prices, amounts off, channels, limits and dates', () => {
    const { items, current, numbered } = parseSavingsPage(page, '2026-12-24');
    expect(current).toBe(true);
    expect(numbered).toBe(4);
    expect(items.get('1000001')).toEqual({ final: 9.99, off: 5, channel: 'both', limit: 10, start: '2026-12-21', end: '2027-01-18' });
    expect(items.get('1000002')).toMatchObject({ final: null, off: 3.5, channel: 'warehouse', limit: null });
    expect(items.get('1000003')).toMatchObject({ final: 1399.99, off: 500, channel: 'online', limit: 5 });
  });
  it("does not borrow the next product's price", () => {
    expect(parseSavingsPage(page, '2026-12-24').items.has('1000004')).toBe(false);
  });
  it('tells "between sales" apart from "page changed"', () => {
    expect(parseSavingsPage(page, '2027-01-20')).toMatchObject({ dated: true, current: false });
    expect(parseSavingsPage('<html>Access denied</html>', '2026-12-24')).toMatchObject({ dated: false, numbered: 0 });
  });
});

describe('findDrops', () => {
  const receipt = (over = {}) => ({
    id: 'r1', status: 'active', purchaseDate: '2026-12-10', online: false, alerts: {},
    items: [{ code: '1000001', name: 'Socks', lines: [{ qty: 1, each: 14.99, gross: 14.99 }] }], ...over,
  });
  const saleOf = (over = {}) => ({ items: new Map([['1000001', { final: 9.99, off: 5, channel: 'both', limit: 10, start: '2026-12-21', end: '2027-01-18', ...over }]]) });
  const run = (r, sale, others = [], today = '2026-12-24') => findDrops({ receipt: r, others, sale, today });
  const withLines = (...lines) => receipt({ items: [{ code: '1000001', name: 'Socks', lines }] });

  it('finds a drop with the right money and deadline', () => {
    expect(run(receipt(), saleOf())).toEqual([{ code: '1000001', name: 'Socks', qty: 1, paid: 14.99, newPrice: 9.99, back: 5, claimBy: '2027-01-09', source: 'page' }]);
  });
  it('works from the amount off when that is all the page gives', () => {
    expect(run(receipt(), saleOf({ final: null, off: 4 }))[0]).toMatchObject({ newPrice: 10.99, back: 4 });
  });
  it('ignores a sale already running when it was bought', () => {
    expect(run(receipt({ purchaseDate: '2026-12-22' }), saleOf())).toEqual([]);
    expect(run(receipt({ purchaseDate: '2026-12-21' }), saleOf())).toEqual([]);
  });
  it('promises the smaller refund when regional prices differ', () => {
    expect(run(withLines({ qty: 1, each: 15.99, gross: 15.99 }), saleOf())[0].back).toBe(5);
    expect(run(withLines({ qty: 1, each: 13.99, gross: 13.99 }), saleOf())[0].back).toBe(4);
  });
  it('counts only the extra saving over an earlier one', () => {
    expect(run(withLines({ qty: 1, each: 12.99, gross: 14.99 }), saleOf())[0].back).toBe(3);
  });
  it('multiplies by quantity, up to the limit', () => {
    expect(run(withLines({ qty: 3, each: 14.99, gross: 14.99 }), saleOf({ limit: 2 }))[0]).toMatchObject({ qty: 2, back: 10 });
  });
  it('keeps warehouse and online prices apart', () => {
    expect(run(receipt(), saleOf({ channel: 'online' }))).toEqual([]);
    expect(run(receipt({ online: true }), saleOf({ channel: 'warehouse' }))).toEqual([]);
  });
  it('stops after the claim-by date', () => {
    expect(run(receipt(), saleOf(), [], '2027-01-09')).toHaveLength(1);
    expect(run(receipt(), saleOf(), [], '2027-01-10')).toEqual([]);
  });
  it('skips weights, untrusted prices and dismissed items', () => {
    const base = receipt().items[0];
    expect(run(receipt({ items: [{ ...base, byWeight: true }] }), saleOf())).toEqual([]);
    expect(run(receipt({ items: [{ ...base, uncertain: true }] }), saleOf())).toEqual([]);
    expect(run(receipt({ alerts: { 1000001: { status: 'dismissed' } } }), saleOf())).toEqual([]);
  });
  it('after a claim, measures from the adjusted price', () => {
    const r = receipt({ alerts: { 1000001: { status: 'claimed', newPrice: 9.99, claimedPrice: 9.99 } } });
    expect(run(r, saleOf())).toEqual([]);
    expect(run(r, saleOf({ final: 7.99, off: 7 }))[0]).toMatchObject({ paid: 9.99, back: 2 });
  });
  it('spots a cheaper price on a later receipt', () => {
    const later = receipt({ id: 'r2', purchaseDate: '2026-12-20', items: [{ code: '1000001', name: 'Socks', lines: [{ qty: 1, each: 11.99, gross: 11.99 }] }] });
    expect(run(receipt(), null, [later])[0]).toMatchObject({ back: 3, source: 'receipt', seenOn: '2026-12-20' });
    expect(run(later, null, [receipt()])).toEqual([]);
  });
  describe('comparing two receipts', () => {
    const milk = (over, line) => receipt({ ...over, items: [{ code: '1000001', name: 'Socks', lines: [{ qty: 1, ...line }] }] });
    const promo = milk({ id: 'r2', purchaseDate: '2026-12-15' }, { each: 9.99, gross: 14.99 });
    it("ignores another receipt's instant saving once the page shows it is over", () => {
      expect(run(receipt(), { items: new Map() }, [promo])).toEqual([]);
      expect(run(receipt(), null, [promo])).toHaveLength(1);
    });
    it('ignores prices from a different warehouse', () => {
      const cheap = (warehouse) => milk({ id: 'r2', purchaseDate: '2026-12-15', warehouse }, { each: 11.99, gross: 11.99 });
      const here = receipt({ warehouse: 'Kirkland #8' });
      expect(run(here, null, [cheap('Tacoma #95')])).toEqual([]);
      expect(run(here, null, [cheap('KIRKLAND  #8')])).toHaveLength(1);
      expect(run(here, null, [cheap('')])).toHaveLength(1);
      // Paper receipts pad the number: "Seattle #01" is the app's "SEATTLE #1".
      expect(run(receipt({ warehouse: 'Seattle #01' }), null, [cheap('SEATTLE #1')])).toHaveLength(1);
    });
  });
  it('does not mistake a missed quantity for a drop', () => {
    const paneer = (id, purchaseDate, each) => receipt({ id, purchaseDate, items: [{ code: '1550956', name: 'Paneer', lines: [{ qty: 1, each, gross: each }] }] });
    expect(run(paneer('a', '2026-12-10', 28.17), null, [paneer('b', '2026-12-20', 9.39)])).toEqual([]);
  });
  it('does not mistake a lighter package for a drop', () => {
    const meat = (id, purchaseDate, each) => receipt({ id, purchaseDate, items: [{ code: '33333', name: 'Beef', lines: [{ qty: 1, each, gross: each }] }] });
    expect(run(meat('a', '2026-12-10', 18.42), null, [meat('b', '2026-12-20', 15.13)])).toEqual([]);
  });
});
