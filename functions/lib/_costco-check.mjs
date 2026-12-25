/**
 * The price check: read Costco's savings page, compare it with saved receipts,
 * and message whoever bought something that is now cheaper.
 *
 * Shared by the scheduled function (costco-watch.mjs) and the bot's
 * COSTCO CHECK command, which runs it without sending anything.
 */
import { makeClient } from './mf-holdings/_http.mjs';
import { sendMessage, kbCostcoDrops } from './_telegram.mjs';
import { expenseRowExists } from './_sheets.mjs';
import { reportError } from './_error-log.mjs';
import { localToday } from './_time.mjs';
import { daysBetween, findDrops, fmtDate, parseSavingsPage, REMIND_WITHIN_DAYS } from './_costco.mjs';
import { alertsEnabled, listActiveReceipts, recordAlerts } from './_costco-store.mjs';

export const SAVINGS_URL = 'https://www.costco.com/warehouse-savings.html';
const USER_AGENT = 'FundientBudgetBot/1.0 (private household budget tool)';
// The page normally lists about 200 numbered items. Far fewer means it changed
// or something other than the page came back.
const MIN_ITEMS = 50;
const DROPS_PER_MESSAGE = 8;

const client = makeClient({ allowedHosts: ['www.costco.com'], timeoutMs: 30_000 });

