/**
 * The Telegram side of Costco price checks: saving a receipt when it is logged,
 * the COSTCO commands, and the buttons on an alert.
 */
import { reportError } from './_error-log.mjs';
import { localToday } from './_time.mjs';
import { normalizePurchaseDate, repairPurchaseYear } from './_extraction.mjs';
import { round2 } from './_receipt-discounts.mjs';
import {
  addDays, buildCostcoItems, checkDays, costcoCode, fmtDate, fmtDay, isCostcoPurchase, isIsoDate, isOnlineVendor, WINDOW_DAYS,
} from './_costco.mjs';
import { alertsEnabled, editReceipt, listActiveReceipts, moveRow, removeSplit, saveReceipt, setAlertsEnabled, syncSplit } from './_costco-store.mjs';
import { runCostcoCheck } from './_costco-check.mjs';

// Longer than any healthy Firestore write; short enough to still reply in time.
const SAVE_TIMEOUT_MS = 8000;
const ADD_WINDOW_MS = 10 * 60 * 1000;
const ADD_KEY = (userId) => `awaiting_costco:${userId}`;
const LIST_KEY = (userId) => `costco_list:${userId}`;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = (n) => `$${Number(n).toFixed(2)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Firestore retries quietly for a long time. A price check isn't worth that wait. */
function withTimeout(promise) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), SAVE_TIMEOUT_MS); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** The part of an extraction worth keeping, or null if it isn't a Costco receipt. */
export function costcoReceiptFrom(data) {
  if (!isCostcoPurchase(data?.store_name)) return null;
  const { items } = buildCostcoItems(data);
  if (!items.length) return null;
  return {
    vendor: data.store_name,
    online: isOnlineVendor(data.store_name),
    warehouse: typeof data.warehouse === 'string' ? data.warehouse.trim().slice(0, 60) : '',
    purchaseDate: isIsoDate(data.purchase_date) ? data.purchase_date : null,
    total: Number(data.total_amount) || 0,
    items,
  };
}

/** One line for the reply that just logged or saved a receipt. */
async function watchLine({ doc, existed }, today) {
  if (!doc.purchaseDate) return "👀 I couldn't read the purchase date. Send COSTCO DATE 12/20 (the real date) to watch prices.";
  if (doc.expiresOn < today) return `👀 Bought more than ${WINDOW_DAYS} days ago, so there's nothing left to claim.`;
  const check = doc.items.filter(i => i.uncertain).length;
  const days = checkDays(today, doc.expiresOn);
  // If the setting can't be read, assume the default.
  const on = await withTimeout(alertsEnabled()).catch(() => true);
  const schedule = !on ? 'Alerts are off, so I won\'t message you. Turn them on with COSTCO ALERTS ON.'
    : !days.length ? `That's before my next check, so I won't catch any more drops on this receipt.`
    : days.length === 1 ? `One check left: ${fmtDay(days[0])} at 8 AM. I'll message you only if there's money to claim.`
    : `I check every Monday and Thursday at 8 AM. Next: ${fmtDay(days[0])}. Last: ${fmtDay(days.at(-1))}. I'll message you only if there's money to claim.`;
  return `👀 ${existed ? 'Already watching' : 'Watching'} ${plural(doc.items.length, 'item')} for price drops until ${fmtDate(doc.expiresOn)}.`
    + (check ? ` ${check} need${check === 1 ? 's' : ''} checking: send COSTCO.` : '')
    + `\n${schedule}`
    + (doc.dateAssumed ? "\nI couldn't see the purchase date, so I assumed today. If that's wrong, send COSTCO DATE 12/20 (the real date)." : '');
}

/**
 * Save a receipt the split flow has just logged. Never throws: the expense is
 * already written, and a lost price watch must not look like a lost expense.
 *
 * @returns the line to add to the reply, or null when not applicable
 */
