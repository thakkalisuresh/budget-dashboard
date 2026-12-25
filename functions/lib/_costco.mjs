/**
 * Costco price-drop rules. Pure functions only: no network, no Firestore, no
 * clock. Callers pass `today` in, so every date rule is testable.
 *
 * Files in lib/ are shared modules, not standalone deployed functions.
 *
 * The rules behind this file (Costco's "Requesting a Price Match" policy):
 *   - an adjustment must be requested within 30 days of purchase AND while the
 *     lower price is still running
 *   - a warehouse purchase is adjusted at the warehouse it was bought from
 *   - warehouse and costco.com prices are not matched against each other
 */
import { createHash } from 'node:crypto';
import { normDiscountCode, round2 } from './_receipt-discounts.mjs';

export const WINDOW_DAYS = 30;
export const REMIND_WITHIN_DAYS = 3;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/* ── Dates (YYYY-MM-DD strings, which compare correctly as text) ─────────── */

const toMs = (iso) => Date.parse(`${iso}T00:00:00Z`);
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);

/** True only for a real calendar date (rejects 2026-02-31). */
export function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO.test(value)) return false;
  const ms = toMs(value);
  return !Number.isNaN(ms) && fromMs(ms) === value;
}
export const addDays = (iso, n) => fromMs(toMs(iso) + n * 86_400_000);
export const daysBetween = (a, b) => Math.round((toMs(b) - toMs(a)) / 86_400_000);