/** Fetch and parse the savings page. Throws when it can't be trusted. */
export async function fetchSavings(today, { get = client.get } = {}) {
  const { buffer } = await get(SAVINGS_URL, {
    phase: 'costco savings', accept: 'text/html', headers: { 'User-Agent': USER_AGENT }, retries: 1,
  });
  const sale = parseSavingsPage(buffer.toString('utf8'), today);
  if (!sale.dated) throw new Error('no sale dates found on the savings page');
  if (sale.current && sale.items.size < MIN_ITEMS) {
    throw new Error(`only ${sale.items.size} priced items found on the savings page (${sale.numbered} numbered)`);
  }
  return sale;
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = (n) => `$${Number(n).toFixed(2)}`;

/** Is the expense this item was logged under still there? */
async function stillLogged(receipt, item) {
  if (receipt.manual) return true;
  for (const row of receipt.rows.filter(r => r.category === item.category)) {
    try {
      if (await expenseRowExists(row)) return true;
    } catch (e) {
      // Can't tell. An extra alert costs less than a missed refund.
      console.warn('costco-check: could not verify expense row', e.message);
      return true;
    }
  }
  return false;
}

/** What to say about one receipt: new drops, better drops, and last calls. */
export function pickNews({ receipt, drops, today }) {
  const news = [];
  const seen = new Set();
  for (const d of drops) {
    const prior = receipt.alerts?.[d.code];
    const better = !prior || prior.status === 'claimed'
      // The old alert's deadline passed unclaimed, and a new sale has started.
      || prior.claimBy < today
      || d.newPrice < prior.newPrice - 0.005;
    if (!better) continue;
    seen.add(d.code);
    news.push({ ...d, kind: 'drop' });
  }
  for (const [code, a] of Object.entries(receipt.alerts || {})) {
    if (seen.has(code) || a.status !== 'open' || a.reminded) continue;
    const left = daysBetween(today, a.claimBy);
    if (left < 0 || left > REMIND_WITHIN_DAYS) continue;
    if (!receipt.items.some(i => i.code === code)) continue;
    news.push({ ...a, code, kind: 'reminder' });
  }
  return news;
}

function describe(n, i, receipt, today) {
  const left = daysBetween(today, n.claimBy);
  const when = left === 0 ? 'today' : left === 1 ? 'tomorrow' : `by ${fmtDate(n.claimBy)}`;
  const qty = n.qty > 1 ? ` × ${n.qty}` : '';
  const where = receipt.online ? 'costco.com' : receipt.warehouse || 'the same warehouse';
  return [
    `<b>${i}. ${esc(n.name)}</b> (item ${n.code})${n.kind === 'reminder' ? ' ⏰ last call' : ''}`,
    `   Paid ${usd(n.paid)}${qty}, now ${usd(n.newPrice)}. Get back about <b>${usd(n.back)}</b>`,
    `   Ask ${when} · ${receipt.dateAssumed ? 'logged' : 'bought'} ${fmtDate(receipt.purchaseDate)} at ${esc(where)}`,
    ...(n.source === 'receipt' ? [`   Seen on your ${fmtDate(n.seenOn)} receipt, so check it's still that price`] : []),
  ].join('\n');
}

export function buildDropMessage(batch, today) {
  const total = batch.reduce((s, b) => s + b.news.back, 0);
  const instore = batch.some(b => !b.receipt.online);
  const online = batch.some(b => b.receipt.online);
  return [
    `💸 Costco price drops: about ${usd(total)} to claim`,
    '',
    batch.map((b, i) => describe(b.news, i + 1, b.receipt, today)).join('\n\n'),
    '',
    ...(instore ? ['In store: take your card to the membership counter at the warehouse you bought it from.'] : []),
    ...(online ? ['Online: https://www.costco.com/PriceAdjustmentView'] : []),
    'Costco has the final say.',
  ].join('\n');
}

/**
 * @param dryRun  look, but send and record nothing (COSTCO CHECK)
 * @returns { receipts, drops, sent, sale, pageError, muted }
 */
export async function runCostcoCheck({ today = localToday(), dryRun = false, fetchSale = fetchSavings } = {}) {
  const receipts = await listActiveReceipts(today);
  const out = { receipts: receipts.length, drops: 0, sent: 0, sale: null, pageError: null, muted: false };
  if (!receipts.length && !dryRun) return out;

  try {
    out.sale = await fetchSale(today);
  } catch (e) {
    // Not "no drops": say the page couldn't be read, and still compare receipts.
    out.pageError = e.message;
    await reportError('CST-001', e, { step: 'savings-page' });
  }

  const byChat = new Map();
  for (const receipt of receipts) {
    const drops = findDrops({ receipt, others: receipts, sale: out.sale, today });
    for (const news of pickNews({ receipt, drops, today })) {
      const item = receipt.items.find(i => i.code === news.code);
      if (!(await stillLogged(receipt, item))) continue;
      out.drops++;
      const list = byChat.get(receipt.chatId) || [];
      list.push({ receipt, news });
      byChat.set(receipt.chatId, list);
    }
  }
  if (dryRun || out.drops === 0) return out;
  if (!(await alertsEnabled())) { out.muted = true; return out; }

  for (const [chatId, list] of byChat) {
    list.sort((a, b) => a.news.claimBy.localeCompare(b.news.claimBy) || b.news.back - a.news.back);
    for (let i = 0; i < list.length; i += DROPS_PER_MESSAGE) {
      const batch = list.slice(i, i + DROPS_PER_MESSAGE);
      try {
        const res = await sendMessage(chatId, buildDropMessage(batch, today),
          kbCostcoDrops(batch.map(b => ({ receiptId: b.receipt.id, code: b.news.code, price: b.news.newPrice }))));
        if (!res?.ok) throw new Error(`Telegram refused the message (HTTP ${res?.status ?? '?'})`);
        out.sent += batch.length;
        await recordBatch(batch, today);
      } catch (e) {
        // Anything not recorded is tried again on the next run.
        await reportError('CST-003', e, { step: 'alert', count: batch.length });
      }
    }
  }
  return out;
}

async function recordBatch(batch, today) {
  const byReceipt = new Map();
  for (const { receipt, news } of batch) {
    const { kind, ...alert } = news;
    const prior = receipt.alerts?.[news.code];
    byReceipt.set(receipt.id, {
      ...byReceipt.get(receipt.id),
      [news.code]: {
        ...(kind === 'reminder' ? prior : alert),
        status: 'open',
        reminded: daysBetween(today, news.claimBy) <= REMIND_WITHIN_DAYS,
        sentAt: new Date().toISOString(),
      },
    });
  }
  for (const [id, updates] of byReceipt) await recordAlerts(id, updates);
}