export async function watchLoggedReceipt(ctx, { receipt, driveFileId, splitId, entries, allItems }) {
  if (!receipt) return null;
  const today = localToday();
  try {
    // A category whose row failed to write has no expense behind it.
    const logged = new Set(entries.map(e => e.category));
    const items = receipt.items
      .map(i => ({ ...i, category: allItems.find(a => costcoCode(a.code) === i.code)?.category || null }))
      .filter(i => logged.has(i.category));
    if (!items.length) return null;
    // Photos often cut off the date at the bottom of the receipt. The expense is
    // dated today in that case, so the watch is too, until COSTCO DATE says otherwise.
    const dated = receipt.purchaseDate ? {} : { purchaseDate: today, dateAssumed: true };
    const saved = await withTimeout(saveReceipt({
      ...receipt, ...dated, items,
      userId: ctx.userId, chatId: String(ctx.chatId ?? ctx.userId), driveFileId: driveFileId || null,
      rows: entries.map(e => ({ splitId, category: e.category, uuid: e.uuid, sheetId: e.sheetId })),
    }, { today }));
    return await watchLine(saved, today);
  } catch (e) {
    await reportError('CST-002', e, { step: 'save' });
    return "👀 Couldn't set up price checks for this receipt. [CST-002]";
  }
}

/**
 * The same, for a receipt logged as one expense instead of split by category.
 * The row's own uuid stands in for a splitId.
 */
export function watchWholeReceipt(ctx, { data, driveFileId, category, uuid, sheetId }) {
  const receipt = costcoReceiptFrom(data);
  return watchLoggedReceipt(ctx, {
    receipt, driveFileId, splitId: uuid,
    entries: [{ category, uuid, sheetId }],
    allItems: (receipt?.items || []).map(i => ({ code: i.code, category })),
  });
}

/** Keep the watch in step with an edited expense. Never throws. */
export async function followExpenseEdit({ from, to, txDate }) {
  try {
    await withTimeout(moveRow({ from, to, purchaseDate: isIsoDate(txDate) ? txDate : null }, localToday()));
  } catch (e) { await reportError('CST-002', e, { step: 'edit' }); }
}

/** Keep the watch in step with UNDO. Never throws. */
export async function unwatchSplit(splitId) {
  try { await withTimeout(removeSplit(splitId, localToday())); } catch (e) { await reportError('CST-002', e, { step: 'undo' }); }
}

/** Keep the watch in step with "Fix a category". Never throws. */
export async function followSplitFix({ splitId, entries, item }) {
  try {
    await withTimeout(syncSplit({ splitId, entries, code: costcoCode(item.code), category: item.category }, localToday()));
  } catch (e) { await reportError('CST-002', e, { step: 'split-fix' }); }
}

/* ── COSTCO ADD: save old receipts without logging them ──────────────────── */

/** Throws if it can't tell: guessing "no" could log a photo that must not be. */
export async function isCostcoAddMode(ctx) {
  const s = await ctx.store.get(ADD_KEY(ctx.userId), { type: 'json' });
  if (!s) return false;
  if (new Date(s.expires) > new Date()) return true;
  await ctx.store.delete(ADD_KEY(ctx.userId)).catch(() => {});
  return false;
}

const keepAddMode = (ctx) => ctx.store.setJSON(ADD_KEY(ctx.userId), { expires: new Date(Date.now() + ADD_WINDOW_MS).toISOString() });
export const endCostcoAddMode = (ctx) => ctx.store.delete(ADD_KEY(ctx.userId)).catch(() => {});

/** A photo sent while COSTCO ADD is on. `extraction` is extractReceiptBatch's result. */
export async function handleCostcoAddReceipt(ctx, extraction) {
  await keepAddMode(ctx);
  const tail = '\n\nNot logged as an expense. Send another, or COSTCO DONE.';
  const receipts = (extraction?.ok ? extraction.transactions : []).map(costcoReceiptFrom).filter(Boolean);
  if (!receipts.length) return ctx.send(`I couldn't read Costco items from that. Try a clearer photo.${tail}`);
  const today = localToday();
  const lines = [];
  for (const receipt of receipts) {
    if (receipt.purchaseDate && addDays(receipt.purchaseDate, WINDOW_DAYS) < today) {
      lines.push(`👀 The one from ${fmtDate(receipt.purchaseDate)} is more than ${WINDOW_DAYS} days ago, so there's nothing left to claim.`);
      continue;
    }
    try {
      lines.push(await watchLine(await saveReceipt({
        ...receipt, items: receipt.items.map(i => ({ ...i, category: null })),
        userId: ctx.userId, chatId: String(ctx.chatId ?? ctx.userId), driveFileId: null, manual: true,
      }, { today }), today));
    } catch (e) {
      await reportError('CST-002', e, { step: 'add' });
      lines.push("Couldn't save that receipt. Try again in a minute. [CST-002]");
    }
  }
  return ctx.send(lines.join('\n') + tail);
}

/* ── Commands ────────────────────────────────────────────────────────────── */