/** "Jan 23" */
export function fmtDate(iso) {
  return new Date(toMs(iso)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** "Mon, Dec 28" */
export function fmtDay(iso) {
  return new Date(toMs(iso)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** The scheduled checks after `today`, up to `until`. Keep in step with costco-watch.mjs. */
export function checkDays(today, until) {
  const days = [];
  for (let d = addDays(today, 1); d <= until; d = addDays(d, 1)) {
    if ([1, 4].includes(new Date(toMs(d)).getUTCDay())) days.push(d);
  }
  return days;
}

function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return fromMs(Date.UTC(y, Math.floor(n / 31) - 1, (n % 31) + 1));
}

/** Days US warehouses are closed. */
export function isWarehouseClosed(iso) {
  const y = Number(iso.slice(0, 4));
  const md = iso.slice(5);
  if (md === '01-01' || md === '07-04' || md === '12-25') return true;
  const d = new Date(toMs(iso));
  const dow = d.getUTCDay(), day = d.getUTCDate(), month = d.getUTCMonth();
  if (month === 4 && dow === 1 && day > 24) return true;               // Memorial Day
  if (month === 8 && dow === 1 && day <= 7) return true;               // Labor Day
  if (month === 10 && dow === 4 && day >= 22 && day <= 28) return true; // Thanksgiving
  return iso === easter(y);
}

/**
 * Last day an adjustment can be requested: 30 days after purchase or the end of
 * the sale, whichever is first. A warehouse deadline that lands on a closure
 * moves to the day before, because nobody is at the counter on the day itself.
 */
export function claimByDate({ purchaseDate, saleEnd = null, online = false }) {
  let by = addDays(purchaseDate, WINDOW_DAYS);
  if (saleEnd && saleEnd < by) by = saleEnd;
  if (!online) while (isWarehouseClosed(by)) by = addDays(by, -1);
  return by;
}

/* ── Receipts ────────────────────────────────────────────────────────────── */

/** A Costco purchase that can be price adjusted. Fuel never can. */
export function isCostcoPurchase(vendor) {
  const v = String(vendor || '');
  return /costco/i.test(v) && !/\b(gas|fuel|gasoline)\b/i.test(v);
}
export const isOnlineVendor = (vendor) => /costco\s*\.\s*com/i.test(String(vendor || ''));

/** Two receipts known to be from different warehouses ("Kirkland #8", "Tacoma #95").
 *  Paper prints "#01" where the app prints "#1". */
function differentWarehouse(a, b) {
  const key = (w) => /#\s*0*(\d+)/.exec(w || '')?.[1] || String(w || '').toLowerCase().replace(/[^a-z]/g, '');
  const [x, y] = [key(a), key(b)];
  // A name against a number can't be compared, so it isn't a known difference.
  return Boolean(x && y) && /\d/.test(x) === /\d/.test(y) && x !== y;
}

/** Article number as bare digits ("E 0001860911" → "1860911"), or null. */
export function costcoCode(raw) {
  const m = /^e?0*(\d{3,8})$/.exec(normDiscountCode(raw));
  return m ? m[1] : null;
}

/** Same length and at most one digit apart: one misread digit. */
function nearlySame(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  return diff <= 1;
}

/** Collapse single units into [{ qty, each, gross }], identical ones together. */
function groupUnits(units) {
  const lines = [];
  for (const u of units) {
    const same = lines.find(l => l.each === u.each && l.gross === u.gross);
    if (same) same.qty += 1;
    else lines.push({ qty: 1, each: u.each, gross: u.gross });
  }
  return lines;
}

/**
 * Give each "3 @ 4.99" line to the item it belongs to.
 *
 * Costco prints it above the item, and the AI reader often credits it to the
 * item before (14 of 132 items on real receipts). So the reader only copies
 * these lines, and arithmetic decides: 3 × 4.99 is the item that cost 14.97.
 *
 * The reader can also invent such a line. When the receipt adds up (`addsUp`),
 * the amounts are right, so a line resembling no item is ignored.
 *
 * @returns quantities: product index → quantity; doubtful: indexes whose
 *          quantity can't be trusted
 */
function matchMultiBuys(products, multiBuys, addsUp) {
  const cents = (n) => Math.round(n * 100);
  const quantities = new Map();
  const doubtful = new Set();
  for (const m of Array.isArray(multiBuys) ? multiBuys : []) {
    const at = (amount) => products.map((_, n) => n).filter(n => !quantities.has(n) && cents(products[n].amount) === cents(amount));
    const matches = at(m.quantity * m.unit_price);
    if (matches.length) {
      quantities.set(matches[0], m.quantity);
      // Two different items at the same total: it could be either one.
      if (new Set(matches.map(n => costcoCode(products[n].code))).size > 1) matches.forEach(n => doubtful.add(n));
      continue;
    }
    if (addsUp) {
      // The amounts are right, so one of these numbers was misread, or all of it made up.
      const unit = cents(m.unit_price);
      products.forEach((p, n) => {
        const amount = cents(p.amount);
        const wrongQuantity = amount > unit && amount % unit === 0;
        const wrongPrice = amount % m.quantity === 0 && nearlySame(String(amount / m.quantity), String(unit));
        if (!quantities.has(n) && (wrongQuantity || wrongPrice)) doubtful.add(n);
      });
      continue;
    }
    // The reader gave a unit price instead of the line total, or misread a number.
    const units = at(m.unit_price);
    (units.length ? units : products.map((_, n) => n)).forEach(n => doubtful.add(n));
  }
  return { quantities, doubtful };
}

/**
 * Turn one extracted receipt into the items worth watching.
 *
 * Works from the raw extraction rather than the split's netted items, because
 * applyDiscounts gives each LINE one discount, and a "3 @ 4.99" line can carry
 * three. `each` is what one unit really cost; `gross` is its price before
 * instant savings.
 *
 * An item is `uncertain` when the price paid cannot be trusted. Those are saved
 * and listed, but never alerted on until someone corrects them.
 */
export function buildCostcoItems({ items = [], discounts = [], multi_buys: multiBuys = [], total_amount: total, tax_amount: tax } = {}) {
  const products = [];
  const savings = [];
  let skipped = 0;

  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it.amount !== 'number' || !Number.isFinite(it.amount) || it.amount === 0) continue;
    if (it.amount < 0) { savings.push({ code: costcoCode(it.code), amount: -it.amount }); continue; }
    products.push(it);
  }
  for (const d of Array.isArray(discounts) ? discounts : []) {
    const amount = Math.abs(Number(d?.amount));
    if (amount > 0 && Number.isFinite(amount)) savings.push({ code: costcoCode(d.applies_to_code ?? d.code), amount });
  }

  const sum = (list) => list.reduce((t, x) => t + x.amount, 0);
  const addsUp = typeof tax === 'number' && typeof total === 'number'
    && Math.abs(sum(products) - sum(savings) + tax - total) < 0.015;
  const { quantities, doubtful } = matchMultiBuys(products, multiBuys, addsUp);

  const byCode = new Map();
  products.forEach((p, n) => {
    const code = costcoCode(p.code);
    if (!code) { skipped++; return; }
    const quantity = quantities.get(n) || 1;
    // A fractional quantity is a weight.
    const byWeight = p.sold_by_weight === true || !Number.isInteger(quantity);
    const qty = byWeight ? 1 : quantity;
    const gross = round2(p.amount / qty);

    const item = byCode.get(code) || { code, name: String(p.name || 'Item').trim().slice(0, 80) || 'Item', units: [], printed: 0, byWeight: false, uncertain: false };
    item.printed += 1;
    if (byWeight) item.byWeight = true;
    if (doubtful.has(n)) item.uncertain = true;
    for (let i = 0; i < qty; i++) item.units.push({ gross, each: gross });
    byCode.set(code, item);
  });

  const orphans = [];
  const savedByCode = new Map();
  for (const s of savings) {
    if (s.code && byCode.has(s.code)) savedByCode.set(s.code, [...(savedByCode.get(s.code) || []), s.amount]);
    else orphans.push(s);
  }
  for (const [code, amounts] of savedByCode) {
    const item = byCode.get(code);
    const { units } = item;
    if (amounts.length > units.length) {
      item.uncertain = true;
    } else if (amounts.length > 1 || item.printed === units.length) {
      // One saving per unit, in order. Units past the sale limit get none.
      amounts.forEach((a, i) => { units[i].each = round2(units[i].each - a); });
    } else {
      // A single saving on a "3 @ 4.99" line covers the whole line.
      units.forEach(u => { u.each = round2(u.each - amounts[0] / units.length); });
    }
    if (units.some(u => u.each < 0)) item.uncertain = true;
  }

  // A saving that matches nothing means some item cost less than it looks. If
  // one digit was misread we know which; otherwise it could be any of them.
  for (const o of orphans) {
    const close = o.code ? [...byCode.values()].filter(i => nearlySame(i.code, o.code)) : [];
    for (const i of close.length ? close : byCode.values()) i.uncertain = true;
  }

  const out = [];
  for (const { units, printed: _printed, ...item } of byCode.values()) {
    const paid = units.filter(u => u.each > 0.005 || item.uncertain);
    if (paid.length) out.push({ ...item, lines: groupUnits(paid) });
  }
  return { items: out, skipped };
}

/**
 * Same receipt, same id, however many times it is sent or confirmed. That is
 * what stops a double tap or a second photo from watching everything twice.
 */
export function receiptId({ purchaseDate, total, items }) {
  const key = [purchaseDate || 'undated', Number(total).toFixed(2), ...items.map(i => i.code).sort()].join('|');
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * The same paper receipt read twice, with a digit or the date read differently
 * the second time: same total, compatible dates, mostly the same items.
 */
export function sameReceipt(a, b) {
  if (Math.abs(a.total - b.total) > 0.005) return false;
  const known = (r) => r.purchaseDate && !r.dateAssumed;
  if (known(a) && known(b) && a.purchaseDate !== b.purchaseDate) return false;
  const codes = new Set(a.items.map(i => i.readCode || i.code));
  const shared = b.items.filter(i => codes.has(i.readCode || i.code)).length;
  return shared > 0 && shared >= Math.max(a.items.length, b.items.length) / 2;
}

/* ── Costco's US savings page ────────────────────────────────────────────── */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', trade: '™' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
  });
}