// Loose after fix/remove/date/alerts: a mistyped one gets help, not an offer to
// log an expense at "COSTCO FIX". "Costco 45.23 Grocery" is still an expense.
const SUBCOMMAND = /^costco\s+(?:(?:add|done|check|help)|(?:fix|remove|date|alerts)\b.*)$/i;

/** COSTCO plus a command word. Can't be an answer to any question the bot asks. */
export const isCostcoSubcommand = (text) => SUBCOMMAND.test(text.trim());
/** Just "Costco": the list, unless the bot had asked "where?". */
export const isCostcoList = (text) => /^costco$/i.test(text.trim());

const HELP = [
  'COSTCO PRICE CHECKS',
  '• COSTCO: what I\'m watching',
  '• COSTCO ADD: save past receipts without logging them',
  '• COSTCO FIX 3 price 12.99 (or number 1234567, or qty 2)',
  '• COSTCO REMOVE 3',
  '• COSTCO DATE 12/20: set a date I couldn\'t see',
  '• COSTCO CHECK: test the price check now',
  '• COSTCO ALERTS ON / OFF: for everyone using this bot',
].join('\n');

export async function handleCostcoCommand(ctx, text) {
  const [, verb = '', ...args] = text.trim().split(/\s+/);
  try {
    switch (verb.toLowerCase()) {
      case '': return await sendList(ctx);
      case 'help': return await ctx.send(HELP);
      case 'add':
        // A waiting ATTACH would otherwise take the first photo.
        await ctx.store.delete(`awaiting_attach:${ctx.userId}`).catch(() => {});
        await keepAddMode(ctx);
        return await ctx.send("Send me your Costco receipt photos from the last 30 days. I'll watch their prices and won't log them as expenses.\n\nSend COSTCO DONE when you're finished. This turns off by itself after 10 minutes.");
      case 'done':
        await endCostcoAddMode(ctx);
        return await ctx.send('Done. New receipts will be logged as expenses again.');
      case 'date': return await setDate(ctx, args.join(' '));
      case 'remove':
        if (args.length !== 1) return await ctx.send('One at a time, like: COSTCO REMOVE 3');
        return await removeItem(ctx, args[0]);
      case 'fix':
        if (args.length !== 3) return await ctx.send('Tell me what to change, like: COSTCO FIX 3 price 12.99 (or number 1234567, or qty 2)');
        return await fixItem(ctx, ...args);
      case 'check': return await checkNow(ctx);
      case 'alerts': {
        const word = args.join(' ').toLowerCase();
        if (word !== 'on' && word !== 'off') return await ctx.send('Send COSTCO ALERTS ON or COSTCO ALERTS OFF.');
        const on = word === 'on';
        await setAlertsEnabled(on);
        return await ctx.send(on
          ? 'Costco alerts are on. I check on Mondays and Thursdays at 8 AM and only message when there\'s something to claim.'
          : 'Costco alerts are off. I\'ll keep saving receipts.');
      }
      default: return await ctx.send(HELP);
    }
  } catch (e) {
    await reportError('CST-002', e, { step: `command-${verb || 'list'}` });
    return ctx.send("That didn't work. Try again in a minute. [CST-002]");
  }
}

const mine = async (ctx) => (await listActiveReceipts(localToday())).filter(r => r.userId === ctx.userId);

function itemLine(n, item, alert) {
  const price = item.lines.map(l => `${usd(l.each)}${l.qty > 1 ? ` × ${l.qty}` : ''}`).join(' + ');
  const flag = alert?.status === 'open' ? ` 💸 ${usd(alert.back)} back by ${fmtDate(alert.claimBy)}`
    : alert?.status === 'claimed' ? ' ✅ claimed'
    : item.uncertain ? ' ⚠️ check price'
    : item.byWeight ? ' (sold by weight, not checked)' : '';
  return `${n}. ${esc(item.name)} · ${price} · ${item.code}${flag}`;
}

async function sendList(ctx) {
  const receipts = await mine(ctx);
  if (!receipts.length) {
    return ctx.send('Not watching any Costco items yet. Log a Costco receipt, or send COSTCO ADD to save past ones.');
  }
  const entries = [];
  const lines = [];
  for (const r of receipts) {
    lines.push('', `<b>${r.purchaseDate ? `${fmtDate(r.purchaseDate)}${r.dateAssumed ? ' (assumed)' : ''} · ends ${fmtDate(r.expiresOn)}` : '⚠️ Date missing: send COSTCO DATE 12/20'}</b>`);
    for (const item of r.items) {
      entries.push({ id: r.id, code: item.code });
      lines.push(itemLine(entries.length, item, r.alerts?.[item.code]));
    }
  }
  // Numbers in a later FIX or REMOVE mean this list, even if a receipt has
  // been added or has expired since.
  await ctx.store.setJSON(LIST_KEY(ctx.userId), { entries });
  lines.unshift(`👀 Watching ${plural(entries.length, 'Costco item')}`);
  const [next] = checkDays(localToday(), addDays(localToday(), 7));
  lines.push('', (await alertsEnabled()) ? `Next check: ${fmtDay(next)} at 8 AM` : 'Alerts are off: send COSTCO ALERTS ON');
  lines.push('', 'Fix one: COSTCO FIX 3 price 12.99 · COSTCO REMOVE 3 · more: COSTCO HELP');

  // Telegram caps a message at 4096 characters.
  let chunk = '';
  for (const line of lines) {
    if (chunk.length + line.length > 3800) { await ctx.send(chunk); chunk = ''; }
    chunk += (chunk ? '\n' : '') + line;
  }
  return ctx.send(chunk);
}

async function listed(ctx, rawNumber) {
  const n = Number(String(rawNumber).replace('#', ''));
  const list = await ctx.store.get(LIST_KEY(ctx.userId), { type: 'json' });
  return list?.entries?.[n - 1] || null;
}
const NO_ITEM = "I don't have that number. Send COSTCO to see the list first.";

const withoutAlerts = (alerts, ...codes) => Object.fromEntries(Object.entries(alerts || {}).filter(([c]) => !codes.includes(c)));

async function removeItem(ctx, number) {
  const target = await listed(ctx, number);
  if (!target) return ctx.send(NO_ITEM);
  let name = null;
  await editReceipt(target.id, ctx.userId, (doc) => {
    const item = doc.items.find(i => i.code === target.code);
    if (!item) return null;
    name = item.name;
    return { ...doc, items: doc.items.filter(i => i !== item), alerts: withoutAlerts(doc.alerts, item.code) };
  });
  return ctx.send(name ? `Stopped watching ${esc(name)}.` : NO_ITEM);
}

async function fixItem(ctx, number, field, rawValue) {
  const target = await listed(ctx, number);
  if (!target) return ctx.send(NO_ITEM);
  const what = field.toLowerCase();
  const value = Number(rawValue.replace(/[$,]/g, ''));
  let change;
  if (what === 'price') {
    if (!(value > 0)) return ctx.send('Send the price paid for one, like: COSTCO FIX 3 price 12.99');
    // Keep any known saving, so `gross` stays the price before discounts.
    change = (i) => ({ ...i, uncertain: false, byWeight: false, lines: i.lines.map(l => ({ ...l, each: value, gross: round2(value + Math.max(0, l.gross - l.each)) })) });
  } else if (what === 'qty' || what === 'quantity') {
    if (!Number.isInteger(value) || value < 1 || value > 99) return ctx.send('Send a whole number, like: COSTCO FIX 3 qty 2');
    // The line total was read from the receipt; only its split per unit changes.
    change = (i) => {
      const sum = (k) => i.lines.reduce((s, l) => s + l[k] * l.qty, 0);
      return { ...i, lines: [{ qty: value, each: round2(sum('each') / value), gross: round2(sum('gross') / value) }] };
    };
  } else if (what === 'number' || what === 'code' || what === 'item') {
    const code = costcoCode(rawValue);
    if (!code) return ctx.send('Send the item number from the receipt, like: COSTCO FIX 3 number 1234567');
    change = (i) => ({ ...i, code, readCode: i.readCode || i.code });
  } else {
    return ctx.send('I can fix price, number or qty. Example: COSTCO FIX 3 price 12.99');
  }

  let fixed = null;
  let clash = false;
  await editReceipt(target.id, ctx.userId, (doc) => {
    const item = doc.items.find(i => i.code === target.code);
    if (!item) return null;
    const next = change(item);
    if (next.code !== item.code && doc.items.some(i => i.code === next.code)) { clash = true; return null; }
    fixed = next;
    return {
      ...doc,
      items: doc.items.map(i => (i === item ? next : i)),
      // Old alerts were about the wrong details, so check it afresh.
      alerts: withoutAlerts(doc.alerts, item.code, next.code),
    };
  });
  if (clash) return ctx.send('That item number is already on this receipt.');
  if (!fixed) return ctx.send(NO_ITEM);
  if (fixed.code !== target.code) {
    const list = await ctx.store.get(LIST_KEY(ctx.userId), { type: 'json' });
    const entries = list.entries.map(e => (e.id === target.id && e.code === target.code ? { ...e, code: fixed.code } : e));
    await ctx.store.setJSON(LIST_KEY(ctx.userId), { entries });
  }
  const n = Number(String(number).replace('#', ''));
  return ctx.send(`Updated: ${itemLine(n, fixed, null)}`
    + (fixed.uncertain ? `\n\nStill unsure what you paid. Send COSTCO FIX ${n} price and the price of one.` : ''));
}