/** Visible text with "| " wherever markup separated two pieces. */
export function pageText(html) {
  const stripped = String(html)
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, '|');
  return decode(stripped).replace(/\s+/g, ' ').replace(/(\| ?)+/g, '| ');
}

const usDate = (m, d, y) => `${y.length === 2 ? `20${y}` : y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;

// "$| 1| ,| 399| .| 99" → 1399.99
const MONEY = String.raw`\$\| ?(\d{1,3}(?:(?:\| ?)?,(?:\| ?)?\d{3})*)(?:\| ?\.\| ?(\d{2}))?`;
const FINAL_RE = new RegExp(String.raw`${MONEY}\| ?After \$([\d,]+(?:\.\d{1,2})?) OFF`, 'i');
const OFF_RE = new RegExp(String.raw`Save\| ?${MONEY}`, 'i');
const money = (whole, cents) => Number(`${whole.replace(/[^\d]/g, '')}.${cents || '00'}`);

/**
 * Read the page into a lookup by item number.
 *
 * Each product is shown one of two ways:
 *   "$9.99 After $5 OFF"  → { final: 9.99, off: 5 }
 *   "Save $4"             → { final: null, off: 4 }
 *
 * `current` is false when the page has sale dates but none cover today, which
 * is normal in the gap between two sales. No dates at all means the page
 * changed; that and a suspiciously short list are the caller's to report.
 */
export function parseSavingsPage(html, today) {
  const text = pageText(html);
  const ranges = [...text.matchAll(/Valid (\d{1,2})\/(\d{1,2})\/(\d{2,4}) ?[-–—] ?(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g)]
    .map(m => ({ at: m.index, start: usDate(m[1], m[2], m[3]), end: usDate(m[4], m[5], m[6]) }))
    .filter(r => isIsoDate(r.start) && isIsoDate(r.end));

  // "Item numbers vary." is a boundary too: without it, a product would pick up
  // the price of the unnumbered one that follows it.
  const marks = [...text.matchAll(/\bItem (?:(\d{3,8})\b|numbers vary)/gi)];
  const items = new Map();
  let numbered = 0;
  marks.forEach((m, i) => {
    if (!m[1]) return;
    numbered++;
    const range = ranges.filter(r => r.at < m.index).pop();
    if (!range || today < range.start || today > range.end) return;

    const after = text.slice(m.index + m[0].length, marks[i + 1]?.index ?? m.index + 600);
    const final = FINAL_RE.exec(after);
    const off = OFF_RE.exec(after);
    let price = null;
    if (final && (!off || final.index < off.index)) price = { final: money(final[1], final[2]), off: Number(final[3].replace(/,/g, '')) };
    else if (off) price = { final: null, off: money(off[1], off[2]) };
    if (!price || !(price.off > 0)) return;

    const before = text.slice(marks[i - 1] ? marks[i - 1].index + marks[i - 1][0].length : Math.max(0, m.index - 600), m.index);
    const tags = [...before.matchAll(/\| (Online Only|Warehouse Only|Warehouse\| ?&\| ?Online)\|/gi)];
    const tag = tags.length ? tags[tags.length - 1][1].toLowerCase() : '';
    const limit = /Limit (\d+)/i.exec(after.slice(0, 160));
    items.set(costcoCode(m[1]) || m[1], {
      ...price,
      channel: tag === 'online only' ? 'online' : tag === 'warehouse only' ? 'warehouse' : 'both',
      limit: limit ? Number(limit[1]) : null,
      start: range.start,
      end: range.end,
    });
  });

  return {
    items,
    numbered,
    dated: ranges.length > 0,
    current: ranges.some(r => r.start <= today && today <= r.end),
  };
}

/* ── Finding drops ───────────────────────────────────────────────────────── */

/**
 * Shelf prices end in 9 or 7. Random-weight items (meat, cheese) end in
 * anything, and their total changes with the package, not the price. Used only
 * when comparing two receipts, where the weight is not always visible.
 */
const looksLikeShelfPrice = (n) => [7, 9].includes(Math.round(n * 100) % 10);

/** Exactly 2×, 3×… the other price means a missed quantity, not a sale. */
const looksLikeMultiple = (a, b) => Math.round(a / b) >= 2 && Math.abs(a / b - Math.round(a / b)) < 0.01;

const units = (item) => item.lines.flatMap(l => Array.from({ length: l.qty }, () => l));

/**
 * Every drop on one receipt that can still be claimed today.
 *
 * @param receipt  saved receipt
 * @param others   the household's other saved receipts
 * @param sale     parseSavingsPage() result, or null when the page was unusable
 */
export function findDrops({ receipt, others = [], sale = null, today }) {
  if (receipt.status !== 'active' || !receipt.purchaseDate) return [];
  const { purchaseDate, online = false } = receipt;
  const drops = [];

  for (const item of receipt.items) {
    if (item.uncertain || item.byWeight) continue;
    const prior = receipt.alerts?.[item.code];
    if (prior?.status === 'dismissed') continue;
    // Once adjusted, the adjusted price is what was paid.
    const paid = (u) => Math.min(u.each, prior?.claimedPrice ?? Infinity);
    const candidates = [];

    // A sale that was already running at purchase is already on the receipt.
    const s = sale?.items.get(item.code);
    if (s && s.start > purchaseDate && s.channel !== (online ? 'warehouse' : 'online')) {
      // Prices vary by region, so when both numbers are known use the one that
      // promises less money back.
      const priceFor = (u) => round2(Math.max(s.final ?? 0, u.gross - s.off));
      candidates.push({ priceFor, limit: s.limit, saleEnd: s.end, source: 'page' });
    }

    let best = null;
    for (const o of others) {
      if (o.id === receipt.id || o.status !== 'active' || !o.purchaseDate) continue;
      if (Boolean(o.online) !== Boolean(online) || o.purchaseDate <= purchaseDate || o.purchaseDate > today) continue;
      if (differentWarehouse(o.warehouse, receipt.warehouse)) continue;
      const match = o.items.find(i => i.code === item.code && !i.uncertain && !i.byWeight);
      if (!match || !match.lines.every(l => looksLikeShelfPrice(l.gross)) || !item.lines.every(l => looksLikeShelfPrice(l.gross))) continue;
      // An instant saving on that receipt may be over by now. The page says which
      // sales are running, so when it is readable compare shelf prices only.
      if (item.lines.some(a => match.lines.some(b => looksLikeMultiple(a.gross, b.gross)))) continue;
      const each = Math.min(...match.lines.map(l => (sale ? l.gross : l.each)));
      if (!best || each < best.each) best = { each, seenOn: o.purchaseDate };
    }
    if (best) candidates.push({ priceFor: () => best.each, limit: null, saleEnd: null, source: 'receipt', seenOn: best.seenOn });

    let top = null;
    for (const c of candidates) {
      const claimBy = claimByDate({ purchaseDate, saleEnd: c.saleEnd, online });
      if (claimBy < today) continue;
      const cheaper = units(item)
        .map(u => ({ paid: paid(u), now: c.priceFor(u) }))
        .filter(u => u.now > 0 && u.paid - u.now >= 0.01)
        .sort((a, b) => (b.paid - b.now) - (a.paid - a.now))
        .slice(0, c.limit || undefined);
      if (!cheaper.length) continue;
      const back = round2(cheaper.reduce((t, u) => t + u.paid - u.now, 0));
      if (!top || back > top.back) {
        top = {
          code: item.code, name: item.name, qty: cheaper.length,
          paid: cheaper[0].paid, newPrice: cheaper[0].now, back, claimBy,
          source: c.source, ...(c.seenOn ? { seenOn: c.seenOn } : {}),
        };
      }
    }
    if (top) drops.push(top);
  }
  return drops;
}