async function setDate(ctx, raw) {
  const today = localToday();
  // Date.parse accepts almost anything ("soon, 2026" is January 1), so only
  // recognisable dates get that far. No year means the most recent one.
  const year = today.slice(0, 4);
  const numeric = /^(\d{1,2})[/-](\d{1,2})$/.exec(raw);
  const named = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(,? \d{4})?$/i.exec(raw);
  const dated = /^\d{1,2}[/-]\d{1,2}[/-](\d{2}|\d{4})$|^\d{4}-\d{1,2}-\d{1,2}$/.test(raw);
  const full = numeric ? `${numeric[1]}/${numeric[2]}/${year}` : named && !named[1] ? `${raw}, ${year}` : named || dated ? raw : '';
  const parsed = normalizePurchaseDate(full);
  const date = isIsoDate(parsed) && parsed > today ? `${Number(parsed.slice(0, 4)) - 1}${parsed.slice(4)}` : repairPurchaseYear(parsed, today);
  if (!isIsoDate(date) || date > today) return ctx.send('Send the date on the receipt, like: COSTCO DATE 12/20');
  const undated = (await mine(ctx)).filter(r => !r.purchaseDate || r.dateAssumed).sort((a, b) => a.savedAt.localeCompare(b.savedAt)).pop();
  if (!undated) return ctx.send('No Costco receipt is waiting for a date.');
  const doc = await editReceipt(undated.id, ctx.userId, (d) => ({ ...d, purchaseDate: date, dateAssumed: false, expiresOn: addDays(date, WINDOW_DAYS) }));
  return ctx.send(doc ? await watchLine({ doc, existed: false }, today) : 'No Costco receipt is waiting for a date.');
}

async function checkNow(ctx) {
  const r = await runCostcoCheck({ dryRun: true });
  const page = r.pageError ? `⚠️ I couldn't read Costco's savings page: ${esc(r.pageError)} [CST-001]`
    : r.sale.current ? `✅ I can read Costco's savings page: ${r.sale.items.size} prices.`
    : "✅ I can read Costco's savings page, but no sale is running today.";
  return ctx.send(`${page}\n${plural(r.receipts, 'receipt')} being watched, ${plural(r.drops, 'new alert')} ready.\n\nThis was only a test, so no alerts were sent.`);
}

/* ── Alert buttons: cpa:y:<receipt>:<code> / cpa:n:<receipt>:<code> ──────── */

export async function handleCostcoCallback(ctx, payload) {
  const m = /^([yn]):([0-9a-f]{16}):(\d{3,8}):(\d{1,7})$/.exec(payload);
  if (!m) return;
  const [, answer, id, code, cents] = m;
  const price = Number(cents) / 100;
  let name = null;
  let back = null;
  try {
    await editReceipt(id, ctx.userId, (doc) => {
      const alert = doc.alerts?.[code];
      const item = doc.items.find(i => i.code === code);
      if (!alert || !item) return null;
      name = item.name;
      // An older message's button: claimed, but not at the latest price.
      back = price === alert.newPrice ? alert.back : null;
      const next = answer === 'y' ? { ...alert, status: 'claimed', claimedPrice: price } : { ...alert, status: 'dismissed' };
      return { ...doc, alerts: { ...doc.alerts, [code]: next } };
    });
  } catch (e) {
    await reportError('CST-002', e, { step: 'button' });
    return ctx.send("That didn't save. Tap it again. [CST-002]");
  }
  if (!name) return ctx.send("I'm not watching that item any more.");
  return ctx.send(answer === 'y'
    ? `🎉 Marked ${esc(name)} as claimed${back == null ? ` at ${usd(price)}` : ` (${usd(back)})`}. I'll only mention it again if it drops further.`
    : `OK, no more alerts for ${esc(name)} on that receipt.`);
}
