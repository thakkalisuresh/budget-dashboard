/**
 * Transport-agnostic bot business logic.
 * Shared by whatsapp-webhook.mjs and telegram-webhook.mjs.
 * Files in lib/ are shared modules, not standalone deployed functions.
 *
 * All handlers receive a ctx object:
 *   { store, userId, chatId, send(message, markup?) }
 */

import crypto from 'node:crypto';
import { extractReceipt, extractReceiptBatch, extractTransactionText, todayISO, CATEGORIES } from './_extraction.mjs';
import { uploadReceiptImage, moveFile, buildFolderPath } from './_drive.mjs';
import {
  getCurrentMonthSheetId, appendExpense, deleteExpenseByUUID, updateExpenseAmountByUUID,
  getTotals, getRecentExpenses, writeSalaryAmount, writeBudgetAmount,
  addCategory, checkMonthExists, getLatestMonthData, getUserSettings,
  createMonth, addSmartRule, generateUUID, expenseRowExists, RECURRING_ACTION,
  getItemMemory, appendItemMemory, mergeTransactionNotes, memoryUserId,
} from './_sheets.mjs';
import { convertToUSD } from './_currency.mjs';
import { reportError } from './_error-log.mjs';
import { trail } from './_error-context.mjs';
import { findErrorCodeInText, explainErrorCode } from './_error-codes.mjs';
import { looksLikeQuery, answerQuery } from './_query.mjs';
import { buildRewardsLine, getEffectiveRates } from './_card-rewards.mjs';
import { resolveCardName } from './_card-resolver.mjs';
import { resolveCategory, applySmartRules, CONFIDENCE_THRESHOLD } from './_categorize.mjs';
import { findDuplicates, fuzzyNamesMatch, isSameTransaction, parseRowDate } from './_duplicate-match.mjs';
import {
  kbYesCancel, kbYesSkip, kbConfirmDelete, kbSplitCategory, kbCategoryConfirm, kbLogAnywayCancel,
  kbConfirmReceipt, kbLogAnywayReceipt, kbBatchReceipt, kbEditMenu, kbCategoryPicker, kbCardPicker,
  kbLoggedActions, kbEditLoggedMenu, kbMultiChoice, kbLearnOffer,
  kbSplitFix, kbSplitFixItems, kbSplitFixCategory, kbSplitSummary, kbSplitResume, kbSplitSame,
} from './_telegram.mjs';
import {
  looksLikeMultiExpense, parseMultiExpense, classifyMulti, distributeGap, MAX_ITEMS,
} from './_multi-expense.mjs';
import { categorizeItem, matchesSplitVendor } from './_item-categorizer.mjs';
import { currentMonthName, currentMonthYear, monthYearFromDateStr, localToday, resolveMonth } from './_time.mjs';
import { lookupLearned, learnedExamples, buildMemoryRows, newSplitId } from './_item-memory.mjs';
import { categorizeItemsBatch } from './_item-llm.mjs';
import { buildSplitNote, buildCategoryItems } from './_split-notes.mjs';
import { txNoteKey } from './_transaction-notes.mjs';
import { applyDiscounts } from './_receipt-discounts.mjs';
import { runToolLoop } from './_agent.mjs';
import {
  costcoReceiptFrom, watchLoggedReceipt, watchWholeReceipt, followExpenseEdit, unwatchSplit, followSplitFix, isCostcoAddMode,
  handleCostcoAddReceipt, isCostcoSubcommand, isCostcoList, handleCostcoCommand, handleCostcoCallback,
} from './_costco-bot.mjs';
import { isCostcoPurchase } from './_costco.mjs';
import { AMOUNT_PENDING_PREFIX, parseReplyAmount, listAmountPending, completeAmountPending, decideParkedCategory } from './_amount-pending.mjs';
import { isStoreMissing } from './_store-name.mjs';
import { countWaiting, listWaiting } from './_parked.mjs';
import { tgCategoryPrompt } from './_wallet-messages.mjs';

const DAILY_LIMIT    = 50;
const UNDO_WINDOW_MS = 10 * 60 * 1000;
// A split left untouched this long stops answering a typed YES, so a half-finished
// receipt can't wedge the bot. It is still held, and the daily reminder brings it back.
const SPLIT_TTL_MS   = 60 * 60 * 1000;

/** Staged post-write enrichment for a typed add (see addExpenseFromText). */
const ENRICH_KEY = (userId) => `enrich:${userId}`;
const DASHBOARD_URL  = process.env.SITE_URL || 'https://fundient-dashboard.web.app';

/* ── Card resolution (server-side mirror of src/smartRules + resolveCardName) ──
   resolveCardName now lives in _card-resolver.mjs so wallet-webhook.mjs can
   share it without importing this module. */

function applyCardRules(vendor, category, rules = []) {
  if (!vendor || !rules.length) return '';
  const v = vendor.toLowerCase().trim();
  const matches = rules.filter(rule => {
    if (!rule.vendorPattern?.trim()) return false;
    if (!v.includes(rule.vendorPattern.toLowerCase().trim())) return false;
    if (rule.category && rule.category !== category) return false;
    return true;
  });
  if (!matches.length) return '';
  matches.sort((a, b) => {
    const aSpec = a.category ? 1 : 0, bSpec = b.category ? 1 : 0;
    if (bSpec !== aSpec) return bSpec - aSpec;
    return b.vendorPattern.length - a.vendorPattern.length;
  });
  return matches[0].card || '';
}

/** Vision card → fuzzy match → card rules → '' */
function resolveCard(visionCard, vendor, category, settings = {}) {
  return resolveCardName(visionCard, settings.cards || [])
    || applyCardRules(vendor, category, settings.cardRules || [])
    || '';
}

const sheetUrl = (sheetId) => sheetId ? `https://docs.google.com/spreadsheets/d/${sheetId}` : DASHBOARD_URL;

/* ── Rate limiting ── */

async function getRateCount(store, userId) {
  const key = `rate:${userId}:${localToday()}`;
  try {
    const val = await store.get(key, { type: 'json' });
    return val?.count || 0;
  } catch { return 0; }
}

/* ── One tap, one save ── */

// Longer than the webhook's 120 s timeout, so a claim is only taken over once its run is dead.
const TAP_CLAIM_MS = 150 * 1000;

/**
 * Run `fn` unless the same action is already running: two quick taps must not
 * save twice. `fn` must read its record again, since an earlier tap may have
 * finished with it.
 */
async function once(ctx, key, fn) {
  const claimKey = `tap:${key.replaceAll('/', '_')}`;
  let claim;
  try {
    claim = await ctx.store.claimWindow(claimKey, { windowMs: TAP_CLAIM_MS, takeoverMs: TAP_CLAIM_MS });
  } catch (e) {
    console.warn('bot-core: tap claim unavailable', e?.message);
    claim = { claimed: true, token: null };
  }
  if (!claim.claimed) return ctx.send('Already working on that one.');
  try {
    return await fn();
  } finally {
    if (claim.token) await ctx.store.releaseClaim(claimKey, claim.token).catch(() => {});
  }
}

/**
 * The uuid a waiting charge will be saved under, fixed before the first attempt:
 * appendExpense skips one already in the sheet, so a retry can't double it.
 */
async function reserveUuid(store, key, blob, amount) {
  if (!blob.uuid) {
    blob.uuid = generateUUID(amount);
    await store.setJSON(key, blob);
  }
  return blob.uuid;
}

/* ── Which prompt is on screen ──
   A typed YES or edit means the prompt shown last. Buttons carry their own id. */

const SHOWN_KEY = (userId) => `shown:${userId}`;
const setShown = (store, userId, kind, id = null) => store.setJSON(SHOWN_KEY(userId), { kind, id }).catch(() => {});
const getShown = (store, userId) => store.get(SHOWN_KEY(userId), { type: 'json' }).catch(() => null);

/** Batch items share an id up to their `_000` suffix. */
const batchOf = (idOrKey) => String(idOrKey).replace(/_\d{3}$/, '');

/**
 * The pending receipt a typed reply is about: the one shown last, else the
 * newest. `shown` is false when the user can't be assumed to have seen it.
 */
async function currentConfirm(store, userId) {
  const last = await getShown(store, userId);
  if (last?.kind === 'confirm') {
    const key = `confirm:${userId}:${last.id}`;
    const pending = await store.get(key, { type: 'json' });
    if (pending) return { key, pending, shown: true };
  }
  const { blobs } = await store.list({ prefix: `confirm:${userId}:` });
  const all = (await Promise.all((blobs || []).map(async ({ key }) => ({ key, pending: await store.get(key, { type: 'json' }) }))))
    .filter(c => c.pending);
  if (!all.length) return null;
  const newest = all.reduce((a, b) => (String(b.pending.receivedAt || '') > String(a.pending.receivedAt || '') ? b : a));
  // The first item left of a batch. store.list order isn't guaranteed; ids are zero-padded.
  const [first] = all.filter(c => batchOf(c.key) === batchOf(newest.key)).sort((a, b) => a.key.localeCompare(b.key));
  return { ...first, shown: !last && all.every(c => batchOf(c.key) === batchOf(first.key)) };
}

/* ── Batch queue ───────────────────────────────────────────────────────────────
   A multi-transaction screenshot queues one `confirm:` blob per item. Both YES
   and SKIP consume the current item and move to the next, so the advance lives
   here rather than being written twice — two copies would drift, and the caller
   only differs in the line it prefixes.

   `batch_skipped:` counts drops so the closing message can report what actually
   happened. Without it the queue can only report batchTotal, which would claim
   "All 5 logged" after one was skipped. */

const batchSkipKey = (userId) => `batch_skipped:${userId}`;

/**
 * Right keyboard for whichever kind of pending receipt this is. A batch item has
 * to keep offering SKIP — after an edit or a category pick the prompt is redrawn,
 * and falling back to the single-receipt keyboard would strand the user with only
 * YES and a CANCEL that no longer means what it used to.
 */
const kbForPending = (pending) => (pending?.batchTotal ? kbBatchReceipt(pending.id) : kbConfirmReceipt(pending.id));

async function bumpBatchSkipped(store, userId) {
  let count = 0;
  try { count = (await store.get(batchSkipKey(userId), { type: 'json' }))?.count || 0; }
  catch { /* first skip of the batch */ }
  await store.setJSON(batchSkipKey(userId), { count: count + 1 });
  return count + 1;
}

/**
 * Consume the current batch item and prompt for the next, or close out the batch.
 * `prefixLine` describes what just happened to the item being left behind.
 */
async function advanceBatch(ctx, pending, prefixLine) {
  const { store, userId } = ctx;
  const { blobs: remaining } = await store.list({ prefix: `confirm:${userId}:${batchOf(pending.id)}_` });

  if (remaining?.length > 0) {
    // store.list ordering isn't guaranteed, and item ids are zero-padded on
    // purpose — sort so "next" is the same item every caller would pick.
    const nextKey = remaining.sort((a, b) => a.key.localeCompare(b.key))[0].key;
    const next    = await store.get(nextKey, { type: 'json' });
    if (next) {
      await setShown(store, userId, 'confirm', next.id);
      const lead = `${prefixLine}\n\n`;
      if (next.extraction?.is_transfer) {
        return ctx.send(lead + buildTransferPrompt(next.extraction, next.conversionInfo));
      }
      return ctx.send(
        lead + buildConfirmPrompt(next.extraction, next.conversionInfo, { index: next.batchIndex, total: next.batchTotal }),
        kbBatchReceipt(next.id)
      );
    }
  }

  // Queue drained — report what actually happened rather than assuming all were
  // logged, since any number of them may have been skipped.
  const total = pending.batchTotal;
  let skipped = 0;
  try { skipped = (await store.get(batchSkipKey(userId), { type: 'json' }))?.count || 0; }
  catch { /* none skipped */ }
  await store.delete(batchSkipKey(userId)).catch(() => {});

  const logged = Math.max(total - skipped, 0);
  return ctx.send(skipped > 0
    ? `${prefixLine}\n\n✅ ${logged} logged, ⏭ ${skipped} skipped of ${total}.`
    : `${prefixLine}\n\n✅ All ${total} transactions logged!`);
}

/**
 * Drop just the current batch item and move on.
 *
 * Returns TRUE when it handled a batch item, false when there is no batch in
 * progress — so callers can fall through to whatever SKIP/CANCEL means in their
 * own flow. A single pending receipt (no batchTotal) is deliberately left alone:
 * cancelling one of one is the wholesale path, not this one.
 *
 * It used to return `advanceBatch(...)`, i.e. `ctx.send(...)`, which resolves to
 * UNDEFINED in production — so `if (skipped) return skipped` never fired and a
 * CANCEL on a batch skipped one item and then fell through to the branch that
 * wipes the whole queue: exactly the bug this function exists to prevent. It
 * looked fine under test only because the mock ctx.send returned a truthy value.
 */
async function skipCurrentBatchItem(ctx, id = null) {
  const { store, userId } = ctx;

  const byId = id && `confirm:${userId}:${id}`;
  const current = byId
    ? { key: byId, pending: await store.get(byId, { type: 'json' }) }
    : await currentConfirm(store, userId);
  const { key, pending } = current || {};
  if (!pending?.batchTotal) return false;   // not a batch — leave it to the caller

  await store.delete(key);
  await bumpBatchSkipped(store, userId);

  const e      = pending.extraction || {};
  const vendor = e.store_name || 'that charge';
  const amount = e.total_amount != null ? ` $${e.total_amount}` : '';
  console.log(`bot-core: batch item ${pending.id} skipped by ${userId}`);

  await advanceBatch(ctx, pending,
    `⏭ ${pending.batchIndex}/${pending.batchTotal} skipped: ${vendor}${amount}`);
  return true;
}

/* ── Cancelling ── */

const CANCEL_ALL_TTL_MS = 10 * 60 * 1000;
const CANCEL_ALL_LINES  = 15;

const stillWaiting = (n) => (n
  ? `\n\n${n} charge${n === 1 ? ' is' : 's are'} still waiting. Tap "Don't log this" under one to drop it, or send CANCEL ALL to drop ${n === 1 ? 'it' : 'them all'}.`
  : '');

/** Abandon whatever the user is in the middle of. Returns whether there was anything. */
async function clearInProgress(ctx, { onlyShown = false } = {}) {
  const { store, userId } = ctx;
  let cancelledAny = false;
  for (const key of [
    `salary_pending:${userId}`, `budget_pending:${userId}`,
    `new_month_wizard:${userId}`, `delete_pending:${userId}`,
    `awaiting_edit:${userId}`, `awaiting_attach:${userId}`,
    `awaiting_add:${userId}`, `awaiting_costco:${userId}`,
    `awaiting_store:${userId}`, MULTI_KEY(userId),
  ]) {
    try {
      const val = await store.get(key, { type: 'json' });
      if (val) { await store.delete(key); cancelledAny = true; }
    } catch { /* no pending */ }
  }
  // CANCEL drops the receipt or split on screen, not others still waiting for an answer.
  const split = await getActiveSplit(store, userId);
  const last = onlyShown ? await getShown(store, userId) : null;
  const shownReceipt = last?.kind === 'confirm' && await store.get(`confirm:${userId}:${last.id}`, { type: 'json' });
  const shownSplit = last?.kind === 'split' && split;
  if (shownReceipt) {
    await store.delete(`confirm:${userId}:${last.id}`);
    cancelledAny = true;
  } else if (!shownSplit) for (const prefix of [`confirm:${userId}:`, `transfer_pending:${userId}:`]) {
    const { blobs } = await store.list({ prefix });
    for (const b of (blobs || [])) {
      await store.delete(b.key);
      cancelledAny = true;
    }
  }
  // Only the split in progress. One left unfinished earlier is a waiting charge.
  if (split && !shownReceipt) {
    // Stopping the split doesn't cancel the wallet charge behind it: that goes
    // back to waiting for a receipt, SKIP or "Don't log this".
    const { charge, logged } = split.state;
    if (charge && !Object.keys(logged || {}).length) await store.setJSON(`split_pending:${userId}:${charge.id}`, charge);
    await store.delete(split.key);
    cancelledAny = true;
  }
  // Bookkeeping, not a pending action — cleared silently so an abandoned
  // batch's counter can't turn "Nothing to cancel" into "Cancelled."
  await store.delete(batchSkipKey(userId)).catch(() => {});
  console.log(`bot-core: cancel by ${userId} (cleaned ${cancelledAny ? 'pending' : 'nothing'})`);
  return cancelledAny;
}

/** CANCEL ALL: abandon a batch outright, else list the waiting charges and ask. */
async function handleCancelAll(ctx) {
  const { store, userId } = ctx;
  const first = (await currentConfirm(store, userId))?.pending;
  const waiting = await listWaiting(store, userId);

  if (first?.batchTotal || !waiting.length) {
    const cancelled = await clearInProgress(ctx);
    return ctx.send((cancelled ? 'Cancelled.' : 'Nothing to cancel.') + stillWaiting(waiting.length));
  }

  // Remember exactly what was listed, so a charge that arrives before the tap is kept.
  const id = crypto.randomUUID().slice(0, 8);
  await store.setJSON(`cancel_all:${userId}:${id}`, {
    keys: waiting.map(w => w.key),
    expires: new Date(Date.now() + CANCEL_ALL_TTL_MS).toISOString(),
  });
  const n = waiting.length;
  const lines = waiting.slice(0, CANCEL_ALL_LINES).map(({ blob }) =>
    `• ${blob.vendor} · ${blob.amount ? `$${Number(blob.amount).toFixed(2)}` : 'no amount yet'}${blob.txDate ? ` · ${blob.txDate}` : ''}`);
  if (n > CANCEL_ALL_LINES) lines.push(`…and ${n - CANCEL_ALL_LINES} more`);
  return ctx.send(
    `🗑 Cancel ${n === 1 ? 'this charge' : `all ${n} charges`}? None will be logged.\n${lines.join('\n')}\n\nAnything you're in the middle of is cancelled too.`,
    [[
      { text: n === 1 ? '🗑 Cancel it' : `🗑 Cancel all ${n}`, callback_data: `CANCELALL:${id}` },
      { text: '↩️ Keep', callback_data: 'CANCELALL:keep' },
    ]],
  );
}

async function handleCancelAllAnswer(ctx, id) {
  const { store, userId } = ctx;
  if (id === 'keep') return ctx.send('OK, nothing was cancelled.');
  const key = `cancel_all:${userId}:${id}`;
  const state = await store.get(key, { type: 'json' }).catch(() => null);
  await store.delete(key).catch(() => {});
  if (!state || new Date(state.expires) <= new Date()) {
    return ctx.send('That request has expired. Send CANCEL ALL to start again.');
  }
  let dropped = 0;
  for (const k of state.keys) {
    if (!await store.get(k, { type: 'json' })) continue; // logged or dropped since
    await store.delete(k);
    dropped += 1;
  }
  await clearInProgress(ctx);
  return ctx.send(`Cancelled ${dropped} charge${dropped === 1 ? '' : 's'}. Nothing was logged.`);
}

/** "Don't log this" under one waiting charge. */
async function dropWaiting(ctx, key) {
  const { store } = ctx;
  const blob = await store.get(key, { type: 'json' }).catch(() => null);
  if (!blob) return ctx.send('That charge is no longer waiting.');
  await store.delete(key);
  return ctx.send(`OK, ${blob.vendor} · $${Number(blob.amount ?? blob.totalAmount).toFixed(2)} won't be logged.`);
}

/* ── Typing the store name of a charge whose notification had none ── */

const STORE_ASK_TTL_MS = 10 * 60 * 1000;

async function handleStoreAsk(ctx, id) {
  const { store, userId } = ctx;
  const blob = await store.get(`category_pending:${userId}:${id}`, { type: 'json' }).catch(() => null);
  if (!blob) return ctx.send('That charge is no longer waiting.');
  await store.setJSON(`awaiting_store:${userId}`, { id, expires: new Date(Date.now() + STORE_ASK_TTL_MS).toISOString() });
  return ctx.send(`Which store was the $${Number(blob.amount).toFixed(2)} charge on ${blob.txDate}? Send its name, or CANCEL.`);
}

/** Take `text` as the store name if one was asked for. Returns whether it was used. */
async function answerStoreName(ctx, text, normalized) {
  const { store, userId } = ctx;
  const askKey = `awaiting_store:${userId}`;
  const ask = await store.get(askKey, { type: 'json' }).catch(() => null);
  if (!ask) return false;
  // A button tap or a bare amount answers something else.
  if (['YES', 'SKIP', 'UNDO', 'CONFIRM DELETE'].includes(normalized) || parseReplyAmount(text) != null) return false;
  await store.delete(askKey);
  if (new Date(ask.expires) <= new Date()) return false;

  const key = `category_pending:${userId}:${ask.id}`;
  const blob = await store.get(key, { type: 'json' }).catch(() => null);
  const vendor = text.replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!blob || !vendor) {
    await ctx.send('That charge is no longer waiting.');
    return true;
  }
  const named = { ...blob, vendor };
  const { decision, categories } = await decideParkedCategory(named, blob.amount);
  await store.setJSON(key, { ...named, suggested: decision.category });
  await ctx.send(
    tgCategoryPrompt({ vendor, amount: blob.amount, card: blob.paymentMethod, monthName: blob.monthName, suggested: decision.category }),
    kbCategoryConfirm(ask.id, categories, decision.category, { waiting: await countWaiting(store, userId) }),
  );
  return true;
}

/**
 * The logged expense a waiting charge would repeat, or null. A charge with no
 * store name matches on amount and date alone. Fails open: a sheet that can't
 * be read must not stop the charge being logged.
 */
async function findAlreadyLogged(pending) {
  try {
    const sheetId = pending.sheetId || await getCurrentMonthSheetId(pending.monthName);
    const rows = await getRecentExpenses(sheetId, 100);
    const anyStore = isStoreMissing(pending);
    return (rows || []).find(e => isSameTransaction(
      { vendor: anyStore ? pending.vendor : e.vendor, amount: e.amount, date: e.txDate || e.timestamp },
      { vendor: pending.vendor, amount: pending.amount, date: pending.txDate },
    )) || null;
  } catch (e) {
    console.warn('bot-core: duplicate check failed (non-fatal)', e?.message);
    return null;
  }
}

/** Is the new-month wizard or a DELETE in progress? Both ask for a bare number. */
async function awaitingTypedNumber(store, userId) {
  const states = await Promise.all([`new_month_wizard:${userId}`, `delete_pending:${userId}`]
    .map(key => store.get(key, { type: 'json' }).catch(() => null)));
  return states.some(state => state && new Date(state.expires) > new Date());
}

/** YES / CANCEL / SKIP under one particular receipt. */
async function handleReceiptButton(ctx, action, id) {
  const { store, userId } = ctx;
  const key = `confirm:${userId}:${id}`;
  if (action === 'YES') return await once(ctx, key, () => logReceipt(ctx, key));
  if (action === 'SKIP') {
    return await once(ctx, key, async () => {
      if (!await skipCurrentBatchItem(ctx, id)) return ctx.send(RECEIPT_GONE);
    });
  }
  return await once(ctx, key, async () => {
    if (!await store.get(key, { type: 'json' })) return ctx.send(RECEIPT_GONE);
    await store.delete(key);
    return ctx.send(`Cancelled.${stillWaiting(await countWaiting(store, userId))}`);
  });
}

const RECEIPT_GONE = 'That one was already logged or cancelled.';

/* ══════════════════════════════════════════════════════════════════════════════
   PUBLIC: handleTextReply
   ══════════════════════════════════════════════════════════════════════════════ */

export async function handleTextReply(ctx, text) {
  const { store, userId } = ctx;

  // ── Buttons under a waiting wallet charge ──
  // Any other button means the user moved on from "what store was it?".
  if (text.startsWith('CATSTORE:')) return await handleStoreAsk(ctx, text.slice('CATSTORE:'.length));
  if (/^[A-Za-z]+:\S/.test(text)) await store.delete(`awaiting_store:${userId}`).catch(() => {});
  if (text.startsWith('CATDUP:')) return await handleCategoryPick(ctx, text);
  if (text.startsWith('CATSKIP:')) return await dropWaiting(ctx, `category_pending:${userId}:${text.slice('CATSKIP:'.length)}`);
  if (text.startsWith('SPLITSKIP:')) return await dropWaiting(ctx, `split_pending:${userId}:${text.slice('SPLITSKIP:'.length)}`);
  if (text.startsWith('SPLITDROP:')) return await dropWaiting(ctx, `split_confirm:${userId}:${text.slice('SPLITDROP:'.length)}`);
  const splitButton = /^SPLIT(GO|YES|SAME|SEP):(.+)$/.exec(text);
  if (splitButton) return await handleSplitButton(ctx, splitButton[1], splitButton[2]);
  const receiptButton = /^(YES|CANCEL|SKIP):([\w-]+)$/.exec(text);
  if (receiptButton) return await handleReceiptButton(ctx, receiptButton[1], receiptButton[2]);
  if (text.startsWith('CANCELALL:')) return await handleCancelAllAnswer(ctx, text.slice('CANCELALL:'.length));
  if (text === 'SPLITFIXDONE') return ctx.send('👍 Done.');

  // ── R10: inline-keyboard edit callbacks (callback_data arrives here as text) ──
  if (text.startsWith('edit:')) {
    return await handleEditCallback(ctx, text.slice('edit:'.length));
  }

  // ── Multi-expense discrepancy callbacks ──
  if (text.startsWith('mx:')) {
    return await handleMultiCallback(ctx, text.slice('mx:'.length));
  }

  // ── "Always file this vendor here?" ──
  if (text.startsWith('lrn:')) {
    return await handleLearnCallback(ctx, text.slice('lrn:'.length));
  }

  // ── Costco price-drop buttons ──
  if (text.startsWith('cpa:')) {
    return await handleCostcoCallback(ctx, text.slice('cpa:'.length));
  }

  // ── COSTCO ADD, FIX, … ──
  // Ahead of the pending questions below, so "COSTCO ADD" can't be taken as the
  // answer to "where?" and leave the next photo to be logged as an expense.
  if (isCostcoSubcommand(text)) {
    return await handleCostcoCommand(ctx, text);
  }

  const normalized = text.trim().toUpperCase();

  // ── R10: capturing a typed value for a button-driven field edit ──
  // CANCEL ALL is excluded alongside CANCEL — both are control words, and
  // swallowing either as a field value would leave the edit state stuck.
  if (normalized !== 'CANCEL' && normalized !== 'CANCEL ALL') {
    if (await answerStoreName(ctx, text, normalized)) return;

    const awaitingEdit = await store.get(`awaiting_edit:${userId}`, { type: 'json' }).catch(() => null);
    if (awaitingEdit) {
      return await applyAwaitingEdit(ctx, text, awaitingEdit);
    }

    // ── Answering a multi-expense question ──
    const multiState = await store.get(MULTI_KEY(userId), { type: 'json' }).catch(() => null);
    if (multiState?.awaiting) {
      if (new Date(multiState.expires) > new Date()) {
        if (await resumeMultiAnswer(ctx, text, multiState)) return;
      } else {
        await store.delete(MULTI_KEY(userId)).catch(() => {});
      }
    }

    // ── Answering "how much?" / "where?" for an add that was one field short ──
    const awaitingAdd = await store.get(`awaiting_add:${userId}`, { type: 'json' }).catch(() => null);
    if (awaitingAdd) {
      if (new Date(awaitingAdd.expires) > new Date()) {
        return await resumePendingAdd(ctx, text, awaitingAdd);
      }
      await store.delete(`awaiting_add:${userId}`).catch(() => {});
    }

    // ── Answering "what was the final amount?" for a $0 wallet hold ──
    // Only a bare amount counts, and only while a hold is waiting, so normal
    // messages with a number in them still reach the parsers below.
    const holdAmount = parseReplyAmount(text);
    if (holdAmount != null && !await awaitingTypedNumber(store, userId)) {
      const holds = await listAmountPending(store, userId).catch(() => []);
      if (holds.length) return await handleAmountReply(ctx, holds, holdAmount);
    }
  }

  // Any other text message clears an awaiting ATTACH state
  await store.delete(`awaiting_attach:${userId}`).catch(() => {});

  // ── CANCEL ──
  // A bare CANCEL on a queued batch item used to delete every remaining
  // `confirm:` blob, so cancelling one transaction of five threw away the other
  // four. On a batch it now means "skip this one"; wiping the queue has to be
  // asked for by name.
  if (normalized === 'CANCEL') {
    const onSplit = (await getShown(store, userId))?.kind === 'split' && await getActiveSplit(store, userId);
    if (!onSplit && await skipCurrentBatchItem(ctx)) return;
  }

  // Neither one drops a waiting wallet charge by itself: those are in no sheet,
  // so CANCEL leaves them alone and CANCEL ALL lists them and asks first.
  if (normalized === 'CANCEL') {
    const cancelled = await clearInProgress(ctx, { onlyShown: true });
    return ctx.send((cancelled ? 'Cancelled.' : 'Nothing to cancel.') + stillWaiting(await countWaiting(store, userId)));
  }
  if (normalized === 'CANCEL ALL') {
    return await handleCancelAll(ctx);
  }

  // ── Error code lookup ──
  // Placed before the query/agent router so a bare code is answered from the
  // catalogue instead of being sent to an LLM that would guess at it. Codes
  // are distinctive enough (DOMAIN-NNN) to detect anywhere in a message, so
  // pasting one straight from the app — or asking "what does SHT-009 mean" —
  // both work without a command to remember.
  const codeLookup = findErrorCodeInText(text);
  if (codeLookup) {
    return ctx.send(explainErrorCode(codeLookup));
  }

  // ── SPLITCAT callback (user picked a category for one split line item) ──
  if (text.startsWith('SPLITCAT:')) {
    return await handleSplitCategoryPick(ctx, text);
  }

  // ── SPLITFIX* callbacks (post-log item-level correction of a split) ──
  if (text.startsWith('SPLITFIXITEM:')) {
    return await handleSplitFixItem(ctx, text);
  }
  if (text.startsWith('SPLITFIXCAT:')) {
    return await once(ctx, `edit:${userId}`, () => handleSplitFixCategory(ctx, text));
  }
  if (text.startsWith('SPLITFIX:')) {
    return await handleSplitFixStart(ctx, text);
  }

  // ── CATFIX callback (user picked a category for an unconfident wallet charge) ──
  if (text.startsWith('CATFIX:')) {
    return await handleCategoryPick(ctx, text);
  }

  // ── AMTSKIP callback ("Don't log this" under a $0-hold amount prompt) ──
  if (text.startsWith('AMTSKIP:')) {
    const key = `${AMOUNT_PENDING_PREFIX}${userId}:${text.slice('AMTSKIP:'.length)}`;
    const blob = await store.get(key, { type: 'json' }).catch(() => null);
    if (!blob) return ctx.send('That charge is no longer waiting.');
    await store.delete(key);
    return ctx.send(`OK — ${blob.vendor} won't be logged.`);
  }

  // ── DUPLOG callback ("Log it anyway" on a wallet charge the duplicate guard skipped) ──
  if (text.startsWith('DUPLOG:')) {
    return await handleDuplicateLog(ctx, text);
  }

  // ── AUDITFIX callback (user accepted a weekly-audit recategorization) ──
  if (text.startsWith('AUDITFIX:')) {
    return await once(ctx, text, () => handleAuditFix(ctx, text));
  }

  // ── COSTCO on its own: what's being watched ──
  if (isCostcoList(text)) {
    return await handleCostcoCommand(ctx, text);
  }

  // ── NEW MONTH wizard / DELETE pending (R5: probe the two independent
  //    state keys in parallel to shave a Firestore round-trip) ──
  const [wizardState, deletePending] = await Promise.all([
    store.get(`new_month_wizard:${userId}`, { type: 'json' }).catch(() => null),
    store.get(`delete_pending:${userId}`, { type: 'json' }).catch(() => null),
  ]);

  if (wizardState) {
    if (new Date(wizardState.expires) > new Date()) {
      const run = () => handleNewMonthWizard(ctx, text, wizardState);
      // YES creates the month or its recurring expenses, so only once at a time.
      return await (normalized === 'YES' ? once(ctx, `new_month_wizard:${userId}`, run) : run());
    }
    await store.delete(`new_month_wizard:${userId}`);
  }

  if (deletePending) {
    if (new Date(deletePending.expires) > new Date()) {
      return await handleDeletePending(ctx, text, deletePending);
    }
    await store.delete(`delete_pending:${userId}`);
  }

  // ── SKIP a wallet-triggered split: log the original charge as one expense ──
  if (normalized === 'SKIP') {
    const { blobs } = await store.list({ prefix: `split_pending:${userId}:` });
    if (blobs && blobs.length > 0) {
      return await once(ctx, blobs[0].key, () => handleSplitSkip(ctx, blobs[0].key));
    }
    // No split awaiting — try the batch queue before falling through.
    if (await skipCurrentBatchItem(ctx)) return;
    // Neither — fall through (SKIP may belong to another flow / be noise)
  }

  // ── YES ──
  if (normalized === 'YES') {
    // Several prompts can be open at once: YES answers the one shown last.
    const [last, active, salaryPending, budgetPending] = await Promise.all([
      getShown(store, userId),
      getActiveSplit(store, userId),
      store.get(`salary_pending:${userId}`, { type: 'json' }).catch(() => null),
      store.get(`budget_pending:${userId}`, { type: 'json' }).catch(() => null),
    ]);
    if (last?.kind === 'confirm') {
      const key = `confirm:${userId}:${last.id}`;
      if (await store.get(key, { type: 'json' })) return await once(ctx, key, () => logReceipt(ctx, key));
    }
    if (active && !(last?.kind === 'settings' && (salaryPending || budgetPending))) {
      return await once(ctx, active.key, () => finalizeSplit(ctx, active.key));
    }

    if (salaryPending) {
      try {
        await writeSalaryAmount(salaryPending.sheetId, salaryPending.amount);
      } catch (e) {
        await reportError('SHT-006', e, { flow: 'salary' });
        await store.delete(`salary_pending:${userId}`);
        return ctx.send('Failed to update salary. Try again or use the dashboard. [SHT-006]');
      }
      await store.delete(`salary_pending:${userId}`);
      console.log(`bot-core: salary updated to ${salaryPending.amount} by ${userId}`);
      return ctx.send(
        `✅ Salary updated to $${salaryPending.amount} for ${salaryPending.monthName} (was $${salaryPending.currentSalary}).`
      );
    }

    if (budgetPending) {
      try {
        await writeBudgetAmount(budgetPending.sheetId, budgetPending.category, budgetPending.amount);
      } catch (e) {
        await reportError('SHT-001', e, { flow: 'budget' });
        await store.delete(`budget_pending:${userId}`);
        return ctx.send('Failed to update budget. Try again or use the dashboard. [SHT-001]');
      }
      await store.delete(`budget_pending:${userId}`);
      console.log(`bot-core: ${budgetPending.category} budget updated to ${budgetPending.amount} by ${userId}`);
      return ctx.send(
        `✅ ${budgetPending.category} budget updated to $${budgetPending.amount} for ${budgetPending.monthName} (was $${budgetPending.currentBudget}).`
      );
    }

    // Fall through to receipt confirmation
    const current = await currentConfirm(store, userId);
    if (current) {
      if (!current.shown) return await renderPendingConfirm(ctx, current.pending, 'This one is still waiting:\n\n');
      return await once(ctx, current.key, () => logReceipt(ctx, current.key));
    }
    const { blobs: transferBlobs } = await store.list({ prefix: `transfer_pending:${userId}:` });
    if (transferBlobs && transferBlobs.length > 0) {
      return ctx.send("Pick a category first (e.g. 'Misc' or 'Investment').");
    }
    // Nothing on screen, but a split left unfinished earlier: pick it up again.
    const [held] = await heldSplits(store, userId);
    if (held) return await askNextSplitItem(ctx, held.key, held.state);
    return ctx.send("No pending action to confirm.");
  }

  // ── UNDO ──
  if (normalized === 'UNDO') {
    const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
    if (!lastlog) {
      return ctx.send("Nothing to undo.");
    }

    const elapsed = Date.now() - new Date(lastlog.loggedAt).getTime();
    if (elapsed > UNDO_WINDOW_MS) {
      return ctx.send("Undo window expired (10 min). Edit the entry in the dashboard instead.");
    }

    // Split entries: delete every per-category row that was logged together.
    if (lastlog.split && Array.isArray(lastlog.entries)) {
      let failed = 0;
      for (const e of lastlog.entries) {
        try {
          await deleteExpenseByUUID({ category: e.category, uuid: e.uuid, sheetId: e.sheetId || lastlog.sheetId });
        } catch (err) {
          failed++;
          await reportError('BOT-002', err, { flow: 'undo-split' });
        }
      }
      await store.delete(`lastlog:${userId}`);
      await unwatchSplit(lastlog.splitId);
      console.log(`bot-core: UNDO split — ${lastlog.vendor} (${lastlog.entries.length} rows, ${failed} failed) by ${userId}`);
      if (failed > 0) {
        return ctx.send(`Removed ${lastlog.entries.length - failed} of ${lastlog.entries.length} split rows. Check the dashboard for the rest.`);
      }
      return ctx.send(`Undone: ${lastlog.vendor} split ($${lastlog.amount} across ${lastlog.entries.length} categories) removed.`);
    }

    try {
      await deleteExpenseByUUID({ category: lastlog.category, uuid: lastlog.uuid, sheetId: lastlog.sheetId });
    } catch (e) {
      await reportError('BOT-002', e, { flow: 'undo' });
      return ctx.send('Could not undo. The entry may have been modified. Check the dashboard. [BOT-002]');
    }

    await store.delete(`lastlog:${userId}`);
    if (isCostcoPurchase(lastlog.vendor)) await unwatchSplit(lastlog.uuid);
    console.log(`bot-core: UNDO — ${lastlog.vendor} $${lastlog.amount} removed by ${userId}`);

    return ctx.send(`Undone: ${lastlog.vendor} $${lastlog.amount} (${lastlog.category}) removed.`);
  }

  // ── ATTACH ──
  if (normalized === 'ATTACH') {
    const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
    if (!lastlog) {
      return ctx.send("No recent entry to attach a receipt to.");
    }
    if (lastlog.driveFileId) {
      return ctx.send("Your last entry already has a receipt attached.");
    }

    await store.setJSON(`awaiting_attach:${userId}`, {
      ...lastlog,
      requestedAt: new Date().toISOString(),
    });

    return ctx.send(
      `Send the receipt photo for:\n${lastlog.vendor} · $${lastlog.amount} (${lastlog.category})`
    );
  }

  // ── SET SALARY ──
  const salaryMatch = text.trim().match(/^set\s+salary\s+\$?([\d,]+(?:\.\d{1,2})?)$/i);
  if (salaryMatch) {
    return await handleSetSalary(ctx, salaryMatch[1]);
  }

  // ── SET BUDGET ──
  const budgetMatch = text.trim().match(/^set\s+budget\s+(.+?)\s+\$?([\d,]+(?:\.\d{1,2})?)$/i);
  if (budgetMatch) {
    return await handleSetBudget(ctx, budgetMatch[1].trim(), budgetMatch[2]);
  }

  // ── ADD CATEGORY ──
  const catMatch = text.trim().match(/^add\s+category\s+(.+?)\s+\$?([\d,]+(?:\.\d{1,2})?)\s*(need|want|saving)?$/i);
  if (catMatch) {
    return await handleAddCategory(ctx, catMatch[1].trim(), catMatch[2], (catMatch[3] || 'want').toLowerCase());
  }

  // ── NEW MONTH ──
  const monthMatch = text.trim().match(/^new\s+month\s+(.+)$/i);
  if (monthMatch) {
    return await handleNewMonth(ctx, monthMatch[1].trim());
  }

  // ── DELETE ──
  const deleteMatch = text.trim().match(/^delete(?:\s+(last|#?\d+))?$/i);
  if (deleteMatch) {
    const arg = deleteMatch[1];
    if (!arg) return await handleDelete(ctx, 'list');
    if (arg.toLowerCase() === 'last') return await handleDelete(ctx, 'last');
    return await handleDelete(ctx, arg.replace('#', ''));
  }

  // ── GUIDE / HELP (R9: broadened phrasings, still deterministic) ──
  if (/^(guide|help|commands?|menu|what can (you|u) do\??|how do (i|you) work\??)$/i.test(text.trim())) {
    return ctx.send(buildGuideMessage());
  }

  // ── Budget query (J1-J4) ──
  if (looksLikeQuery(text)) {
    try {
      const answer = await answerQuery(text);
      return ctx.send(answer);
    } catch (e) {
      await reportError('LLM-002', e, { flow: 'query' });
      return ctx.send("Couldn't answer that query right now. Try '? help' for examples.");
    }
  }

  // ── Category selection (completes a transfer flow) ──
  const matchedCategory = CATEGORIES.find(c => c.toUpperCase() === normalized);
  if (matchedCategory) {
    const { blobs } = await store.list({ prefix: `transfer_pending:${userId}:` });
    if (blobs && blobs.length > 0) {
      const key     = blobs[0].key;
      const pending = await store.get(key, { type: 'json' });
      if (pending) {
        pending.extraction.reward_category = matchedCategory;
        await store.delete(key);
        await store.setJSON(`confirm:${userId}:${pending.id}`, {
          ...pending,
          status: 'awaiting_confirmation',
        });
        await setShown(store, userId, 'confirm', pending.id);
        const e = pending.extraction;
        const lines = [
          `Got it: ${isForeign(e) ? `${e.total_amount} ${e.currency}` : `$${e.total_amount}`} to ${e.store_name || 'Unknown'}`,
          `Category: ${matchedCategory}`,
        ];
        if (pending.conversionInfo) {
          lines.push(`(Converted from ${pending.conversionInfo.originalCurrency} ${pending.conversionInfo.original} · rate ${pending.conversionInfo.rate.toFixed(4)})`);
        }
        lines.push('', 'Reply YES to log, or CANCEL');
        return ctx.send(lines.join('\n'), kbForPending(pending));
      }
    }
  }

  // ── Field edit (typed): "category: X", "amount: X", "store: X", "date: X", "card: X" ──
  const editMatch = text.trim().match(/^(category|amount|store|date|card|booking|tip)\s*:\s*(.+)$/i);
  if (editMatch) {
    const current = await currentConfirm(store, userId);
    if (!current) {
      return ctx.send("No pending receipt to edit. Send a receipt image first.");
    }
    const { key, pending } = current;

    // Shared with the button-driven edit flow (R10).
    const res = await applyExtractionField(pending, editMatch[1].toLowerCase(), editMatch[2].trim());
    if (!res.ok) return ctx.send(res.error);

    await store.setJSON(key, pending);
    await setShown(store, userId, 'confirm', pending.id);
    return ctx.send(buildUpdatedPrompt(pending), kbForPending(pending));
  }

  // ── Several expenses in one message ──
  // Ahead of the single-command path: "walgreens 53 and shell 40" parses as one
  // vendor called "walgreens 53 and shell" otherwise.
  // `ctx.send` resolves to undefined, so its return value can NEVER stand in for
  // "this was handled" — doing that let the message fall through to the SMS
  // extractor after the row had already been written, producing a second,
  // phantom confirmation whose YES would have written the expense twice.
  // These helpers report handling explicitly.
  if (!SMS_MARKER.test(text) && !looksLikeQuery(text) && looksLikeMultiExpense(text, parseExpenseCommand)) {
    if (await startMulti(ctx, text)) return;
  }

  // ── Typed expense command: "Add walgreen $53.11" ──
  // Ahead of both the manual form and the SMS extractor: writes immediately when
  // vendor and amount are both present, asks one question when exactly one is
  // missing, and stands aside (returns null) otherwise.
  if (looksLikeExpenseCommand(text)) {
    if (await handleExpenseCommand(ctx, text)) return;
  }

  // ── Manual entry: "Walmart 45.23 Grocery" ──
  const manualMatch = text.trim().match(/^(.+?)\s+([\d.]+)\s+(\w[\w\s-]*)$/);
  if (manualMatch) {
    const [, vendor, amountStr, category] = manualMatch;
    const amount = parseFloat(amountStr);
    if (isNaN(amount) || amount <= 0) {
      return ctx.send("Invalid amount. Use: StoreName Amount Category (e.g., 'Walmart 45.23 Grocery')");
    }

    const matchedCat = CATEGORIES.find(c => c.toLowerCase() === category.trim().toLowerCase()) || 'Misc';

    // Resolve card from rules (no vision data on manual entries)
    let cardName = '';
    try {
      const settings = await getUserSettings();
      cardName = applyCardRules(vendor.trim(), matchedCat, settings.cardRules || []);
    } catch { /* non-fatal */ }

    // Check for failed pending extraction (preserves image data if available)
    const { blobs } = await store.list({ prefix: 'pending:' });
    const failedBlob = await findFailedPending(store, blobs, userId);

    let pendingData = {};
    if (failedBlob) {
      const pending = await store.get(failedBlob.key, { type: 'json' });
      pendingData = { mediaType: pending.mediaType, base64: pending.base64 };
      await store.delete(failedBlob.key);
    }

    const receiptId = crypto.randomUUID();
    await store.setJSON(`confirm:${userId}:${receiptId}`, {
      id: receiptId,
      phone: userId,
      ...pendingData,
      extraction: {
        store_name: vendor.trim(),
        purchase_date: todayISO(),
        total_amount: amount,
        tax_amount: null,
        currency: 'USD',
        items: [],
        reward_category: matchedCat,
        payment_method: cardName,
      },
      ...currentMonthYear(),
      receivedAt: new Date().toISOString(),
      status: 'awaiting_confirmation',
    });
    await setShown(store, userId, 'confirm', receiptId);

    const lines = [`Got it:`, `Store: ${vendor.trim()}`, `Category: ${matchedCat}`, `Total: $${amount}`];
    if (cardName) lines.push(`Card: ${cardName}`);
    lines.push('', 'Reply YES to log, or CANCEL');
    return ctx.send(lines.join('\n'), kbConfirmReceipt(receiptId));
  }

  // ── Transaction text parsing (bank SMS / payment notification) ──
  if (looksLikeTransactionText(text)) {
    const result = await extractTransactionText(text);
    if (result.ok && result.data?.total_amount != null && result.data.total_amount > 0) {
      const data = result.data;
      const conversionInfo = await maybeConvertCurrency(data);
      const now = new Date();
      const { month: month, year: year } = resolveMonth(data.purchase_date);
      const receiptId = crypto.randomUUID();

      if (data.is_transfer) {
        await setShown(store, userId, 'transfer', receiptId);
        await store.setJSON(`transfer_pending:${userId}:${receiptId}`, {
          id: receiptId,
          phone: userId,
          extraction: data,
          conversionInfo,
          year,
          month,
          receivedAt: now.toISOString(),
        });
        return ctx.send(buildTransferPrompt(data, conversionInfo));
      }

      // Resolve card: Vision-less, so rules only (plus any card the parser surfaced)
      try {
        const settings = await getUserSettings();
        data.payment_method = resolveCard(data.payment_method, data.store_name, data.reward_category, settings);
      } catch { /* non-fatal */ }

      await store.setJSON(`confirm:${userId}:${receiptId}`, {
        id: receiptId,
        phone: userId,
        extraction: data,
        conversionInfo,
        year,
        month,
        receivedAt: now.toISOString(),
        status: 'awaiting_confirmation',
      });
      await setShown(store, userId, 'confirm', receiptId);
      return ctx.send(buildConfirmPrompt(data, conversionInfo), kbConfirmReceipt(receiptId));
    }
    // Fall through to help if extraction didn't yield useful data
  }

  // ── R9: greetings / thanks — canned reply, zero AI ──
  if (looksLikeGreeting(text)) {
    return ctx.send(greetingReply());
  }

  // ── R8: conversational agent fallback ──
  // Everything deterministic has been tried above; only genuinely freeform text
  // reaches the agent. If the agent is unavailable or declines, fall back to the
  // canned help so the bot never hard-depends on AI (R9).
  if (text.trim().length > 0) {
    try {
      if (await runBotAgent(ctx, text)) return;
    } catch (e) {
      console.warn('bot-core: agent fallback failed', e.message);
      await reportError('LLM-002', e, { flow: 'agent' });
      return ctx.send(
        "The AI assistant isn't available right now, so I can't handle free-form messages. Structured commands still work.\n\n" +
        'Send a receipt photo, bank screenshot, or paste a transaction SMS.\nManual: "Walmart 45.23 Grocery"\n\nType GUIDE for full command list.'
      );
    }
    return ctx.send(
      'Send a receipt photo, bank screenshot, or paste a transaction SMS.\nManual: "Walmart 45.23 Grocery"\n\nType GUIDE for full command list.'
    );
  }

  // Empty text — no response
}

/** Save one confirmed receipt. Call it through once(). */
async function logReceipt(ctx, key) {
  const { store, userId } = ctx;
  const pending = await store.get(key, { type: 'json' });
  if (!pending) return ctx.send(RECEIPT_GONE);

  if (isForeign(pending.extraction)) return await retryConversion(ctx, key, pending);

  const { extraction, driveFileId, year, month } = pending;

  // Transfer item stored in the batch confirm queue — re-route to transfer flow.
  if (extraction.is_transfer && pending.batchTotal) {
    await store.delete(key);
    await setShown(store, userId, 'transfer', pending.id);
    await store.setJSON(`transfer_pending:${userId}:${pending.id}`, {
      ...pending,
      status: undefined,
      batchIndex: undefined,
      batchTotal: undefined,
    });
    return ctx.send(buildTransferPrompt(extraction, pending.conversionInfo));
  }

  const category      = extraction.reward_category || 'Misc';
  const vendor        = extraction.store_name || 'Unknown';
  const amount        = extraction.total_amount;
  const txDate        = extraction.purchase_date;
  const paymentMethod = extraction.payment_method || '';
  const bookingMethod = extraction.booking_method || '';
  const monthName     = `${month} ${year}`;

  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch (e) {
    await reportError('SHT-002', e, { flow: 'receipt-confirm' });
    return ctx.send(`Could not find sheet for ${monthName}. Please log this receipt via the dashboard. [SHT-002]`);
  }

  let result;
  try {
    const uuid = await reserveUuid(store, key, pending, amount);
    result = await appendExpense({ category, vendor, amount, txDate, sheetId, monthName, paymentMethod, channel: ctx.channel, bookingMethod, uuid });
  } catch (e) {
    await reportError('SHT-009', e, { flow: 'receipt-confirm' });
    return ctx.send('Failed to log receipt to spreadsheet. Please try via the dashboard. [SHT-009]');
  }

  if (driveFileId) {
    try {
      const { folderId } = await buildFolderPath(year, month, category);
      await moveFile(driveFileId, folderId);
    } catch (e) {
      console.warn('bot-core: Drive move failed (non-fatal)', e.message);
    }
  }

  await store.setJSON(`lastlog:${userId}`, {
    uuid: result.uuid, category, vendor, amount, txDate, paymentMethod, bookingMethod,
    sheetId, monthName, year, month,
    driveFileId: driveFileId || null,
    driveShareLink: pending.driveShareLink || null,
    loggedAt: new Date().toISOString(),
  });

  await store.delete(key);
  console.log(`bot-core: receipt ${pending.id} confirmed — ${vendor} $${amount} → ${category}`);
  // Last, once a second YES has nothing left to log.
  const watchLine = await watchWholeReceipt(ctx, { data: extraction, driveFileId, category, uuid: result.uuid, sheetId });

  // Batch: if more transactions are queued, show the next one instead of the full summary.
  if (pending.batchTotal) {
    return await advanceBatch(ctx, pending,
      `✅ ${pending.batchIndex}/${pending.batchTotal} logged: ${vendor} $${amount} → ${category}${watchLine ? `\n${watchLine}` : ''}`);
  }

  const hints = ['UNDO to reverse'];
  if (!driveFileId) hints.push('ATTACH to add receipt photo');

  let _rateSettings = {};
  try { _rateSettings = await getUserSettings(); } catch { /* use defaults */ }
  const rewardsLine = paymentMethod ? buildRewardsLine(paymentMethod, category, amount, vendor, getEffectiveRates(_rateSettings)) : '';

  // The confirm handler is shared with the receipt-photo flow, so a typed
  // "add walgreens 1.11" was being confirmed with "Receipt logged!" when no
  // receipt existed. ATTACH stays offered either way — a photo can still be
  // added to a typed expense afterwards.
  const summary = [
    pending.source === 'text' ? 'Logged!' : 'Receipt logged!',
    '',
    `Store/Vendor: ${vendor}`,
    `Date: ${txDate || 'Today'}`,
    `Category: ${category}`,
    `Total: $${amount}${extraction.tip ? ` (incl. $${extraction.tip.toFixed(2)} tip)` : ''}`,
    ...(paymentMethod ? [`Card: ${paymentMethod}`] : []),
    ...(rewardsLine ? [rewardsLine] : []),
    ...(pending.conversionInfo ? [`(Converted from ${pending.conversionInfo.originalCurrency} ${pending.conversionInfo.original} · rate ${pending.conversionInfo.rate.toFixed(4)})`] : []),
    ...(pending.driveShareLink ? [`View Receipt: ${pending.driveShareLink}`] : []),
    `View Sheet: ${sheetUrl(sheetId)}`,
    ...(watchLine ? ['', watchLine] : []),
    '',
    hints.join(' · '),
  ].join('\n');

  // R10: expose Edit / Undo as buttons alongside the text hints.
  return ctx.send(summary, kbLoggedActions());
}

/* ══════════════════════════════════════════════════════════════════════════════
   PUBLIC: handleMediaMessage  (receipt extraction + confirmation flow)
   ══════════════════════════════════════════════════════════════════════════════ */

export async function handleMediaMessage(ctx, base64, mediaType) {
  const { store, userId } = ctx;

  // R4: single atomic check-and-increment (replaces the old read → read →
  // read+write sequence and its race).
  const rateKey = `rate:${userId}:${localToday()}`;
  const rate = await store.incrementIfBelow(rateKey, DAILY_LIMIT);
  if (!rate.allowed) {
    return ctx.send("You've reached 50 receipts today. Try again tomorrow. [BOT-006]");
  }

  // COSTCO ADD: this photo is for price checks only and must never be logged.
  // Decided before the slow extraction, so the mode can't lapse in between.
  let costcoAddMode;
  try {
    costcoAddMode = await isCostcoAddMode(ctx);
  } catch (e) {
    await reportError('BOT-001', e, { step: 'costco-add-mode' });
    return ctx.send('Something went wrong before I could read that. Please send it again. [BOT-001]');
  }

  const baseReceiptId = crypto.randomUUID();
  const now = new Date();

  // Timing breakdown for the receipt path, so the remaining optimizations
  // (retry counts, image downscaling) can be decided from real numbers instead
  // of guesses. Grep the function logs for `bot-core: timing`.
  const t0 = Date.now();
  trail('receipt received');
  const extraction = await extractReceiptBatch(base64, mediaType);
  const tExtract = Date.now() - t0;
  trail(`extracted ${extraction?.transactions?.length ?? 0} tx`);

  if (costcoAddMode) return await handleCostcoAddReceipt(ctx, extraction);

  if (!extraction.ok || extraction.transactions.length === 0) {
    await store.setJSON(`pending:${baseReceiptId}`, {
      id: baseReceiptId, userId, mediaType, base64,
      receivedAt: now.toISOString(),
      status: 'extraction_failed',
    });
    return ctx.send("Couldn't parse receipt clearly. Reply with: Store name, amount, category\n(e.g., 'Walmart 45.23 Grocery')");
  }

  const { transactions } = extraction;

  // Single transaction — identical to original flow, no batch metadata stored.
  if (transactions.length === 1) {
    const data = transactions[0];
    const { month: month, year: year } = resolveMonth(data.purchase_date);

    // Drive is the one consistently expensive call left on this path —
    // maybeConvertCurrency short-circuits for USD and getUserSettings is cached
    // (R3). Start the upload now and let it run underneath the card resolution
    // and prompt building instead of blocking the user on it. Awaited later,
    // never abandoned. Rejection is folded into the promise so an upload
    // failure can't surface as an unhandled rejection while it's unowned.
    const drivePromise = uploadReceiptImage({
      year, month, category: null,
      fileName: `receipt-${baseReceiptId.slice(0, 8)}.${mediaType === 'application/pdf' ? 'pdf' : 'jpg'}`,
      mimeType: mediaType, base64,
    }).catch(async e => {
      await reportError('DRV-002', e, { userId, step: 'receipt' });
      return null;
    });

    // Started here so the two sheet reads it needs overlap the Drive upload,
    // the settings fetch and the Groq categorization rather than stacking on
    // top of them — this path's perceived latency was deliberately tuned.
    const dupPromise = findExistingDuplicates(`${month} ${year}`, data);

    const conversionInfo = await maybeConvertCurrency(data);

    let settings = {};
    try {
      settings = await getUserSettings();
      data.payment_method = resolveCard(data.payment_method, data.store_name, data.reward_category, settings);
    } catch (e) {
      console.warn('bot-core: card resolution failed (non-fatal)', e.message);
    }

    // Correct the extractor's category before the user sees it. This path
    // already ends in a YES/CANCEL confirm, so an unconfident answer needs no
    // extra round-trip — it just changes what the prompt proposes.
    data.reward_category = (await resolveCategory({
      vendor: data.store_name,
      amount: data.total_amount,
      extractedCategory: data.reward_category,
      categories: [...CATEGORIES, ...(settings.customCategories || [])],
      settings,
      enabled: settings.llmCategorize !== false,
    })).category;

    // ── Split flow: itemized receipt from a configured split vendor (Costco,
    // Amazon…) OR a wallet-triggered split awaiting its receipt. Splits the
    // receipt across categories instead of logging one lump sum.
    const itemised = !data.is_transfer && Array.isArray(data.items) && data.items.length > 0;
    const vendors = settings.splitReceiptVendors || [];
    const match = itemised ? await matchSplitCharge(store, userId, data, vendors) : null;
    if (match && isForeign(data)) {
      await drivePromise;
      return ctx.send(`I couldn't convert this ${data.currency} receipt to dollars, so I can't split it yet. ${match.blob.vendor} · $${Number(match.blob.amount).toFixed(2)} is still waiting. Send the receipt again later, or tap SKIP to log it as one expense.`);
    }
    if (itemised && !isForeign(data) && (match || matchesSplitVendor(data.store_name, vendors))) {
      // The split flow threads driveResult through its own per-category blobs,
      // so it needs the real value rather than a deferred patch.
      const driveResult = await drivePromise;
      return await handleSplitFlow(ctx, {
        data, year, month, conversionInfo, baseReceiptId, driveResult, match,
      });
    }

    // Both remaining paths store the blob with null Drive ids, send the prompt,
    // then patch the ids in. The user sees the prompt a full Drive round-trip
    // sooner; the ids land before the handler returns.
    if (data.is_transfer) {
      await setShown(store, userId, 'transfer', baseReceiptId);
      const transferKey = `transfer_pending:${userId}:${baseReceiptId}`;
      await store.setJSON(transferKey, {
        id: baseReceiptId, phone: userId, mediaType, base64,
        extraction: data, conversionInfo,
        driveFileId: null, driveFolderId: null, driveShareLink: null,
        year, month, receivedAt: now.toISOString(),
      });
      const sent = await ctx.send(buildTransferPrompt(data, conversionInfo));
      await attachDriveResult(store, transferKey, drivePromise);
      return sent;
    }

    const confirmKey = `confirm:${userId}:${baseReceiptId}`;
    await store.setJSON(confirmKey, {
      id: baseReceiptId, phone: userId, mediaType, base64,
      extraction: data, conversionInfo,
      driveFileId: null, driveFolderId: null, driveShareLink: null,
      year, month, receivedAt: now.toISOString(),
      status: 'awaiting_confirmation',
    });

    await setShown(store, userId, 'confirm', baseReceiptId);
    console.log(`bot-core: receipt ${baseReceiptId} extracted for ${userId} — ${data.store_name} $${data.total_amount}`);

    // On a hit the prompt leads with the warning and the affirmative button
    // changes from "YES" to "Log anyway", so confirming a duplicate is a
    // deliberate act rather than the same reflex tap. Same callback_data, so
    // the confirm handler is untouched.
    const dups = await dupPromise;
    if (dups.length > 0) {
      console.log(`bot-core: ${dups.length} possible duplicate(s) for ${data.store_name} $${data.total_amount}`);
    }
    const promptText = dups.length > 0
      ? `${buildDuplicateWarning(dups)}\n\n${buildConfirmPrompt(data, conversionInfo)}`
      : buildConfirmPrompt(data, conversionInfo);
    // Receipt-specific keyboards: same YES/CANCEL callback_data as the generic
    // kbYesCancel pair, plus the Edit button. Edit was previously only offered on
    // batch items, so a single receipt could only be logged or thrown away —
    // even though the edit handlers already supported it.
    const sent = await ctx.send(promptText, dups.length > 0 ? kbLogAnywayReceipt(baseReceiptId) : kbConfirmReceipt(baseReceiptId));
    // Perceived latency ends at the send; Drive now lands after it.
    console.log(`bot-core: timing ${baseReceiptId} extract=${tExtract}ms toPrompt=${Date.now() - t0}ms`);
    await attachDriveResult(store, confirmKey, drivePromise);
    console.log(`bot-core: timing ${baseReceiptId} total=${Date.now() - t0}ms (drive after prompt)`);
    return sent;
  }

  // Multiple transactions — upload image once, queue all items as confirm blobs.
  const batchTotal = transactions.length;

  // Clear any skip count left behind by a batch that was never finished, so its
  // tally can't be attributed to this one.
  await store.delete(batchSkipKey(userId)).catch(() => {});

  // The batch loop threads driveResult into every per-item blob, so deferring
  // the upload here would mean patching N blobs afterwards — more Firestore
  // writes than the one round-trip it would save. Overlap it with the settings
  // fetch instead and await both together.
  const first = transactions[0];
  const { month: firstMonth, year: firstYear } = resolveMonth(first.purchase_date);

  const [driveResult, settings] = await Promise.all([
    uploadReceiptImage({
      year: firstYear, month: firstMonth, category: null,
      fileName: `receipt-${baseReceiptId.slice(0, 8)}.${mediaType === 'application/pdf' ? 'pdf' : 'jpg'}`,
      mimeType: mediaType, base64,
    }).catch(async e => {
      await reportError('DRV-002', e, { userId, step: 'batch' });
      return null;
    }),
    getUserSettings().catch(() => ({})),
  ]);

  for (let i = 0; i < transactions.length; i++) {
    const data = transactions[i];
    const itemId = `${baseReceiptId}_${String(i).padStart(3, '0')}`;
    const { month: month, year: year } = resolveMonth(data.purchase_date);

    data.payment_method = resolveCard(data.payment_method, data.store_name, data.reward_category, settings);

    const conversionInfo = await maybeConvertCurrency(data);

    // All items (including transfers) stored in the confirm queue so the batch
    // can be chained. handleConfirm re-routes transfers to transfer_pending when
    // it encounters one.
    await store.setJSON(`confirm:${userId}:${itemId}`, {
      id: itemId, phone: userId, mediaType, base64,
      extraction: data, conversionInfo,
      driveFileId: i === 0 ? (driveResult?.fileId || null) : null,
      driveFolderId: i === 0 ? (driveResult?.folderId || null) : null,
      driveShareLink: i === 0 ? (driveResult?.shareLink || null) : null,
      year, month, receivedAt: now.toISOString(),
      status: 'awaiting_confirmation',
      batchIndex: i + 1,
      batchTotal,
    });
  }

  console.log(`bot-core: batch ${baseReceiptId} extracted for ${userId} — ${batchTotal} transactions`);

  // R2: reuse the conversionInfo already computed + stored for item 0 instead of
  // re-running maybeConvertCurrency (which double-converted foreign currencies
  // and fired a redundant FX call).
  // `first` is already in scope — hoisted above for the Drive folder path.
  const firstItemId = `${baseReceiptId}_000`;
  await setShown(store, userId, 'confirm', firstItemId);
  const firstBlob = await store.get(`confirm:${userId}:${firstItemId}`, { type: 'json' });
  const firstConvInfo = firstBlob?.conversionInfo || null;
  if (first.is_transfer) {
    return ctx.send(buildTransferPrompt(first, firstConvInfo));
  }
  return ctx.send(
    buildConfirmPrompt(first, firstConvInfo, { index: 1, total: batchTotal }),
    kbBatchReceipt(firstItemId)
  );
}

/* ══════════════════════════════════════════════════════════════════════════════
   PUBLIC: handleAttachMedia  (ATTACH photo to last entry)
   ══════════════════════════════════════════════════════════════════════════════ */

export async function handleAttachMedia(ctx, base64, mediaType, attachState) {
  const { store, userId } = ctx;
  const { year, month, category, vendor, amount } = attachState;

  let driveResult;
  try {
    const fileName = `receipt-${Date.now()}.${mediaType === 'application/pdf' ? 'pdf' : 'jpg'}`;
    driveResult = await uploadReceiptImage({
      year, month, category, fileName, mimeType: mediaType, base64,
    });
  } catch (e) {
    await reportError('DRV-002', e, { userId, step: 'attach' });
    return ctx.send('Failed to upload receipt to Drive. Try again. [DRV-002]');
  }

  const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
  if (lastlog && lastlog.uuid === attachState.uuid) {
    lastlog.driveFileId = driveResult.fileId;
    lastlog.driveShareLink = driveResult.shareLink;
    await store.setJSON(`lastlog:${userId}`, lastlog);
  }

  await store.delete(`awaiting_attach:${userId}`);
  console.log(`bot-core: ATTACH — receipt uploaded for ${vendor} $${amount} by ${userId}`);

  // A typed Costco expense has no items to watch until its receipt arrives.
  let watchLine = null;
  if (attachState.uuid && isCostcoPurchase(vendor)) {
    const extraction = await extractReceiptBatch(base64, mediaType).catch(() => null);
    const receipts = (extraction?.transactions || []).filter(costcoReceiptFrom);
    if (receipts.length === 1) {
      watchLine = await watchWholeReceipt(ctx, {
        data: receipts[0], driveFileId: driveResult.fileId, category, uuid: attachState.uuid, sheetId: attachState.sheetId,
      });
    }
  }

  return ctx.send(
    `Receipt attached!\n${vendor} · $${amount} (${category})\nView: ${driveResult.shareLink}${watchLine ? `\n\n${watchLine}` : ''}`
  );
}

/* ══════════════════════════════════════════════════════════════════════════════
   Receipt category split (Costco / Amazon …)
   ══════════════════════════════════════════════════════════════════════════════ */

/**
 * Decide a category for every line item, three layers deep — the same order the
 * dashboard's split screen uses, so both surfaces answer a receipt identically:
 *
 *   1. learned  — what this household filed this exact item under at this
 *                 vendor last time. Beats the keyword tables on purpose: a
 *                 remembered decision is evidence about THIS shopper, the
 *                 keyword table is a guess about shoppers in general.
 *   2. keyword  — _item-categorizer.mjs, unchanged.
 *   3. llm      — one batched Groq call for the rest, primed with this
 *                 household's own past filings at this vendor. Only confident
 *                 answers auto-assign; the unsure ones still get asked.
 *
 * Over Telegram, asking about all ~50 items of a Costco run would be
 * unusable, so layers 1-3 auto-assign and only the leftovers become questions.
 * The user still sees every auto-sorted total in the summary before confirming,
 * and can correct any of it afterwards from the dashboard — which re-teaches
 * the items (see relearnMovedSplit / the splitId on the note below).
 *
 * @returns { groups, autoItems, toAsk } — `autoItems` are the ones already
 *          placed, kept so the memory write covers the whole receipt.
 */
async function resolveSplitItems(rawItems, vendorName) {
  let memory = new Map();
  try { memory = await getItemMemory(); } catch { /* degrade to keywords */ }

  const groups = {};
  const autoItems = [];
  const pending = [];

  const place = (name, amount, category, source, { discount, code } = {}) => {
    groups[category] = Math.round(((groups[category] || 0) + amount) * 100) / 100;
    autoItems.push({ name, amount, category, source, ...(discount > 0 ? { discount } : {}), ...(code ? { code } : {}) });
  };

  for (const item of rawItems) {
    if (!item || typeof item.amount !== 'number') continue;
    const learned = lookupLearned(memory, vendorName, item.name, item.code);
    if (learned && CATEGORIES.includes(learned)) { place(item.name, item.amount, learned, 'learned', item); continue; }

    const keyword = categorizeItem(item);
    if (keyword) { place(item.name, item.amount, keyword, 'keyword', item); continue; }

    pending.push({
      name: item.name,
      amount: item.amount,
      suggestion: typeof item.item_category === 'string' && item.item_category ? item.item_category : null,
      category: null,
      // A netted coupon amount + the article code ride along: the coupon so the
      // note can show "was $X", the code so the memory write keys on it too.
      ...(item.discount > 0 ? { discount: item.discount } : {}),
      ...(item.code ? { code: item.code } : {}),
    });
  }

  if (pending.length === 0) return { groups, autoItems, toAsk: [] };

  // Layer 3. categorizeItemsBatch never throws; with no key or a bad day at
  // Groq every answer is null and the items simply become questions.
  const { results } = await categorizeItemsBatch({
    vendor: vendorName,
    items: pending.map(p => p.name),
    categories: CATEGORIES,
    examples: learnedExamples(memory, vendorName),
  });

  const toAsk = [];
  pending.forEach((p, i) => {
    const r = results?.[i];
    if (r && r.confidence >= CONFIDENCE_THRESHOLD) {
      place(p.name, p.amount, r.category, 'llm', p);
      return;
    }
    // Not confident enough to file silently — ask, but offer the guess as the
    // pre-highlighted button.
    toAsk.push({ ...p, suggestion: r?.category || p.suggestion });
  });

  return { groups, autoItems, toAsk };
}

/**
 * The waiting wallet charge this receipt belongs to: { key, blob, exact }, or
 * null. Same store and same amount is `exact`; same store with another amount
 * (tip, partial shipment, misread total) is a question for the user. A receipt
 * whose store can't be read matches on the amount alone.
 */
async function matchSplitCharge(store, userId, data, vendors) {
  const { blobs } = await store.list({ prefix: `split_pending:${userId}:` });
  const group = (name) => vendors.find(v => matchesSplitVendor(name, [v]));
  const sameStore = (name) => !data.store_name || fuzzyNamesMatch(name, data.store_name)
    || (group(name) && group(name) === group(data.store_name));
  const candidates = (await Promise.all((blobs || []).map(async ({ key }) => ({ key, blob: await store.get(key, { type: 'json' }) }))))
    .filter(c => c.blob && sameStore(c.blob.vendor))
    .map(c => ({ ...c, off: Math.abs(Number(c.blob.amount) - Number(data.total_amount)) }))
    .sort((a, b) => a.off - b.off);
  const [best] = candidates;
  if (!best) return null;
  const exact = best.off < 0.01;
  return exact || data.store_name ? { key: best.key, blob: best.blob, exact } : null;
}

/** Every split started and not finished, the last one touched first. */
async function heldSplits(store, userId) {
  const { blobs } = await store.list({ prefix: `split_confirm:${userId}:` });
  const all = await Promise.all((blobs || []).map(async ({ key }) => ({ key, state: await store.get(key, { type: 'json' }).catch(() => null) })));
  return all.filter(s => s.state).sort((a, b) => splitTouched(b.state) - splitTouched(a.state));
}

const splitTouched = (state) => Date.parse(state.touchedAt || state.receivedAt) || 0;

/**
 * The split the user is in the middle of, as { key, state }, or null. One left
 * alone past SPLIT_TTL_MS no longer answers a typed YES, so it can't hijack
 * later messages, but it stays held: its charge is in no sheet yet.
 */
export async function getActiveSplit(store, userId) {
  const [latest] = await heldSplits(store, userId);
  return latest && Date.now() - splitTouched(latest.state) <= SPLIT_TTL_MS ? latest : null;
}

/** Continue / YES / Same purchase / Separate under one particular split. */
async function handleSplitButton(ctx, action, id) {
  const { store, userId } = ctx;
  const key = `split_confirm:${userId}:${id}`;
  return await once(ctx, key, async () => {
    const state = await store.get(key, { type: 'json' });
    if (!state) return ctx.send(SPLIT_GONE);
    // Continue on a partly saved split means "try the rest again".
    if (action === 'YES' || Object.keys(state.logged || {}).length) return await finalizeSplit(ctx, key);
    if (action !== 'GO' && state.matchAsk) {
      const pendingKey = `split_pending:${userId}:${state.matchAsk}`;
      state.matchAsk = null;
      if (action === 'SAME') {
        const charge = await store.get(pendingKey, { type: 'json' });
        if (!charge) {
          await store.setJSON(key, state);
          return ctx.send(
            `That ${state.vendor} charge is no longer waiting, so it may already be logged. Log this receipt as well?`,
            kbSplitResume(id));
        }
        takeCharge(state, charge);
        await store.setJSON(key, state);   // before the delete: one of the two must always hold it
        await store.delete(pendingKey);
      }
    }
    return await askNextSplitItem(ctx, key, state);
  });
}

const SPLIT_GONE = 'That split was already logged or cancelled.';

/** Make `state` the split of a waiting wallet charge. The bank's amount wins. */
function takeCharge(state, charge) {
  state.charge = charge;
  state.totalAmount = state.amount = charge.amount;
  state.createdAt = charge.createdAt || state.createdAt;
  state.paymentMethod ||= charge.paymentMethod || '';
  if (!state.txDate && charge.txDate) {
    state.txDate = charge.txDate;
    state.year = charge.year;
    state.month = charge.month;
  }
}

/**
 * Start a split: classify line items, auto-group the confident ones, and ask the
 * user category-by-category for the rest. State lives in
 * `split_confirm:<userId>:<id>` until it is logged or cancelled.
 */
async function handleSplitFlow(ctx, { data, year, month, conversionInfo, baseReceiptId, driveResult, match }) {
  const { store, userId } = ctx;

  const vendorName = data.store_name || 'Unknown';
  // Net instant-savings/coupon lines into the item they discount before the
  // three-layer resolver sees them, so a −$4 saving reduces the right product
  // instead of landing in a category as its own (positive) phantom line. The
  // finalizeSplit remainder fold reconciles to the printed total, so unmatched
  // discounts are absorbed there — use `.items` only here.
  const { items: nettedItems } = applyDiscounts(data.items || [], data.discounts);
  const { groups, autoItems, toAsk } = await resolveSplitItems(nettedItems, vendorName);

  const state = {
    id: baseReceiptId,
    phone: userId,
    vendor: vendorName,
    totalAmount: data.total_amount,
    txDate: data.purchase_date || null,
    year, month,
    paymentMethod: data.payment_method || '',
    conversionInfo: conversionInfo || null,
    driveFileId: driveResult?.fileId || null,
    driveFolderId: driveResult?.folderId || null,
    driveShareLink: driveResult?.shareLink || null,
    groups,
    // Items already placed by memory / keywords / a confident LLM answer. Kept
    // so the memory write and the note at the end cover the WHOLE receipt, not
    // just the ones the user was asked about.
    autoItems,
    items: toAsk,
    currentIndex: 0,
    // Unit prices and item numbers for the Costco price check; null otherwise.
    costco: costcoReceiptFrom(data),
    amount: data.total_amount,
    receivedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  };
  if (match?.exact) takeCharge(state, match.blob);
  else if (match) {
    state.matchAsk = match.blob.id;
    state.matchAmount = match.blob.amount;
    state.matchVendor = match.blob.vendor;
  }

  const key = `split_confirm:${userId}:${baseReceiptId}`;
  await store.setJSON(key, state);
  // The charge now lives in the split. Only after the save, so it is never in neither.
  if (match?.exact) await store.delete(match.key);
  console.log(`bot-core: split started for ${userId} — ${state.vendor} $${state.totalAmount} (${autoItems.length} auto, ${toAsk.length} to ask)`);

  return await askNextSplitItem(ctx, key, state);
}

/** Ask about the next uncategorized item, or show the summary if all are done. */
async function askNextSplitItem(ctx, key, state) {
  const { store, userId } = ctx;
  state.touchedAt = new Date().toISOString();
  await store.setJSON(key, state);
  await setShown(store, userId, 'split', state.id);

  if (state.matchAsk) {
    return ctx.send(
      `This ${state.vendor} receipt is $${Number(state.totalAmount).toFixed(2)}. ` +
      `${state.matchVendor} · $${Number(state.matchAmount).toFixed(2)} is waiting for a receipt. Same purchase?`,
      kbSplitSame(state.id));
  }
  if (state.currentIndex >= state.items.length) {
    return ctx.send(buildSplitSummary(state), kbSplitSummary(state.id));
  }

  const item = state.items[state.currentIndex];
  const autoLines = Object.entries(state.groups).map(([c, amt]) => `  ${c}: $${amt.toFixed(2)}`);
  const lines = [
    `🧾 Splitting ${state.vendor} — $${Number(state.totalAmount).toFixed(2)}`,
    ...(autoLines.length ? ['', 'Auto-sorted so far:', ...autoLines] : []),
    '',
    `Item ${state.currentIndex + 1} of ${state.items.length}: ${item.name} — $${Number(item.amount).toFixed(2)}`,
    'Which category?',
  ];
  return ctx.send(lines.join('\n'), kbSplitCategory(state.currentIndex, CATEGORIES, item.suggestion, state.id));
}

/**
 * Handle a `CATFIX:<pendingId>:<category>` pick, or `CATDUP:` for the same pick
 * after "Log anyway" on the already-logged warning.
 *
 * The wallet webhook parked this charge instead of writing it, because the
 * categorizer wasn't confident. The tap supplies the category and the expense
 * is written now — this is the only place that charge ever gets logged, so a
 * failure here has to say so plainly rather than fail silently.
 */
async function handleCategoryPick(ctx, text) {
  const { store, userId } = ctx;
  const m = text.match(/^(CATFIX|CATDUP):([^:]+):(.+)$/);
  if (!m) return; // malformed — ignore

  const [, action, pendingId, category] = m;
  const key = `category_pending:${userId}:${pendingId}`;
  const pending = await store.get(key, { type: 'json' }).catch(() => null);
  if (!pending) {
    return ctx.send('That charge is no longer waiting — it may have been logged or cancelled already.');
  }

  if (action === 'CATFIX') {
    const prior = await findAlreadyLogged(pending);
    if (prior) {
      const when = parseRowDate(prior.txDate || prior.timestamp);
      return ctx.send(
        `⚠️ This may already be logged\n` +
        `Waiting: ${pending.vendor} · $${Number(pending.amount).toFixed(2)}\n` +
        `In your sheet: ${prior.vendor} · $${Number(prior.amount).toFixed(2)}${when === null ? '' : ` on ${new Date(when).toISOString().slice(0, 10)}`} (${prior.category || 'Misc'})`,
        [
          [{ text: `⚠️ Log anyway as ${category}`, callback_data: `CATDUP:${pendingId}:${category}` }],
          [{ text: "🚫 Don't log this", callback_data: `CATSKIP:${pendingId}` }],
        ],
      );
    }
  }

  return await once(ctx, key, async () => {
    // Read again: a second tap may have logged it meanwhile.
    const current = await store.get(key, { type: 'json' }).catch(() => pending);
    if (!current) {
      return ctx.send('That charge is no longer waiting — it may have been logged or cancelled already.');
    }
    try {
      const { uuid, sheetId } = await appendExpense({
        category,
        vendor: current.vendor,
        amount: current.amount,
        txDate: current.txDate,
        sheetId: current.sheetId,
        monthName: current.monthName,
        paymentMethod: current.paymentMethod || '',
        channel: 'wallet',
        uuid: await reserveUuid(store, key, current, current.amount),
      });
      await store.delete(key);
      await store.setJSON(`lastlog:${userId}`, {
        uuid, category, vendor: current.vendor, amount: current.amount,
        sheetId, monthName: current.monthName,
        loggedAt: new Date().toISOString(),
      });
      console.log(`bot-core: CATFIX logged ${current.vendor} $${current.amount} as ${category} for ${userId}`);
      return ctx.send(`Logged ${current.vendor} · $${Number(current.amount).toFixed(2)} as ${category}.`);
    } catch (e) {
      await reportError('BOT-007', e, { userId, vendor: current.vendor });
      // Leave the pending blob in place so the charge isn't lost — the user can
      // tap again once whatever broke is back.
      return ctx.send(`Couldn't log that: ${e.message}. Tap a category again to retry. [BOT-007]`);
    }
  });
}

/**
 * A bare amount reply while one or more $0 wallet holds are waiting: it answers
 * the OLDEST one (the order they were asked in), then asks about the next.
 * The hold blob is only removed once the charge is logged or handed to the
 * category prompt, so a failure leaves it waiting for another reply.
 */
async function handleAmountReply(ctx, holds, amount) {
  return await once(ctx, holds[0].key, () => saveAmountReply(ctx, holds, amount));
}

async function saveAmountReply(ctx, holds, amount) {
  const { store, userId } = ctx;
  const [{ key }, ...rest] = holds;
  const blob = await store.get(key, { type: 'json' });
  if (!blob) return ctx.send('That charge is no longer waiting — it may have been logged already.');
  try {
    const r = await completeAmountPending({
      store, chatId: userId, key, blob, amount,
      send: (text, markup) => ctx.send(text, markup),
    });
    if (r.logged) {
      await store.setJSON(`lastlog:${userId}`, {
        uuid: r.uuid, category: r.category, vendor: blob.vendor, amount,
        sheetId: r.sheetId, monthName: blob.monthName,
        loggedAt: new Date().toISOString(),
      });
      await ctx.send(`Logged ${blob.vendor} · $${amount.toFixed(2)} as ${r.category}.`);
    }
    console.log(`bot-core: $0 hold ${blob.vendor} completed at $${amount} (${r.logged ? 'logged' : 'category prompt'}) for ${userId}`);
  } catch (e) {
    await reportError('BOT-007', e, { userId, vendor: blob?.vendor, flow: 'amount-reply' });
    return ctx.send(`Couldn't log that: ${e.message}. Reply with the amount again to retry. [BOT-007]`);
  }
  if (rest.length) {
    const next = rest[0].blob;
    return ctx.send(`Next: ${next.vendor}${next.paymentMethod ? ` · ${next.paymentMethod}` : ''} on ${next.txDate} also came through as $0. Reply with its amount.`);
  }
}

// A tap-claim held this long without settling is an abandoned attempt.
const DUPLOG_TAKEOVER_MS = 30 * 1000;

/**
 * Handle a `DUPLOG:<id>` tap: the user says a charge the wallet duplicate guard
 * skipped was really a separate purchase, so write it now.
 *
 * Appends directly (channel 'wallet') — it must NOT go back through the guard,
 * which would skip it again. The blob is the only record of the charge, so it
 * is deleted only after the write lands; a per-id tap-claim keeps two rapid taps
 * from both writing, and is released on failure so the user can tap again.
 */
async function handleDuplicateLog(ctx, text) {
  const { store, userId } = ctx;
  const m = text.match(/^DUPLOG:([^:]+)$/);
  if (!m) return; // malformed — ignore

  const key = `dup_skipped:${userId}:${m[1]}`;
  const pending = await store.get(key, { type: 'json' }).catch(() => null);
  if (!pending) {
    return ctx.send('That charge is no longer waiting — it may have been logged already.');
  }
  if (pending.expiresAt && new Date(pending.expiresAt) <= new Date()) {
    await store.delete(key).catch(() => {});
    return ctx.send("That charge is too old to log from here — please add it by hand.");
  }

  const claimKey = `wdup-log:${m[1]}`;
  let claim;
  try {
    claim = await store.claimWindow(claimKey, { windowMs: 60 * 1000, takeoverMs: DUPLOG_TAKEOVER_MS, vendor: pending.vendor });
  } catch (e) {
    await reportError('WAL-005', e, { step: 'duplog-claim', userId });
    claim = { claimed: true, token: null }; // fail open: the blob delete still guards a sequential retap
  }
  if (!claim.claimed) {
    return ctx.send('That charge is already being logged.');
  }

  try {
    const { uuid, sheetId } = await appendExpense({
      category: pending.category,
      vendor: pending.vendor,
      amount: pending.amount,
      txDate: pending.txDate,
      sheetId: pending.sheetId,
      monthName: pending.monthName,
      paymentMethod: pending.paymentMethod || '',
      channel: 'wallet',
    });
    await store.delete(key);
    if (claim.token) await store.settleClaim(claimKey, claim.token).catch(() => {});
    await store.setJSON(`lastlog:${userId}`, {
      uuid, category: pending.category, vendor: pending.vendor, amount: pending.amount,
      sheetId, monthName: pending.monthName,
      loggedAt: new Date().toISOString(),
    });
    console.log(`bot-core: DUPLOG logged ${pending.vendor} $${pending.amount} as ${pending.category} for ${userId}`);
    return ctx.send(`Logged ${pending.vendor} · $${Number(pending.amount).toFixed(2)} as ${pending.category}.`);
  } catch (e) {
    if (claim.token) await store.releaseClaim(claimKey, claim.token).catch(() => {});
    await reportError('BOT-007', e, { userId, vendor: pending?.vendor, flow: 'duplog' });
    // Blob stays: it is the only record of the charge, so tapping again retries.
    return ctx.send(`Couldn't log that: ${e.message}. Tap "Log it anyway" again to retry. [BOT-007]`);
  }
}

/**
 * Handle an `AUDITFIX:<uuid>:<category>` tap from the weekly digest — move an
 * already-logged expense to a different category.
 *
 * Categories are separate sheet tabs, so a move is an append plus a delete.
 * Append FIRST, on purpose: if the delete then fails the user has a visible
 * duplicate they can remove, whereas deleting first and failing to append
 * would silently destroy the expense. Neither half is atomic and a duplicate
 * is the cheaper failure.
 */
async function handleAuditFix(ctx, text) {
  const { store, userId } = ctx;
  const m = text.match(/^AUDITFIX:([^:]+):(.+)$/);
  if (!m) return;

  const [, uuid, newCategory] = m;
  const monthName = currentMonthName();

  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch {
    return ctx.send(`No sheet found for ${monthName}.`);
  }

  const recent = await getRecentExpenses(sheetId, 100).catch(() => []);
  const expense = recent.find(e => e.uuid === uuid);
  if (!expense) {
    return ctx.send('Could not find that expense — it may have been edited or deleted already. [SHT-004]');
  }
  if (expense.category === newCategory) {
    return ctx.send(`${expense.vendor} is already in ${newCategory}.`);
  }

  try {
    await appendExpense({
      category: newCategory,
      vendor: expense.vendor,
      amount: expense.amount,
      txDate: expense.txDate || undefined,
      sheetId,
      monthName,
      channel: 'audit',
    });
  } catch (e) {
    await reportError('SHT-009', e, { flow: 'auditfix', uuid });
    return ctx.send(`Couldn't move that: ${e.message}. Nothing was changed. [SHT-009]`);
  }

  try {
    await deleteExpenseByUUID({ category: expense.category, uuid, sheetId });
  } catch (e) {
    // The new row exists; the old one didn't go. Say so rather than claim success.
    await reportError('BOT-008', e, { flow: 'auditfix', uuid });
    return ctx.send(
      `Added ${expense.vendor} to ${newCategory}, but couldn't remove the old ${expense.category} entry — ` +
      `please delete it in the dashboard so it isn't counted twice.`
    );
  }

  console.log(`bot-core: AUDITFIX moved ${expense.vendor} ${expense.category} → ${newCategory} for ${userId}`);
  return ctx.send(`Moved ${expense.vendor} · $${Number(expense.amount).toFixed(2)} from ${expense.category} to ${newCategory}.`);
}

/** Handle a `SPLITCAT:<idx>:<category>` pick from the inline keyboard. */
async function handleSplitCategoryPick(ctx, text) {
  const { store, userId } = ctx;
  const m = text.match(/^SPLITCAT:(\d+):([^:]+)(?::([\w-]+))?$/);
  if (!m) return; // malformed — ignore

  const idx = parseInt(m[1], 10);
  const category = m[2];

  // Several splits can be held: the button names its own (older buttons don't).
  const splits = await heldSplits(store, userId);
  const active = m[3] ? splits.find(s => s.state.id.startsWith(m[3])) : splits[0];
  if (!active) {
    return ctx.send(m[3] ? SPLIT_GONE : 'No active split. Send a receipt to start one.');
  }
  return await once(ctx, active.key, () => sortSplitItem(ctx, active.key, idx, category));
}

async function sortSplitItem(ctx, key, idx, category) {
  const state = await ctx.store.get(key, { type: 'json' });
  if (!state) return ctx.send(SPLIT_GONE);

  if (!CATEGORIES.includes(category)) {
    return ctx.send(`Unknown category. Choose from:\n${CATEGORIES.join(', ')}`);
  }

  // Ignore stale taps (an old item's buttons) — only the current item is live.
  if (idx !== state.currentIndex) {
    return ctx.send('That item was already sorted. Use the latest buttons above.');
  }

  const item = state.items[idx];
  item.category = category;
  state.groups[category] = Math.round(((state.groups[category] || 0) + item.amount) * 100) / 100;
  state.currentIndex += 1;

  return await askNextSplitItem(ctx, key, state);
}

/**
 * Format one split line item for the confirmation message, mirroring the note's
 * discount wording so the chat shows the same netted price PR2 writes to the
 * sheet: `Scotch & Soda $13.99 (was $17.99, -$4.00 coupon)`.
 */
function fmtSplitItem(item) {
  const name = String(item?.name ?? '').trim() || 'Item';
  const amt = Number(item?.amount);
  if (!Number.isFinite(amt)) return name;
  const disc = Number(item?.discount);
  if (Number.isFinite(disc) && disc > 0) {
    const orig = amt + disc;
    return `${name} $${amt.toFixed(2)} (was $${orig.toFixed(2)}, -$${disc.toFixed(2)} coupon)`;
  }
  return `${name} $${amt.toFixed(2)}`;
}

/**
 * Build the per-item breakdown for the split confirmation message: each item
 * under the category it landed in, with its netted amount. Items a confident
 * LLM guess placed (source 'llm') are flagged ⚠️ — those are the ones nobody
 * confirmed, so they're the ones to eyeball (the live BLULANDDISH→Grocery
 * misfile was exactly an unflagged llm guess). The tax/fees remainder is shown
 * against the category that absorbed it so the listed items still reconcile to
 * the category total.
 *
 * Built from `allItems` (not the note's itemsByCategory, which strips `source`),
 * grouped in `entries` order and limited to categories that actually logged.
 *
 * Exported for tests.
 */
export function buildSplitResultLines({ vendor, entries = [], allItems = [], remainder = 0, remainderCategory = null }) {
  const byCat = {};
  for (const it of allItems) {
    if (!it || !it.category) continue;
    (byCat[it.category] ||= []).push(it);
  }

  const lines = [
    `✅ Logged ${vendor} split across ${entries.length} categor${entries.length === 1 ? 'y' : 'ies'}:`,
    '',
  ];
  let sawGuess = false;
  for (const e of entries) {
    lines.push(`${e.category} — $${Number(e.amount).toFixed(2)}`);
    for (const it of byCat[e.category] || []) {
      const guess = it.source === 'llm';
      if (guess) sawGuess = true;
      lines.push(`   • ${fmtSplitItem(it)}${guess ? ' ⚠️' : ''}`);
    }
    if (e.category === remainderCategory && Math.abs(Number(remainder)) >= 0.01) {
      const r = Number(remainder);
      lines.push(`   • Tax/fees ${r < 0 ? '-' : '+'}$${Math.abs(r).toFixed(2)}`);
    }
  }
  if (sawGuess) lines.push('', '⚠️ = auto-sorted by AI — double-check these');

  // Telegram caps a message at 4096 chars; the View Sheet / UNDO lines are
  // appended after this. A pathological ~40-item receipt stays well under that,
  // but guard it: if the per-item breakdown would blow the budget, fall back to
  // category totals rather than risk a send failure (the write already landed).
  if (lines.join('\n').length > 3800) {
    return [
      `✅ Logged ${vendor} split across ${entries.length} categor${entries.length === 1 ? 'y' : 'ies'}:`,
      '',
      ...entries.map(e => `  ${e.category} — $${Number(e.amount).toFixed(2)}`),
      '',
      '(too many items to list here — open the Sheet to review each)',
    ];
  }
  return lines;
}

/** Log every category group as its own expense row, linked for UNDO. Call it through once(). */
async function finalizeSplit(ctx, key) {
  const { store, userId } = ctx;
  const state = await store.get(key, { type: 'json' });
  if (!state) return ctx.send(SPLIT_GONE);
  // YES before every item has a category would dump the rest into the largest one.
  if (state.matchAsk || state.currentIndex < state.items.length) return await askNextSplitItem(ctx, key, state);
  const monthName = `${state.month} ${state.year}`;

  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch (e) {
    await reportError('SHT-002', e, { flow: 'split' });
    return ctx.send(`Could not find sheet for ${monthName}. Log this via the dashboard. [SHT-002]`);
  }

  // Reconcile the item sum against the actual charged total (tax / fees /
  // discounts): drop any remainder into the largest group so the split adds up.
  const groups = { ...state.groups };
  const cats = Object.keys(groups);
  if (cats.length === 0) {
    return ctx.send('Nothing to log — no categories were assigned. CANCEL to discard.');
  }
  const groupSum = Math.round(cats.reduce((s, c) => s + groups[c], 0) * 100) / 100;
  const remainder = Math.round((Number(state.totalAmount) - groupSum) * 100) / 100;
  // Remembered so the note can label the tax/fees against the group that
  // absorbed it, rather than letting it silently inflate an item's price.
  let remainderCategory = null;
  if (Math.abs(remainder) >= 0.01) {
    remainderCategory = cats.reduce((a, b) => (groups[b] > groups[a] ? b : a), cats[0]);
    groups[remainderCategory] = Math.round((groups[remainderCategory] + remainder) * 100) / 100;
  }

  const entries = [];
  const notes   = {};
  const splitId = newSplitId();
  // How many categories this receipt split into — stamped on every row's note so
  // the dashboard ledger can say "part of a $X.XX split (N categories)" and
  // search can match the whole-receipt total.
  const splitCount = Object.values(groups).filter(a => a > 0).length;
  // Every item on the receipt, however it was categorized.
  const allItems = [...(state.autoItems || []), ...state.items.filter(i => i.category)];
  const itemsByCategory = buildCategoryItems([], allItems);

  const toLog = Object.keys(groups).filter(c => groups[c] > 0);
  // Fixed before the first save, so trying again can't log a category twice.
  state.uuids ||= Object.fromEntries(toLog.map(c => [c, generateUUID(groups[c])]));
  state.logged ||= {};
  await store.setJSON(key, state);

  const failed = [];
  for (const category of toLog) {
    const amount = groups[category];
    try {
      if (!state.logged[category]) {
        const result = await appendExpense({
          category, vendor: state.vendor, amount,
          txDate: state.txDate, sheetId, monthName,
          paymentMethod: state.paymentMethod || '', channel: ctx.channel,
          uuid: state.uuids[category],
        });
        state.logged[category] = result.uuid;
        await store.setJSON(key, state);
      }
      entries.push({ category, uuid: state.logged[category], sheetId, amount });

      // Key off the amount actually written (remainder already folded in), or
      // the dashboard reads back a key that was never used.
      const note = buildSplitNote(itemsByCategory[category] || [], {
        remainder: category === remainderCategory ? remainder : 0,
      });
      if (note) notes[txNoteKey(sheetId, category, state.vendor, amount)] = { ...note, splitId, receiptTotal: Number(state.totalAmount), splitCount };
    } catch (e) {
      failed.push(category);
      await reportError('BOT-005', e, { category });
    }
  }

  if (failed.length > 0) {
    // Keep the split: what didn't save is recorded nowhere else.
    state.amount = Math.round(failed.reduce((sum, c) => sum + groups[c], 0) * 100) / 100;
    state.touchedAt = new Date().toISOString();
    await store.setJSON(key, state);
    await setShown(store, userId, 'split', state.id);
    const list = (cats) => cats.map(c => `  ${c}: $${groups[c].toFixed(2)}`);
    return ctx.send([
      `⚠️ ${state.vendor}: $${state.amount.toFixed(2)} of $${Number(state.totalAmount).toFixed(2)} is NOT saved yet. [BOT-005]`,
      ...(entries.length ? ['', 'Saved:', ...list(entries.map(e => e.category))] : []),
      '', 'Not saved:', ...list(failed),
      '', `Tap YES to try ${entries.length ? 'just those ' : ''}again. I'll remind you if you leave it.`,
    ].join('\n'), kbSplitSummary(state.id));
  }

  // Teach item memory what this receipt decided, and leave the same note the
  // web split leaves — item list plus the splitId that lets a later category
  // move re-teach every item behind the transaction. Both are best-effort and
  // deliberately not awaited into the reply path: the expenses are already
  // written, and a lost lesson costs one tap next time.
  appendItemMemory(buildMemoryRows({ userId: memoryUserId(), vendor: state.vendor, items: allItems, splitId }))
    .catch(() => {});
  if (Object.keys(notes).length > 0) mergeTransactionNotes(notes).catch(() => {});

  // Move the receipt into the largest group's Drive folder (best-effort).
  if (state.driveFileId) {
    try {
      const top = entries.reduce((a, b) => (b.amount > a.amount ? b : a), entries[0]);
      const { folderId } = await buildFolderPath(state.year, state.month, top.category);
      await moveFile(state.driveFileId, folderId);
    } catch (e) {
      console.warn('bot-core: split Drive move failed (non-fatal)', e.message);
    }
  }

  await store.setJSON(`lastlog:${userId}`, {
    split: true,
    entries,
    vendor: state.vendor,
    amount: Math.round(Object.values(groups).reduce((s, a) => s + a, 0) * 100) / 100,
    sheetId, monthName, year: state.year, month: state.month,
    driveFileId: state.driveFileId || null,
    driveShareLink: state.driveShareLink || null,
    loggedAt: new Date().toISOString(),
    // Correction state for "✏️ Fix a category": the splitId ties a tap back to
    // these exact rows, allItems is the per-item breakdown, and remainder lets
    // a note rebuilt after a move re-add the Tax/fees line. txDate/paymentMethod
    // are needed if a move creates a brand-new category row.
    splitId,
    allItems,
    remainder,
    remainderCategory,
    receiptTotal: Number(state.totalAmount),
    txDate: state.txDate || null,
    paymentMethod: state.paymentMethod || '',
  });

  await store.delete(key);
  // Last, once a second YES has nothing left to log.
  const watchLine = await watchLoggedReceipt(ctx, {
    receipt: state.costco, driveFileId: state.driveFileId, splitId, entries, allItems,
  });
  console.log(`bot-core: split logged for ${userId} — ${state.vendor}, ${entries.length} categories`);

  const lines = [
    ...buildSplitResultLines({
      vendor: state.vendor, entries, allItems,
      remainder, remainderCategory,
    }),
    '',
    `View Sheet: ${sheetUrl(sheetId)}`,
    ...(watchLine ? ['', watchLine] : []),
    '',
    'UNDO to reverse the whole split',
  ];
  return ctx.send(lines.join('\n'), kbSplitFix(splitId));
}

/* ── Post-log item-level split correction ("✏️ Fix a category") ──────────────
 *
 * A split writes ONE aggregated row per category, not one row per item. So
 * correcting a single mis-filed item (the live case: dish-soap tablets a
 * confident LLM guess put in Grocery) is row-MATH, not a transaction move:
 * shift the item's amount off the source category row and onto the target,
 * rewrite both categories' item-list notes, and re-teach ItemMemory so the
 * item lands right on every future receipt. Correction state lives in
 * `lastlog:${userId}` — the same blob UNDO reads — so a correction and a later
 * UNDO stay consistent, and only the most-recent split is inline-correctable.
 */

/** Clamp a button label to a Telegram-friendly length. */
function truncateLabel(s, max = 48) {
  const str = String(s);
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

/**
 * The inline Fix buttons live on the end-of-split message, which can scroll far
 * up-thread. Only the most-recent split is correctable inline; once the user
 * logs anything else, lastlog no longer points here. Returns the log or null.
 */
function activeSplitLog(lastlog, splitId) {
  return lastlog && lastlog.split && lastlog.splitId === splitId ? lastlog : null;
}

const STALE_SPLIT_MSG =
  'That split is no longer the most recent one — fix it from the dashboard instead.';

/** "✏️ Fix a category" tapped → list the split's items as buttons. */
async function handleSplitFixStart(ctx, text) {
  const { store, userId } = ctx;
  const splitId = text.slice('SPLITFIX:'.length);
  const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
  const log = activeSplitLog(lastlog, splitId);
  if (!log) return ctx.send(STALE_SPLIT_MSG);

  const logged = new Set(log.entries.map(e => e.category));
  const items = (log.allItems || [])
    .map((it, idx) => ({ it, idx }))
    .filter(({ it }) => it && it.category && logged.has(it.category))
    .map(({ it, idx }) => ({
      idx,
      label: truncateLabel(`${it.name} ($${Number(it.amount).toFixed(2)} · ${it.category})`),
    }));
  if (items.length === 0) return ctx.send('No items to correct on this split.');

  return ctx.send('Which item went to the wrong category?', kbSplitFixItems(splitId, items));
}

/** An item was picked → show the category picker for it. */
async function handleSplitFixItem(ctx, text) {
  const { store, userId } = ctx;
  const m = text.match(/^SPLITFIXITEM:([^:]+):(\d+)$/);
  if (!m) return ctx.send('That selection did not parse — tap "✏️ Fix a category" again.');
  const splitId = m[1];
  const idx = Number(m[2]);
  const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
  const log = activeSplitLog(lastlog, splitId);
  if (!log) return ctx.send(STALE_SPLIT_MSG);
  const item = (log.allItems || [])[idx];
  if (!item) return ctx.send('That item is no longer available. Tap "✏️ Fix a category" again.');

  return ctx.send(
    `Move "${item.name}" ($${Number(item.amount).toFixed(2)}) — currently ${item.category} — to:`,
    kbSplitFixCategory(splitId, idx, CATEGORIES),
  );
}

/**
 * A new category was picked → move the item across the aggregated rows.
 *
 * Reconciliation invariant: shifting `amt` off the source and onto the target
 * is net-zero, so the sum of category rows still equals the receipt total. The
 * remainder-category row already carries the folded tax/fees, which makes the
 * subtraction self-correcting (its note keeps the Tax/fees line on rebuild).
 */
async function handleSplitFixCategory(ctx, text) {
  const { store, userId } = ctx;
  const m = text.match(/^SPLITFIXCAT:([^:]+):(\d+):(.+)$/);
  if (!m) return ctx.send('That choice did not parse — tap "✏️ Fix a category" again.');
  const splitId = m[1];
  const idx = Number(m[2]);
  const toCategory = m[3];
  if (!CATEGORIES.includes(toCategory)) {
    return ctx.send(`Unknown category. Choose from:\n${CATEGORIES.join(', ')}`);
  }

  const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
  const log = activeSplitLog(lastlog, splitId);
  if (!log) return ctx.send(STALE_SPLIT_MSG);

  const item = (log.allItems || [])[idx];
  if (!item) return ctx.send('That item is no longer available. Tap "✏️ Fix a category" again.');

  const from = item.category;
  if (from === toCategory) return ctx.send(`"${item.name}" is already in ${toCategory}.`);

  const { sheetId, vendor } = log;
  const amt = Math.round(Number(item.amount) * 100) / 100;

  const srcEntry = log.entries.find(e => e.category === from);
  let tgtEntry = log.entries.find(e => e.category === toCategory);
  if (!srcEntry) return ctx.send('Could not find the source category row — fix it from the dashboard. [BOT-012]');

  const oldSrcAmount = srcEntry.amount;
  const oldTgtAmount = tgtEntry ? tgtEntry.amount : null;
  const newSrcAmount = Math.round((srcEntry.amount - amt) * 100) / 100;

  // ── Mutate the sheet rows (the only step that can fail the correction) ──
  // Add to the target before taking from the source, so a failure in between
  // never leaves the item in neither row.
  const sourceDeleted = newSrcAmount <= 0.005;   // the item was the whole source category
  let undoTarget = null;
  try {
    if (tgtEntry) {
      const { uuid } = tgtEntry;
      const newTgtAmount = Math.round((oldTgtAmount + amt) * 100) / 100;
      await updateExpenseAmountByUUID({ category: toCategory, uuid, sheetId, amount: newTgtAmount });
      undoTarget = () => updateExpenseAmountByUUID({ category: toCategory, uuid, sheetId, amount: oldTgtAmount });
      tgtEntry.amount = newTgtAmount;
    } else {
      // Target category had no row in this split — create one.
      const res = await appendExpense({
        category: toCategory, vendor, amount: amt,
        txDate: log.txDate, sheetId, monthName: log.monthName,
        paymentMethod: log.paymentMethod || '', channel: ctx.channel,
      });
      undoTarget = () => deleteExpenseByUUID({ category: toCategory, uuid: res.uuid, sheetId });
      tgtEntry = { category: toCategory, uuid: res.uuid, sheetId, amount: amt };
      log.entries.push(tgtEntry);
    }

    if (sourceDeleted) await deleteExpenseByUUID({ category: from, uuid: srcEntry.uuid, sheetId });
    else await updateExpenseAmountByUUID({ category: from, uuid: srcEntry.uuid, sheetId, amount: newSrcAmount });
  } catch (e) {
    await reportError('BOT-012', e, { flow: 'split-fix', from, to: toCategory });
    let undone = true;
    if (undoTarget) await undoTarget().catch(() => { undone = false; });
    return ctx.send(undone
      ? 'Could not move that item on the sheet. Try again or use the dashboard. [BOT-012]'
      : `Added ${item.name} to ${toCategory}, but couldn't take it out of ${from}. Lower the ${from} entry by $${amt.toFixed(2)} in the dashboard. [BOT-012]`);
  }

  // ── Update in-memory state ──────────────────────────────────────────────
  item.category = toCategory;
  // Once corrected it's user-confirmed, so it loses the "auto-sorted" ⚠️ flag.
  item.source = 'corrected';
  if (sourceDeleted) {
    log.entries = log.entries.filter(e => e.uuid !== srcEntry.uuid);
  } else {
    srcEntry.amount = newSrcAmount;
  }

  // ── Rebuild the two touched categories' notes, keyed on their new amounts ─
  const splitCount = log.entries.length;
  const byCat = buildCategoryItems([], (log.allItems || []).filter(i => i.category));
  const notes = {};
  // Delete the stale amount-keyed notes (mergeTransactionNotes treats null as
  // delete), or they orphan in the 50k settings cell.
  notes[txNoteKey(sheetId, from, vendor, oldSrcAmount)] = null;
  if (oldTgtAmount != null) notes[txNoteKey(sheetId, toCategory, vendor, oldTgtAmount)] = null;
  for (const e of log.entries) {
    if (e.category !== from && e.category !== toCategory) continue;
    const note = buildSplitNote(byCat[e.category] || [], {
      remainder: e.category === log.remainderCategory ? log.remainder : 0,
    });
    if (note) {
      notes[txNoteKey(sheetId, e.category, vendor, e.amount)] = {
        ...note, splitId, receiptTotal: log.receiptTotal, splitCount,
      };
    }
  }
  if (Object.keys(notes).length > 0) await mergeTransactionNotes(notes);

  // Re-teach: this item now belongs to toCategory. Recency-wins overrides the
  // earlier lesson; same splitId keeps a later whole-split move consistent.
  // Best-effort — a failed lesson must never undo the sheet move just made.
  appendItemMemory(buildMemoryRows({
    userId: memoryUserId(), vendor,
    items: [{ name: item.name, category: toCategory, ...(item.code ? { code: item.code } : {}) }],
    splitId,
  })).catch(() => {});

  // Persist corrected state so UNDO removes the CORRECTED rows and a second
  // correction starts from the new amounts.
  log.amount = Math.round(log.entries.reduce((s, e) => s + e.amount, 0) * 100) / 100;
  await store.setJSON(`lastlog:${userId}`, log);
  await followSplitFix({ splitId, entries: log.entries, item });
  console.log(`bot-core: split-fix ${item.name} ${from}→${toCategory} ($${amt}) for ${userId}`);

  const lines = [
    `✅ Moved ${item.name} → ${toCategory}. I'll remember that for next time.`,
    '',
    ...buildSplitResultLines({
      vendor, entries: log.entries, allItems: log.allItems,
      remainder: log.remainder, remainderCategory: log.remainderCategory,
    }),
    '',
    'UNDO to reverse the whole split',
  ];
  return ctx.send(lines.join('\n'), kbSplitFix(splitId));
}

/** SKIP a wallet-triggered split — log the original charge as one expense. */
async function handleSplitSkip(ctx, key) {
  const { store, userId } = ctx;
  const pending = await store.get(key, { type: 'json' });
  if (!pending) return ctx.send('Nothing to skip.');

  const monthName = `${pending.month} ${pending.year}`;
  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch (e) {
    await reportError('SHT-002', e, { flow: 'split-skip' });
    return ctx.send(`Couldn't open the sheet for ${monthName}, so ${pending.vendor} is still waiting. Tap SKIP again later. [SHT-002]`);
  }

  const category = pending.category || 'Misc';
  let result;
  try {
    const uuid = await reserveUuid(store, key, pending, pending.amount);
    result = await appendExpense({
      category, vendor: pending.vendor, amount: pending.amount,
      txDate: pending.txDate, sheetId, monthName,
      paymentMethod: pending.paymentMethod || '', channel: ctx.channel, uuid,
    });
  } catch (e) {
    await reportError('SHT-009', e, { flow: 'split-skip' });
    return ctx.send('Failed to log. Try again or use the dashboard. [SHT-009]');
  }

  await store.setJSON(`lastlog:${userId}`, {
    uuid: result.uuid, category, vendor: pending.vendor, amount: pending.amount,
    txDate: pending.txDate, paymentMethod: pending.paymentMethod || '',
    sheetId, monthName, year: pending.year, month: pending.month,
    driveFileId: null, loggedAt: new Date().toISOString(),
  });
  await store.delete(key);
  console.log(`bot-core: split skipped — logged single ${pending.vendor} $${pending.amount} → ${category}`);

  return ctx.send(`✅ Logged ${pending.vendor} $${Number(pending.amount).toFixed(2)} as ${category} (not split).\n\nUNDO to reverse.`);
}

function buildSplitSummary(state) {
  const groups = state.groups || {};
  const lines = [`🧾 ${state.vendor} — split summary:`, ''];
  for (const [c, amt] of Object.entries(groups)) {
    lines.push(`  ${c}: $${Number(amt).toFixed(2)}`);
  }
  const sum = Math.round(Object.values(groups).reduce((s, a) => s + a, 0) * 100) / 100;
  lines.push('', `Items total: $${sum.toFixed(2)} · Charged: $${Number(state.totalAmount).toFixed(2)}`);
  if (Math.abs(Number(state.totalAmount) - sum) >= 0.01) {
    lines.push('(tax/fees will be added to the largest category)');
  }
  lines.push('', 'Reply YES to log all, or CANCEL.');
  return lines.join('\n');
}

/* ── Helpers: currency + prompts ─────────────────────────────────────────── */

/**
 * Await an in-flight Drive upload and patch its ids onto an already-stored
 * blob.
 *
 * Called AFTER the confirm prompt has been sent, so the user never waits on
 * Drive I/O they don't need yet — but still awaited before the handler
 * returns, because Cloud Functions does not guarantee execution once the
 * response is flushed.
 *
 * If the blob is gone the user confirmed or cancelled inside the upload
 * window; there is nothing left to attach, and the expense simply carries no
 * Drive link. That race is narrow (the upload starts well before the prompt is
 * sent, and a reply needs a human plus a round-trip) and costs a receipt image,
 * not an expense.
 */
/**
 * Look for an already-logged transaction matching this receipt.
 *
 * Reads History once rather than scanning category tabs: History carries
 * vendor/amount/date/category for every tab in a single request, so a wallet
 * charge filed under Misc is found even though this receipt is headed for
 * Grocery. Cross-tab is the entire point — the duplicate this exists to catch
 * is "the wallet logged it instantly, then I photographed the receipt".
 *
 * Never throws. A failing duplicate check must not stop someone logging an
 * expense; the worst case is the duplicate the review half then picks up.
 */
async function findExistingDuplicates(monthName, data) {
  try {
    const sheetId = await getCurrentMonthSheetId(monthName);
    const recent  = await getRecentExpenses(sheetId, 100);
    return findDuplicates(
      recent.map(e => ({
        vendor: e.vendor,
        amount: e.amount,
        // txDate is the real purchase date; timestamp is when it was logged,
        // which is the best available stand-in for older rows without one.
        date: e.txDate || e.timestamp,
        category: e.category,
      })),
      { vendor: data.store_name, amount: data.total_amount, date: data.purchase_date }
    );
  } catch (e) {
    console.warn('bot-core: duplicate check failed (non-fatal)', e.message);
    return [];
  }
}

/** One line per already-logged match, shown above the confirm prompt. */
function buildDuplicateWarning(dups) {
  const lines = [`⚠️ Possible duplicate — already logged:`];
  for (const d of dups.slice(0, 3)) {
    const when = d.date ? ` on ${String(d.date).slice(0, 10)}` : '';
    lines.push(`• ${d.vendor} · $${Number(d.amount).toFixed(2)}${when} (${d.category || 'Misc'})`);
  }
  if (dups.length > 3) lines.push(`• …and ${dups.length - 3} more`);
  return lines.join('\n');
}

async function attachDriveResult(store, key, drivePromise) {
  const driveResult = await drivePromise;
  if (!driveResult) return;
  const blob = await store.get(key, { type: 'json' }).catch(() => null);
  if (!blob) return;
  blob.driveFileId    = driveResult.fileId    || null;
  blob.driveFolderId  = driveResult.folderId  || null;
  blob.driveShareLink = driveResult.shareLink || null;
  await store.setJSON(key, blob);
}

/** Still in another currency: its amounts must not be read as dollars. */
const isForeign = (data) => Boolean(data?.currency) && data.currency !== 'USD';

const totalLine = (e, suffix = '') => (isForeign(e)
  ? `Total: ${e.total_amount ?? '?'} ${e.currency} (couldn't convert to dollars)`
  : `Total: $${e.total_amount ?? '?'}${suffix}`);

const FOREIGN_HINT = 'Send the dollar total like "amount: 52.10", or reply YES to try converting again.';

/** YES on a receipt that never got converted: try again, and show the result before saving. */
async function retryConversion(ctx, key, pending) {
  const info = await maybeConvertCurrency(pending.extraction);
  if (!info) {
    const { total_amount: amount, currency } = pending.extraction;
    return ctx.send(`Still can't convert ${amount} ${currency} to dollars, so it isn't logged. ${FOREIGN_HINT}`, kbForPending(pending));
  }
  pending.conversionInfo = info;
  await ctx.store.setJSON(key, pending);
  return await renderPendingConfirm(ctx, pending);
}

async function maybeConvertCurrency(data) {
  if (!isForeign(data)) return null;
  if (typeof data.total_amount !== 'number' || data.total_amount <= 0) return null;
  try {
    const info = await convertToUSD(data.total_amount, data.currency);
    data.total_amount = info.amount;
    // The lines too, or a split would log them as if they were dollars.
    const usd = (n) => (typeof n === 'number' ? Math.round((n / info.rate) * 100) / 100 : n);
    for (const list of [data.items, data.discounts]) {
      if (Array.isArray(list)) for (const line of list) if (line) line.amount = usd(line.amount);
    }
    if (Array.isArray(data.multi_buys)) for (const m of data.multi_buys) m.unit_price = usd(m.unit_price);
    data.tax_amount = usd(data.tax_amount);
    // R2: mark as converted so a second call on the same object is a no-op
    // (the original currency is preserved in the returned conversionInfo).
    data.currency = 'USD';
    return info;
  } catch (e) {
    console.warn('bot-core: currency conversion failed', e.message);
    return null;
  }
}

function buildConfirmPrompt(data, conversionInfo, batchInfo) {
  const header = batchInfo ? `Transaction ${batchInfo.index}/${batchInfo.total}:\n` : '';
  const lines = [
    `${header}Transaction found:`,
    `Store: ${data.store_name || 'Unknown'}`,
    `Date: ${data.purchase_date || 'Unknown'}`,
    `Category: ${data.reward_category || 'Misc'}`,
    totalLine(data),
  ];
  if (data.payment_method) lines.push(`Card: ${data.payment_method}`);
  if (data.payment_method === 'Chase Sapphire Reserve' &&
      (data.reward_category === 'Travel' || data.reward_category === 'Holiday')) {
    const bm = data.booking_method || '';
    lines.push(`Booking: ${bm === 'direct' ? 'Direct (4x UR)' : 'Chase Travel portal (8x UR)'}`);
  }
  if (conversionInfo) {
    lines.push(`(Converted from ${conversionInfo.originalCurrency} ${conversionInfo.original} · rate ${conversionInfo.rate.toFixed(4)})`);
  }
  const DINING_CATS = new Set(['Eating Out', 'Thakkali']);
  const tipHint = DINING_CATS.has(data.reward_category) ? ', or "tip: 5.00" to add tip' : '';
  lines.push('', isForeign(data) ? FOREIGN_HINT : 'Reply YES to log, or CANCEL', `Edit: "category: Travel", "amount: 52.10", "card: Chase", "booking: direct"${tipHint}`);
  return lines.join('\n');
}

function buildTransferPrompt(data, conversionInfo) {
  const lines = [
    `Transfer detected: ${isForeign(data) ? `${data.total_amount} ${data.currency}` : `$${data.total_amount}`} to ${data.store_name || 'Unknown'}`,
  ];
  if (conversionInfo) {
    lines.push(`(Converted from ${conversionInfo.originalCurrency} ${conversionInfo.original} · rate ${conversionInfo.rate.toFixed(4)})`);
  }
  lines.push('', 'What category?', CATEGORIES.join(', '), '', '(or CANCEL)');
  return lines.join('\n');
}

/* ── SET SALARY handler ──────────────────────────────────────────────────── */

async function handleSetSalary(ctx, amountStr) {
  const { store, userId } = ctx;
  const amount = parseFloat(amountStr.replace(/,/g, ''));
  if (isNaN(amount) || amount <= 0) {
    return ctx.send("Invalid amount. Use: SET SALARY 5500");
  }

  const monthName = currentMonthName();
  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch {
    return ctx.send(`No sheet found for ${monthName}. Create the month first.`);
  }

  const totals = await getTotals(sheetId);

  if (totals.salary && totals.salary > 0) {
    await store.setJSON(`salary_pending:${userId}`, {
      amount, sheetId, monthName,
      currentSalary: totals.salary,
      createdAt: new Date().toISOString(),
    });
    await setShown(store, userId, 'settings');
    return ctx.send(
      `Salary is currently $${totals.salary} for ${monthName}.\nUpdate to $${amount}? Reply YES to confirm or CANCEL.`,
      kbYesCancel()
    );
  }

  try {
    await writeSalaryAmount(sheetId, amount);
  } catch (e) {
    await reportError('SHT-006', e, { flow: 'salary' });
    return ctx.send('Failed to set salary. Try again or use the dashboard. [SHT-006]');
  }
  console.log(`bot-core: salary set to ${amount} for ${monthName} by ${userId}`);
  return ctx.send(`✅ Salary set to $${amount} for ${monthName}.`);
}

/* ── SET BUDGET handler ──────────────────────────────────────────────────── */

async function handleSetBudget(ctx, categoryInput, amountStr) {
  const { store, userId } = ctx;
  const amount = parseFloat(amountStr.replace(/,/g, ''));
  if (isNaN(amount) || amount <= 0) {
    return ctx.send("Invalid amount. Use: SET BUDGET Grocery 400");
  }

  const monthName = currentMonthName();
  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch {
    return ctx.send(`No sheet found for ${monthName}. Create the month first.`);
  }

  const totals = await getTotals(sheetId);
  const matchedCat = totals.categories.find(
    c => c.name.toLowerCase() === categoryInput.toLowerCase()
  );

  if (!matchedCat) {
    const names = totals.categories.map(c => c.name).join(', ');
    return ctx.send(`Unknown category "${categoryInput}".\nAvailable: ${names}`);
  }

  if (matchedCat.budget > 0) {
    await store.setJSON(`budget_pending:${userId}`, {
      category: matchedCat.name, amount, sheetId, monthName,
      currentBudget: matchedCat.budget,
      createdAt: new Date().toISOString(),
    });
    await setShown(store, userId, 'settings');
    return ctx.send(
      `${matchedCat.name} budget is currently $${matchedCat.budget} for ${monthName}.\nUpdate to $${amount}? Reply YES to confirm or CANCEL.`,
      kbYesCancel()
    );
  }

  try {
    await writeBudgetAmount(sheetId, matchedCat.name, amount);
  } catch (e) {
    await reportError('SHT-001', e, { flow: 'budget' });
    return ctx.send('Failed to set budget. Try again or use the dashboard. [SHT-001]');
  }
  console.log(`bot-core: ${matchedCat.name} budget set to ${amount} for ${monthName} by ${userId}`);
  return ctx.send(`✅ ${matchedCat.name} budget set to $${amount} for ${monthName}.`);
}

/* ── ADD CATEGORY handler ────────────────────────────────────────────────── */

async function handleAddCategory(ctx, nameInput, budgetStr, type) {
  const { userId } = ctx;
  const budget = parseFloat(budgetStr.replace(/,/g, ''));
  if (isNaN(budget) || budget < 0) {
    return ctx.send("Invalid budget. Use: ADD CATEGORY Subscriptions 80 Want");
  }

  const name = nameInput.replace(/[*?:\\/[\]]/g, '').trim();
  if (!name || name.length > 80) {
    return ctx.send("Category name is invalid or too long (max 80 chars).");
  }

  const monthName = currentMonthName();
  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch {
    return ctx.send(`No sheet found for ${monthName}. Create the month first.`);
  }

  try {
    await addCategory(sheetId, { name, budget, type });
  } catch (e) {
    if (e.message.includes('already exists')) {
      return ctx.send(`Category "${name}" already exists.`);
    }
    if (e.message.includes('full')) {
      return ctx.send('Totals sheet is full (max 20 categories). Remove one first.');
    }
    await reportError('SHT-007', e, { flow: 'add-category' });
    return ctx.send('Failed to add category. Try again or use the dashboard. [SHT-007]');
  }

  const typeLabel = { need: 'Need', want: 'Want', saving: 'Saving' }[type] || 'Want';
  console.log(`bot-core: category "${name}" added ($${budget} ${typeLabel}) for ${monthName} by ${userId}`);
  return ctx.send(
    `✅ Category "${name}" added for ${monthName}.\nBudget: $${budget} · Type: ${typeLabel}\n\nYou can now log expenses: "${name} 25.50 ${name}"`
  );
}

/* ── GUIDE message ───────────────────────────────────────────────────────── */

function buildGuideMessage() {
  return [
    'BUDGET BOT GUIDE',
    '',
    'LOG EXPENSES',
    '• Send receipt photo or screenshot',
    '• Paste bank/wallet SMS text',
    '• Manual: "Walmart 45.23 Grocery"',
    '• Edit pending: "category: Travel" or "amount: 52.10"',
    '• Confirm: YES · Cancel: CANCEL',
    '',
    'MULTIPLE TRANSACTIONS (one screenshot)',
    '• Each is confirmed in turn: 1/5, 2/5…',
    '• SKIP drops just that one, the rest carry on',
    '• CANCEL on a queued item also means skip',
    '• CANCEL ALL abandons the whole queue',
    '',
    'CHARGES WAITING ON YOU',
    '• "Don\'t log this" drops just that charge',
    '• CANCEL leaves waiting charges alone',
    '• CANCEL ALL lists them and asks before dropping them',
    '',
    'BUDGET MANAGEMENT',
    '• SET SALARY 5500',
    '• SET BUDGET Grocery 400',
    '• ADD CATEGORY Subscriptions 80 Want',
    '',
    'NEW MONTH',
    '• NEW MONTH June 2026',
    '  (wizard: salary > budgets > create)',
    '',
    'DELETE (3-step security)',
    '• DELETE — list recent expenses',
    '• DELETE last · DELETE #3',
    '  > CONFIRM DELETE > type amount',
    '',
    'AFTER LOGGING',
    '• UNDO — reverse last entry (10 min)',
    '• ATTACH — add receipt photo to last entry',
    '',
    'COSTCO PRICE DROPS',
    '• COSTCO — items being watched',
    '• Starts by itself when you log a Costco receipt',
    '• COSTCO HELP — everything else',
    '',
    'QUERIES',
    '• ? budget — all categories',
    '• ? Grocery — single category',
    '• ? top — top spending',
    '• "how much on grocery?"',
    '',
    'Categories: Grocery, Misc, Eating Out, Travel, Entertainment, Thakkali, Investment, Car Payments, Utilities, Rent, Health, Furniture, Holiday, Wi-Fi',
  ].join('\n');
}

/* ── DELETE handler (3-layer security) ───────────────────────────────────── */

/**
 * Short date for the DELETE list. Two rows with the same vendor AND amount are
 * otherwise indistinguishable in the numbered list, so the date is what makes
 * `DELETE #2` a deliberate choice instead of a guess. Prefers the real
 * transaction date; falls back to the History log timestamp for legacy 8-col
 * bot rows that predate the TxDate column. Returns '' when neither parses, so
 * callers can omit the segment rather than print "Invalid Date".
 */
export function shortDate(expense) {
  const raw = expense?.txDate || expense?.timestamp || '';
  if (!raw) return '';
  const ms = Date.parse(typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())
    ? `${raw.trim()}T00:00:00Z`
    : raw);
  if (Number.isNaN(ms)) return '';
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

async function handleDelete(ctx, target) {
  const { store, userId } = ctx;
  const monthName = currentMonthName();
  let sheetId;
  try {
    sheetId = await getCurrentMonthSheetId(monthName);
  } catch {
    return ctx.send(`No sheet found for ${monthName}.`);
  }

  if (target === 'list') {
    const expenses = await getRecentExpenses(sheetId, 5);
    if (expenses.length === 0) {
      return ctx.send('No recent expenses to delete.');
    }
    const lines = ['Recent expenses:'];
    expenses.forEach((e, i) => {
      const when = shortDate(e);
      lines.push(`#${i + 1} ${e.vendor} · $${Number(e.amount).toFixed(2)}${when ? ` · ${when}` : ''} (${e.category})`);
    });
    lines.push('', 'Reply DELETE #N or DELETE last.');
    return ctx.send(lines.join('\n'));
  }

  let expense;
  let targetSheetId = sheetId;

  if (target === 'last') {
    const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
    if (lastlog && lastlog.uuid) {
      expense = { category: lastlog.category, vendor: lastlog.vendor, amount: lastlog.amount, uuid: lastlog.uuid };
      targetSheetId = lastlog.sheetId || sheetId;
    } else {
      const expenses = await getRecentExpenses(sheetId, 1);
      if (expenses.length === 0) {
        return ctx.send('No recent expenses to delete.');
      }
      expense = expenses[0];
    }
  } else {
    const idx = parseInt(target) - 1;
    const expenses = await getRecentExpenses(sheetId, 10);
    if (idx < 0 || idx >= expenses.length) {
      return ctx.send(`No expense at #${parseInt(target)}. Send DELETE to see the list.`);
    }
    expense = expenses[idx];
  }

  if (!expense.uuid) {
    return ctx.send('Cannot delete this entry (no tracking ID). Use the dashboard instead. [BOT-004]');
  }

  await store.setJSON(`delete_pending:${userId}`, {
    stage: 1,
    target: { category: expense.category, vendor: expense.vendor, amount: expense.amount, uuid: expense.uuid },
    sheetId: targetSheetId,
    monthName,
    expires: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });

  const displayAmt = Number(expense.amount).toFixed(2);
  // Repeat the date here too: this is the last screen before a destructive,
  // irreversible write, and it's where picking the wrong duplicate gets caught.
  const when = shortDate(expense);
  return ctx.send(
    `⚠️ Delete this expense?\n\n${expense.vendor} · $${displayAmt}${when ? `\nDate: ${when}` : ''}\nCategory: ${expense.category}\n\nType CONFIRM DELETE to proceed, or CANCEL.`,
    kbConfirmDelete()
  );
}

async function handleDeletePending(ctx, text, pending) {
  const { store, userId } = ctx;
  const normalized = text.trim().toUpperCase();
  const key = `delete_pending:${userId}`;

  if (pending.stage === 1) {
    if (normalized !== 'CONFIRM DELETE') {
      return ctx.send('Type CONFIRM DELETE to proceed, or CANCEL.');
    }
    pending.stage = 2;
    await store.setJSON(key, pending);
    const fmtAmt = Number(pending.target.amount).toFixed(2);
    return ctx.send(
      `Final verification: type the exact amount ($${fmtAmt}) to delete.`
    );
  }

  if (pending.stage === 2) {
    const input = parseFloat(text.trim().replace(/[\$,]/g, ''));
    const expected = Math.round(pending.target.amount * 100) / 100;
    const actual = Math.round(input * 100) / 100;
    if (isNaN(actual) || actual !== expected) {
      const expectAmt = Number(pending.target.amount).toFixed(2);
      return ctx.send(
        `Amount doesn't match. Type exactly $${expectAmt} to confirm, or CANCEL.`
      );
    }

    try {
      await deleteExpenseByUUID({
        category: pending.target.category,
        uuid: pending.target.uuid,
        sheetId: pending.sheetId,
      });
    } catch (e) {
      await reportError('BOT-003', e, { userId });
      await store.delete(key);
      return ctx.send('Failed to delete. The entry may have been modified. Check the dashboard. [BOT-003]');
    }

    const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
    if (lastlog && lastlog.uuid === pending.target.uuid) {
      await store.delete(`lastlog:${userId}`);
    }

    await store.delete(key);
    const delAmt = Number(pending.target.amount).toFixed(2);
    console.log(`bot-core: DELETE — ${pending.target.vendor} $${delAmt} (${pending.target.category}) by ${userId}`);
    return ctx.send(
      `✅ Deleted: ${pending.target.vendor} · $${delAmt} (${pending.target.category})`
    );
  }

  await store.delete(key);
  return ctx.send('Delete expired. Try DELETE again.');
}

/* ── NEW MONTH handler ───────────────────────────────────────────────────── */

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function parseMonthName(input) {
  const parts = input.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const month = MONTH_NAMES.find(m => m.toLowerCase() === parts[0].toLowerCase());
  const year = parseInt(parts[1]);
  if (!month || isNaN(year) || year < 2020 || year > 2099) return null;
  return `${month} ${year}`;
}

async function handleNewMonth(ctx, monthInput) {
  const { store, userId } = ctx;
  const monthName = parseMonthName(monthInput);
  if (!monthName) {
    return ctx.send('Invalid month format. Use: NEW MONTH June 2026');
  }

  const exists = await checkMonthExists(monthName);
  if (exists) {
    return ctx.send(`${monthName} already exists. Use SET SALARY or SET BUDGET to edit it.`);
  }

  let prevData = null;
  try { prevData = await getLatestMonthData(); } catch { /* first month */ }

  let settings = {};
  try { settings = await getUserSettings(); } catch { /* no settings */ }

  const wizard = {
    monthName,
    stage: 1,
    salary: null,
    budgetChanges: {},
    prevSalary: prevData?.salary || 0,
    prevBudgets: prevData?.budgets || [],
    recurringExpenses: settings.recurringExpenses || [],
    customCategories: settings.customCategories || [],
    expires: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };

  await store.setJSON(`new_month_wizard:${userId}`, wizard);

  const salaryLine = prevData?.salary
    ? `Previous salary: $${prevData.salary}`
    : 'No previous salary found';

  return ctx.send(
    `Creating ${monthName}.\n\n${salaryLine}\nEnter salary amount, or SAME to keep it.\n(CANCEL to abort)`
  );
}

async function handleNewMonthWizard(ctx, text, wizard) {
  const { store, userId } = ctx;
  const normalized = text.trim().toUpperCase();
  const key = `new_month_wizard:${userId}`;

  if (wizard.stage === 1) {
    if (normalized === 'SAME') {
      wizard.salary = wizard.prevSalary;
    } else {
      const amount = parseFloat(text.trim().replace(/[\$,]/g, ''));
      if (isNaN(amount) || amount <= 0) {
        return ctx.send('Enter a salary amount (e.g. 5500) or SAME.');
      }
      wizard.salary = amount;
    }

    wizard.stage = 2;
    await store.setJSON(key, wizard);

    if (wizard.prevBudgets.length === 0) {
      wizard.stage = 3;
      await store.setJSON(key, wizard);
      return ctx.send(buildNewMonthSummary(wizard), kbYesCancel());
    }

    const lines = [`Salary: $${wizard.salary}\n`, 'Budgets:'];
    for (const cat of wizard.prevBudgets) {
      lines.push(`  ${cat.name}: $${cat.budget}`);
    }
    lines.push('', 'Send "CategoryName Amount" to change, SAME to keep all, or DONE when finished.');
    return ctx.send(lines.join('\n'));
  }

  if (wizard.stage === 2) {
    if (normalized === 'SAME' || normalized === 'DONE') {
      for (const cat of wizard.prevBudgets) {
        if (wizard.budgetChanges[cat.name] == null) {
          wizard.budgetChanges[cat.name] = cat.budget;
        }
      }
      wizard.stage = 3;
      await store.setJSON(key, wizard);
      return ctx.send(buildNewMonthSummary(wizard), kbYesCancel());
    }

    const budgetEdit = text.trim().match(/^(.+?)\s+\$?([\d,]+(?:\.\d{1,2})?)$/);
    if (budgetEdit) {
      const catName = budgetEdit[1].trim();
      const amount = parseFloat(budgetEdit[2].replace(/,/g, ''));
      const matched = wizard.prevBudgets.find(c => c.name.toLowerCase() === catName.toLowerCase());

      if (!matched) {
        const names = wizard.prevBudgets.map(c => c.name).join(', ');
        return ctx.send(`Unknown category "${catName}".\nAvailable: ${names}`);
      }

      if (isNaN(amount) || amount < 0) {
        return ctx.send('Invalid amount. Use: CategoryName Amount (e.g. Grocery 500)');
      }

      wizard.budgetChanges[matched.name] = amount;
      await store.setJSON(key, wizard);

      return ctx.send(`${matched.name} → $${amount}\nMore changes, SAME for remaining, or DONE to finish.`);
    }

    return ctx.send('Send "CategoryName Amount" to change, SAME to keep all, or DONE when finished.');
  }

  if (wizard.stage === 3) {
    if (normalized !== 'YES') {
      return ctx.send('Reply YES to create, or CANCEL to abort.');
    }

    let result;
    try {
      result = await createMonth({
        monthName: wizard.monthName,
        salary: wizard.salary,
        budgetChanges: wizard.budgetChanges,
      });
    } catch (e) {
      await reportError('SHT-002', e, { flow: 'create-month' });
      await store.delete(key);
      return ctx.send(`Failed to create ${wizard.monthName}. Try again or use the dashboard. [SHT-002]`);
    }

    wizard.createdSheetId = result.sheetId;

    if (wizard.recurringExpenses.length > 0) {
      wizard.stage = 4;
      await store.setJSON(key, wizard);

      const lines = [`✅ ${wizard.monthName} created!\n`, 'Recurring expenses:'];
      for (const exp of wizard.recurringExpenses) {
        lines.push(`  ${exp.vendor} · $${exp.amount} (${exp.category})`);
      }
      lines.push('', 'Log them all? Reply YES or SKIP.');
      return ctx.send(lines.join('\n'), kbYesSkip());
    }

    await store.delete(key);
    console.log(`bot-core: NEW MONTH ${wizard.monthName} created by ${userId}`);
    return ctx.send(`✅ ${wizard.monthName} created!\nSalary: $${wizard.salary}\nSheet is ready to use.`);
  }

  if (wizard.stage === 4) {
    if (normalized === 'YES') {
      let logged = 0;
      for (const exp of wizard.recurringExpenses) {
        try {
          await appendExpense({
            category: exp.category,
            vendor: exp.vendor,
            amount: exp.amount,
            sheetId: wizard.createdSheetId,
            monthName: wizard.monthName,
            channel: ctx.channel,
            action: RECURRING_ACTION,
          });
          logged++;
        } catch (e) {
          console.warn(`bot-core: recurring "${exp.vendor}" failed:`, e.message);
        }
      }
      await store.delete(key);
      console.log(`bot-core: NEW MONTH ${wizard.monthName} created with ${logged} recurring by ${userId}`);
      return ctx.send(`✅ ${wizard.monthName} ready!\n${logged} recurring expense${logged !== 1 ? 's' : ''} logged.`);
    }

    if (normalized === 'SKIP') {
      await store.delete(key);
      console.log(`bot-core: NEW MONTH ${wizard.monthName} created (recurring skipped) by ${userId}`);
      return ctx.send(`✅ ${wizard.monthName} created!\nRecurring expenses skipped.`);
    }

    return ctx.send('Reply YES to log recurring expenses, or SKIP.');
  }

  await store.delete(key);
  return ctx.send('Wizard expired. Try NEW MONTH again.');
}

function buildNewMonthSummary(wizard) {
  const lines = [`New month: ${wizard.monthName}\n`, `Salary: $${wizard.salary}`, '', 'Budgets:'];
  for (const cat of wizard.prevBudgets) {
    const amt = wizard.budgetChanges[cat.name] ?? cat.budget;
    const changed = wizard.budgetChanges[cat.name] != null && wizard.budgetChanges[cat.name] !== cat.budget;
    lines.push(`  ${cat.name}: $${amt}${changed ? ' ←' : ''}`);
  }
  if (wizard.recurringExpenses.length > 0) {
    lines.push('', `${wizard.recurringExpenses.length} recurring expense(s) will be asked after creation.`);
  }
  lines.push('', 'Reply YES to create, or CANCEL.');
  return lines.join('\n');
}

/* ── Utilities ───────────────────────────────────────────────────────────── */

function looksLikeTransactionText(text) {
  const trimmed = (text || '').trim();
  if (trimmed.length < 15) return false;
  return /[\$₹€£¥]|\b(usd|inr|eur|gbp|aed|jpy|cad|aud)\b|\d+\.\d{2}/i.test(trimmed);
}

/* ══════════════════════════════════════════════════════════════════════════════
   Typed expense commands: "Add walgreen $53.11"

   These used to be swallowed by looksLikeTransactionText (≥15 chars containing a
   "$"), which routed them to the *bank-SMS* extractor — the wrong model for a
   plain instruction, and a Gemini→Gemini→Claude chain for something a regex can
   read. Handled here instead, ahead of that check.
   ══════════════════════════════════════════════════════════════════════════════ */

/** Imperative openers people actually use to log something. */
const EXPENSE_VERB = /^(add|log|spent|spend|paid|pay|bought|buy|got|grabbed|expense)\b/i;

/**
 * Markers that mean "this is a bank/payment notification", not a command.
 * Their presence hands the message back to the SMS extractor, which understands
 * transfers, embedded dates and card fragments that this parser deliberately
 * does not.
 */
const SMS_MARKER = /\b(debited|credited|a\/c|acct|account|txn|transaction|ref\s*no|available\s+bal|avl\s+bal|balance|ending\s+in|was\s+(charged|used)|xx+\d{2,})\b/i;

/** Words that glue a command together but are never part of the vendor name. */
const FILLER = /^(add|log|spent|spend|paid|pay|bought|buy|got|grabbed|expense|at|on|for|in|to|from|of|the|a|an|my|me|i|dollars?|bucks?|usd|please|pls)$/i;

/**
 * Pull an amount out of a command. Prefers a currency-marked figure ("$53.11",
 * "53.11 dollars") over a bare number so "add 2 coffees $9" reads as $9, not $2.
 * Returns { amount, span } where span is the matched text, or null.
 */
function extractCommandAmount(text) {
  const currency = text.match(/\$\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:dollars?|bucks?|usd)\b/i);
  if (currency) {
    const value = parseFloat(currency[1] ?? currency[2]);
    if (!isNaN(value) && value > 0) return { amount: value, span: currency[0] };
  }
  // Bare number — skip anything that looks like part of a date (2026-08-04, 8/4).
  const bare = text.match(/(?<![\d/-])(\d+(?:\.\d{1,2})?)(?![\d/-])/);
  if (bare) {
    const value = parseFloat(bare[1]);
    if (!isNaN(value) && value > 0) return { amount: value, span: bare[0] };
  }
  return null;
}

/** "today" / "yesterday" → YYYY-MM-DD. Anything richer is left to the agent. */
function extractCommandDate(text) {
  if (/\byesterday\b/i.test(text)) {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return { date: todayISO(d), span: text.match(/\byesterday\b/i)[0] };
  }
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return { date: iso[1], span: iso[0] };
  if (/\btoday\b/i.test(text)) {
    return { date: todayISO(), span: text.match(/\btoday\b/i)[0] };
  }
  return null;
}

/**
 * The existing three-part manual form ("Walmart 45.23 Grocery") names its own
 * category and has its own confirm-first handler. Detected here so the command
 * parser stands aside rather than racing it.
 */
function matchesManualEntry(text) {
  const m = text.trim().match(/^(.+?)\s+([\d.]+)\s+(\w[\w\s-]*)$/);
  if (!m) return false;
  return CATEGORIES.some(c => c.toLowerCase() === m[3].trim().toLowerCase());
}

/**
 * Parse a typed expense command into its parts. Any of them may come back null —
 * the caller decides whether what's missing is worth asking about (§ vendor and
 * amount are mandatory; everything else has a safe default).
 */
export function parseExpenseCommand(text) {
  const raw = (text || '').trim();
  const amountMatch = extractCommandAmount(raw);
  const dateMatch   = extractCommandDate(raw);

  let rest = raw;
  if (amountMatch) rest = rest.replace(amountMatch.span, ' ');
  if (dateMatch)   rest = rest.replace(dateMatch.span, ' ');

  const vendor = rest
    .replace(/[,;:.!?]+/g, ' ')
    .split(/\s+/)
    .filter(w => w && !FILLER.test(w))
    .join(' ')
    .trim();

  return {
    vendor: vendor || null,
    amount: amountMatch ? amountMatch.amount : null,
    date:   dateMatch ? dateMatch.date : null,
    explicitDate: Boolean(dateMatch),
  };
}

/**
 * Is this a "log an expense" instruction rather than a question, a bank SMS, or
 * the three-part manual form?
 *
 * Two accepted shapes:
 *   • an imperative verb plus an amount  — "add walgreens $53.11", "spent 40 at shell"
 *   • a bare "<vendor> <amount>" pair    — "walgreens 53.11"
 *
 * A verb with no amount still counts ("add walgreens"), because the missing
 * amount is a question worth asking; a bare noun with no amount does not, or
 * every stray word would become an expense.
 */
export function looksLikeExpenseCommand(text) {
  const raw = (text || '').trim();
  if (!raw) return false;
  if (SMS_MARKER.test(raw)) return false;
  if (looksLikeQuery(raw)) return false;
  if (matchesManualEntry(raw)) return false;

  const hasVerb   = EXPENSE_VERB.test(raw);
  const parsed    = parseExpenseCommand(raw);
  const hasAmount = parsed.amount != null;

  if (hasVerb) return hasAmount || Boolean(parsed.vendor);
  // No verb: only a tight "<vendor> <amount>" pair, to stay out of conversation.
  if (!hasAmount || !parsed.vendor) return false;
  return raw.split(/\s+/).length <= 4;
}

/* ── Write-first expense add (shared by the regex fast path and the agent) ──── */

/**
 * Vendor and amount are the mandatory minimum — everything else is derived or
 * defaulted, then offered back for correction *after* the write.
 *
 * Amount and category are what appendExpense actually needs (category selects the
 * sheet tab), but nobody types a category, so it is derived — and every
 * derivation keys on the vendor string: smart rules match on it, the Groq prompt
 * is built from it, and the duplicate matcher requires a vendor match, where
 * "Unknown" fuzzy-matches every other "Unknown". That is why a missing vendor is
 * worth one question rather than a default.
 */
async function askForMissingField(ctx, field, known) {
  const { store, userId } = ctx;
  await store.setJSON(`awaiting_add:${userId}`, {
    ...known,
    missing: field,
    expires: new Date(Date.now() + UNDO_WINDOW_MS).toISOString(),
  });
  return ctx.send(field === 'amount'
    ? `How much at ${known.vendor}?`
    : `$${known.amount} — where?`);
}

/**
 * Everything the bot knows about one vendor from the current month's rows.
 *
 * Derived from the array the duplicate check already fetches — card inference,
 * the amount-sanity gate and pre-filled answers all read this instead of issuing
 * a query each. One read, three features.
 */
/** Same string ignoring case and punctuation — "walgreens" ≡ "Walgreens". */
const sameName = (a, b) => {
  const clean = s => String(s || '').toLowerCase().trim().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ');
  return Boolean(clean(a)) && clean(a) === clean(b);
};

/**
 * Settle on one spelling for a vendor.
 *
 * "walgreens 1.23" and "Walgreens 1.23" were producing two differently-cased
 * rows for one shop, which reads as two vendors in the Cards and Split views.
 *
 * Preference order:
 *   1. However this vendor is ALREADY written in the sheet. That is the user's
 *      own choice and keeps new rows consistent with old ones. Only an exact
 *      name match counts — fuzzy matching would rewrite a typed "walgreens"
 *      into a receipt's "WALGREENS #4412", which is a different claim.
 *   2. Title Case, but ONLY when the input is entirely lowercase, i.e. the user
 *      expressed no preference. Anything with a capital already in it is left
 *      exactly as typed, so IKEA, McDonald's and 7-Eleven survive.
 */
export function normalizeVendor(vendor, recent = []) {
  const raw = String(vendor || '').trim();
  if (!raw) return raw;

  const known = (recent || []).find(r => sameName(r.vendor, raw));
  if (known?.vendor) return String(known.vendor).trim();

  if (raw !== raw.toLowerCase()) return raw;   // user gave a casing signal
  return raw.replace(/\b[a-z]/g, c => c.toUpperCase());
}

export function vendorHistory(recent, vendor) {
  if (!vendor || !recent?.length) return null;
  const matches = recent.filter(r => fuzzyNamesMatch(r.vendor, vendor));
  if (!matches.length) return null;

  const amounts = matches.map(m => Number(m.amount)).filter(n => Number.isFinite(n) && n > 0);
  const cards   = matches.map(m => m.paymentMethod || m.card || '').filter(Boolean);

  // A card only counts as "the usual" when it is the ONLY one ever used here —
  // a 3-2 split is a preference, not a fact, and guessing it writes a wrong row.
  const uniqueCards = [...new Set(cards)];
  const usualCard = cards.length >= 2 && uniqueCards.length === 1 ? uniqueCards[0] : null;

  const typical = amounts.length
    ? amounts.slice().sort((a, b) => a - b)[Math.floor(amounts.length / 2)]   // median
    : null;

  return { count: matches.length, usualCard, typical, category: matches[0].category || null };
}

/** Fetches the month's recent rows once, for both duplicates and history. */
async function loadMonthContext(monthName) {
  const sheetId = await getCurrentMonthSheetId(monthName);
  let recent = [];
  try {
    recent = await getRecentExpenses(sheetId, 100);
  } catch (e) {
    // Non-fatal for the write, but it silently disables duplicate detection,
    // card inference and the amount check — so it is reported, not just logged.
    await reportError('BOT-011', e, { flow: 'text-add', monthName });
  }
  return { sheetId, recent };
}

/**
 * Resolve everything about one expense — category, card, date, month sheet,
 * duplicates — WITHOUT writing it. Returns a plain object rather than sending
 * anything, so the single-add and multi-expense flows share one resolver and
 * cannot drift apart.
 *
 * The write itself belongs to the existing YES handler, which every other entry
 * point already uses.
 */
async function prepareExpense(ctx, input) {
  let { vendor } = input;
  const { amount, category = null, card = null, date = null, explicitDate = false } = input;

  let settings = {};
  try { settings = await getUserSettings(); } catch { /* defaults are fine */ }

  const txDate = date || todayISO();   // user's local date, not the server's UTC one

  // Split the date string rather than new Date(...): 'YYYY-MM-DD' parses as UTC
  // midnight, which lands in the previous month in US timezones on the 1st.
  const [yStr, mStr] = txDate.split('-');
  const year      = parseInt(yStr, 10);
  const month     = MONTH_NAMES[parseInt(mStr, 10) - 1];
  const monthName = `${month} ${year}`;

  let sheetId, recent;
  try {
    ({ sheetId, recent } = await loadMonthContext(monthName));
  } catch (e) {
    await reportError('SHT-002', e, { flow: 'text-add' });
    return { ok: false, error: `Could not find sheet for ${monthName}. Add it from the dashboard first. [SHT-002]` };
  }

  // Settle the spelling before anything downstream keys on it — the category
  // resolver, the duplicate matcher and the learned-rule counter all use the
  // vendor string, and they should all see the same one.
  vendor = normalizeVendor(vendor, recent);

  const history = vendorHistory(recent, vendor);

  // An explicitly named category is the user's own words — never second-guessed.
  // Otherwise: smart rules → the user's own past filings of this vendor → Groq →
  // 'Misc', with needsConfirm below CONFIDENCE_THRESHOLD.
  let resolvedCategory = CATEGORIES.find(c => c.toLowerCase() === String(category || '').toLowerCase()) || null;
  let needsConfirm = false;
  if (!resolvedCategory) {
    const decision = await resolveCategory({
      vendor, amount, extractedCategory: null, categories: CATEGORIES, settings, history: recent,
    });
    resolvedCategory = decision.category;
    needsConfirm = decision.needsConfirm;
  }

  // Rules first (explicit intent), then what the card history shows.
  const paymentMethod = resolveCard(card, vendor, resolvedCategory, settings)
    || (card ? '' : (history?.usualCard || ''));

  // Surfaced on the confirmation rather than after the fact, so a suspected
  // repeat is something the user decides about before the row exists.
  const dups = findDuplicates(
    recent.map(e => ({ vendor: e.vendor, amount: e.amount, date: e.txDate || e.timestamp, category: e.category })),
    { vendor, amount, date: txDate }
  );

  return {
    ok: true, vendor, amount, txDate, monthName, year, month,
    sheetId, category: resolvedCategory, paymentMethod, needsConfirm, dups,
    explicitDate, settings, history,
    cardsConfigured: (settings.cards || []).length > 0,
  };
}

/**
 * Flags an amount far outside what this vendor usually costs.
 *
 * A $4 coffee and a $1,400 flight should not get identical scrutiny — but the
 * attention is proportional to the *surprise*, not the size, so this compares
 * against the user's own median for that vendor rather than a fixed threshold.
 *
 * It reports rather than blocks: with a real median to compare against, a fat
 * finger is obvious from the message alone, and Undo is one tap away.
 */
function amountLooksUnusual({ history, amount, vendor }) {
  if (!history?.typical || history.count < 3) return '';   // too little to judge
  const typical = Number(history.typical);
  if (!typical) return '';
  const ratio = amount / typical;
  if (ratio < 3 && ratio > 1 / 3) return '';
  return `❓ Usually ~$${typical.toFixed(2)} at ${vendor} — check the amount?`;
}

/**
 * One line of budget context under a logged expense (§9.4).
 *
 * Runs after the append, so the figure already includes the row just written —
 * "you are now at" rather than "you were at". Silent when the category has no
 * budget set, and never fatal: a missing nudge must not sink a successful write.
 */
async function buildBudgetLine(row) {
  try {
    const totals = await getTotals(row.sheetId);
    const cat = (totals.categories || []).find(c => c.name === row.category);
    const budget = Number(cat?.budget) || 0;
    if (!budget) return '';
    const spent = Number(cat.spent) || 0;
    const pct   = Math.round((spent / budget) * 100);
    const left  = budget - spent;
    return left < 0
      ? `⚠️ ${row.category}: $${spent.toFixed(2)} of $${budget.toFixed(2)} — $${Math.abs(left).toFixed(2)} over.`
      : `${row.category}: $${spent.toFixed(2)} of $${budget.toFixed(2)} (${pct}%) — $${left.toFixed(2)} left.`;
  } catch (e) {
    console.warn('bot-core: budget line failed (non-fatal)', e.message);
    return '';
  }
}

/**
 * Propose an expense and wait for the green tick.
 *
 * This was originally write-first — the row went straight to the sheet and
 * whatever had been guessed was offered back afterwards. Seeing it live, the
 * category and amount are exactly the two things worth a glance BEFORE the row
 * exists, because fixing a category afterwards means a cross-tab delete and
 * re-append. So the resolved values are shown and nothing is written until the
 * user confirms.
 *
 * The confirmation blob is shaped exactly like the one the receipt flow builds,
 * so the existing YES handler does the write — one write path, already proven,
 * rather than a second one that could drift.
 */
async function addExpenseFromText(ctx, input) {
  const { store, userId } = ctx;

  const proposal = await prepareExpense(ctx, input);
  if (!proposal.ok) return ctx.send(proposal.error);

  await store.delete(`awaiting_add:${userId}`).catch(() => {});

  const receiptId = crypto.randomUUID();
  await store.setJSON(`confirm:${userId}:${receiptId}`, {
    id: receiptId,
    phone: userId,
    extraction: {
      store_name: proposal.vendor,
      purchase_date: proposal.txDate,
      total_amount: proposal.amount,
      tax_amount: null,
      currency: 'USD',
      items: [],
      reward_category: proposal.category,
      payment_method: proposal.paymentMethod,
    },
    year: proposal.year,
    month: proposal.month,
    receivedAt: new Date().toISOString(),
    status: 'awaiting_confirmation',
    source: 'text',        // no receipt involved — see the summary wording below
  });
  await setShown(store, userId, 'confirm', receiptId);

  const lines = [
    'Got it:',
    `Store: ${proposal.vendor}`,
    `Category: ${proposal.category}${proposal.needsConfirm ? '  (a guess — check me)' : ''}`,
    `Total: $${proposal.amount}`,
    `Date: ${proposal.txDate}`,
  ];
  if (proposal.paymentMethod) lines.push(`Card: ${proposal.paymentMethod}`);

  const oddLine = amountLooksUnusual(proposal);
  if (oddLine) lines.push(oddLine);

  const budgetLine = await buildBudgetLine(proposal);
  if (budgetLine) lines.push(budgetLine);

  if (proposal.dups.length) lines.push('', buildDuplicateWarning(proposal.dups));
  lines.push('', 'Tap ✅ to log it, or ✏️ Edit to change something.');

  // A suspected repeat gets the same buttons with a warier label, so the
  // affirmative is never a reflex tap.
  return ctx.send(lines.join('\n'),
    proposal.dups.length ? kbLogAnywayReceipt(receiptId) : kbConfirmReceipt(receiptId));
}

/* ══════════════════════════════════════════════════════════════════════════════
   Several expenses in one message

   Clean items are written straight away; only the items an ambiguity actually
   touches are held back. Questions are asked one at a time, after a single
   consolidated summary of what already landed.
   ══════════════════════════════════════════════════════════════════════════════ */

const MULTI_KEY = (userId) => `multi:${userId}`;

/**
 * Queues one item as a pending confirmation rather than writing it.
 *
 * Multi-expense used to append as it went. Now that a single add waits for the
 * green tick, a batch does too — each item becomes a `confirm:` blob, and the
 * existing batch walker (advanceBatch / kbBatchReceipt) steps through them with
 * YES / SKIP / Edit / CANCEL ALL. Keys are zero-padded so "next" is the same
 * item for every caller, which store.list ordering does not otherwise guarantee.
 */
async function writeMultiItem(ctx, state, item) {
  const row = await prepareExpense(ctx, item);
  if (!row.ok) {
    state.failed.push(`${item.vendor || 'item'}: ${row.error}`);
    return row;
  }

  const index = state.written.length;
  // Its own id per message, so a second list can't overwrite one still being confirmed.
  state.batchId ||= `mx${crypto.randomUUID().slice(0, 8)}`;
  const id = `${state.batchId}_${String(index).padStart(3, '0')}`;
  await ctx.store.setJSON(`confirm:${ctx.userId}:${id}`, {
    id,
    phone: ctx.userId,
    extraction: {
      store_name: row.vendor, purchase_date: row.txDate, total_amount: row.amount,
      tax_amount: null, currency: 'USD', items: [],
      reward_category: row.category, payment_method: row.paymentMethod,
    },
    year: row.year, month: row.month,
    receivedAt: new Date().toISOString(),
    status: 'awaiting_confirmation',
    source: 'text',
    batchIndex: index + 1,
    batchTotal: 0,                 // patched once the batch size is known
  });
  state.written.push({ vendor: row.vendor, amount: row.amount, category: row.category });
  return row;
}

/** Returns TRUE when it handled the message (see handleExpenseCommand). */
async function startMulti(ctx, text) {
  const parsed = parseMultiExpense(text, parseExpenseCommand, extractCommandAmount);
  const { ready, questions } = classifyMulti(parsed);
  if (!ready.length && !questions.length) return false;

  const state = {
    queue: questions, written: [], failed: [], skipped: 0,
    overflow: parsed.overflow, awaiting: null,
    expires: new Date(Date.now() + UNDO_WINDOW_MS).toISOString(),
  };

  // Strictly sequential: appendExpense reads the sheet to find its target row, so
  // two concurrent appends to one tab would compute the same row.
  for (const item of ready) await writeMultiItem(ctx, state, item);

  const lines = [];
  if (state.written.length) {
    lines.push(`✅ Logged ${state.written.length}${questions.length ? ` of ${state.written.length + questions.length}` : ''}:`);
    for (const w of state.written) lines.push(`  • ${w.vendor} · $${w.amount} (${w.category})`);
  }
  if (state.failed.length) {
    lines.push('', `⚠️ ${state.failed.length} failed:`);
    for (const f of state.failed) lines.push(`  • ${f}`);
  }
  if (state.overflow) lines.push('', `Only the first ${MAX_ITEMS} were read — send the rest separately.`);

  await advanceMulti(ctx, state, lines.join('\n'));
  return true;
}

/** Renders the next question, or closes the batch out. */
async function advanceMulti(ctx, state, prefixLine) {
  const { store, userId } = ctx;
  const next = state.queue[0];

  if (!next) return await finishMulti(ctx, state, prefixLine);

  const lead = prefixLine ? `${prefixLine}\n\n` : '';

  if (next.type === 'D2') {
    state.awaiting = null;
    await store.setJSON(MULTI_KEY(userId), state);
    const names = next.vendors.join(' and ');
    return ctx.send(
      `${lead}Is $${next.amount} for ${next.vendors[next.vendors.length - 1]} alone, or split across ${names}?`,
      kbMultiChoice([
        { text: `Just ${next.vendors[next.vendors.length - 1]}`, data: 'mx:d2:last' },
        { text: 'Split evenly', data: 'mx:d2:split' },
        { text: 'Enter each', data: 'mx:d2:each' },
        { text: '❌ Drop these', data: 'mx:drop' },
      ])
    );
  }

  if (next.type === 'D3') {
    state.awaiting = null;
    await store.setJSON(MULTI_KEY(userId), state);
    const verb = next.gap > 0 ? 'unaccounted for' : 'over';
    return ctx.send(
      `${lead}Those add up to $${next.sum.toFixed(2)}, but you said $${next.statedTotal.toFixed(2)} — $${Math.abs(next.gap).toFixed(2)} ${verb}.`,
      kbMultiChoice([
        { text: 'Spread it across them', data: 'mx:d3:dist' },
        { text: `Add $${Math.abs(next.gap).toFixed(2)} as Misc`, data: 'mx:d3:misc' },
        { text: 'Items are right', data: 'mx:d3:keep' },
      ])
    );
  }

  if (next.type === 'D4') {
    state.awaiting = null;
    await store.setJSON(MULTI_KEY(userId), state);
    return ctx.send(
      `${lead}Two identical ${next.item.vendor} charges of $${next.item.amount} — two visits, or one listed twice?`,
      kbMultiChoice([
        { text: 'Both are real', data: 'mx:d4:both' },
        { text: 'Just one', data: 'mx:d4:one' },
      ])
    );
  }

  // D1 — one field short. Prefill the usual amount for this vendor when there is
  // an unambiguous one, so the common answer is a tap rather than typing.
  state.awaiting = { missing: next.missing, item: next.item };
  await store.setJSON(MULTI_KEY(userId), state);

  if (next.missing === 'vendor') {
    return ctx.send(`${lead}$${next.item.amount} — where?`, kbMultiChoice([{ text: '⏭ Skip it', data: 'mx:skip' }]));
  }

  const suggestion = await suggestAmountFor(next.item.vendor);
  const buttons = [];
  if (suggestion) buttons.push({ text: `$${suggestion} (usual)`, data: `mx:amt:${suggestion}` });
  buttons.push({ text: '⏭ Skip it', data: 'mx:skip' });
  return ctx.send(`${lead}${next.item.vendor} — how much?`, kbMultiChoice(buttons));
}

/** The median amount previously paid at this vendor, when there is history. */
async function suggestAmountFor(vendor) {
  try {
    const monthName = new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
    const { recent } = await loadMonthContext(monthName);
    const history = vendorHistory(recent, vendor);
    return history?.typical ? Number(history.typical).toFixed(2) : null;
  } catch {
    return null;
  }
}

/**
 * Every discrepancy is settled — hand the queued items to the batch walker so
 * each one gets its own green tick.
 */
async function finishMulti(ctx, state, prefixLine) {
  const { store, userId } = ctx;
  await store.delete(MULTI_KEY(userId)).catch(() => {});

  const total = state.written.length;
  const lines = [];
  if (prefixLine) lines.push(prefixLine);
  if (state.skipped) lines.push(`⏭ ${state.skipped} skipped.`);
  if (state.failed.length) {
    lines.push(`⚠️ ${state.failed.length} could not be prepared:`);
    for (const f of state.failed) lines.push(`  • ${f}`);
  }

  if (!total) {
    lines.push('', 'Nothing left to log.');
    return ctx.send(lines.join('\n'));
  }

  // batchTotal was unknown while queueing; stamp it now so the walker can count.
  const { blobs } = await store.list({ prefix: `confirm:${userId}:${state.batchId}_` });
  for (const b of (blobs || [])) {
    const pending = await store.get(b.key, { type: 'json' });
    if (pending) await store.setJSON(b.key, { ...pending, batchTotal: total });
  }

  lines.push('', `${total} to confirm — one at a time.`);
  await ctx.send(lines.join('\n'));

  const first = (blobs || []).sort((a, b) => a.key.localeCompare(b.key))[0];
  const pending = first ? await store.get(first.key, { type: 'json' }) : null;
  if (!pending) return;
  await setShown(store, userId, 'confirm', pending.id);
  return ctx.send(
    buildConfirmPrompt(pending.extraction, null, { index: pending.batchIndex, total }),
    kbBatchReceipt(pending.id)
  );
}

async function handleMultiCallback(ctx, rest) {
  const { store, userId } = ctx;
  const state = await store.get(MULTI_KEY(userId), { type: 'json' }).catch(() => null);

  if (!state) return ctx.send('Nothing left to sort out.');
  const q = state.queue[0];
  if (!q) return await finishMulti(ctx, state, '');

  if (rest === 'drop') {
    state.skipped += (q.items?.length || 1);
    state.queue.shift();
    return await advanceMulti(ctx, state, '❌ Dropped.');
  }

  if (rest === 'skip') {
    state.skipped++;
    state.queue.shift();
    return await advanceMulti(ctx, state, '⏭ Skipped.');
  }

  if (rest.startsWith('amt:')) {
    const amount = parseFloat(rest.slice('amt:'.length));
    if (!Number.isFinite(amount) || amount <= 0) return ctx.send('Unusable amount.');
    state.queue.shift();
    const row = await writeMultiItem(ctx, state, { ...q.item, amount });
    return await advanceMulti(ctx, state,
      row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
  }

  if (rest === 'd2:last') {
    state.queue.shift();
    const last = q.items[q.items.length - 1];
    const row = await writeMultiItem(ctx, state, { ...last, amount: q.amount });
    // The other vendors were never charged anything — nothing to write for them.
    state.skipped += q.items.length - 1;
    return await advanceMulti(ctx, state,
      row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
  }

  if (rest === 'd2:split') {
    state.queue.shift();
    const each = Math.round((q.amount / q.items.length) * 100) / 100;
    const lines = [];
    for (let i = 0; i < q.items.length; i++) {
      // Last share absorbs the rounding remainder so the parts re-sum exactly.
      const amount = i === q.items.length - 1
        ? Math.round((q.amount - each * (q.items.length - 1)) * 100) / 100
        : each;
      const row = await writeMultiItem(ctx, state, { ...q.items[i], amount });
      lines.push(row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
    }
    return await advanceMulti(ctx, state, lines.join('\n'));
  }

  if (rest === 'd2:each') {
    // Turn the one ambiguous clause into one "how much?" per vendor.
    state.queue.shift();
    state.queue.unshift(...q.items.map(item => ({ type: 'D1', missing: 'amount', item: { ...item, amount: null } })));
    return await advanceMulti(ctx, state, 'OK — one at a time.');
  }

  if (rest.startsWith('d3:')) {
    state.queue.shift();
    let toWrite = q.items;
    if (rest === 'd3:dist') toWrite = distributeGap(q.items, q.gap);
    const lines = [];
    for (const item of toWrite) {
      const row = await writeMultiItem(ctx, state, item);
      lines.push(row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
    }
    if (rest === 'd3:misc' && q.gap > 0) {
      const row = await writeMultiItem(ctx, state, { vendor: 'Unaccounted', amount: q.gap, category: 'Misc' });
      lines.push(row.ok ? `✅ Unaccounted · $${row.amount} (Misc)` : `⚠️ ${row.error}`);
    }
    return await advanceMulti(ctx, state, lines.join('\n'));
  }

  if (rest === 'd4:both') {
    state.queue.shift();
    const row = await writeMultiItem(ctx, state, q.item);
    return await advanceMulti(ctx, state,
      row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
  }

  if (rest === 'd4:one') {
    state.queue.shift();
    state.skipped++;
    return await advanceMulti(ctx, state, '⏭ Kept just the one.');
  }

  return ctx.send('Unknown action.');
}

/** A typed answer to a multi-expense question. Returns TRUE when it handled it. */
async function resumeMultiAnswer(ctx, text, state) {
  const q = state.queue[0];
  const awaiting = state.awaiting;
  if (!q || !awaiting) return false;

  if (awaiting.missing === 'amount') {
    const parsed = extractCommandAmount(text);
    if (!parsed) {
      await ctx.send(`Send the amount for ${awaiting.item.vendor} (e.g. 53.11), or CANCEL.`);
      return true;
    }
    state.queue.shift();
    const row = await writeMultiItem(ctx, state, { ...awaiting.item, amount: parsed.amount });
    await advanceMulti(ctx, state,
      row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
    return true;
  }

  const vendor = text.replace(/[,;:.!?]+/g, ' ').split(/\s+/).filter(w => w && !FILLER.test(w)).join(' ').trim();
  if (!vendor) {
    await ctx.send('Send the store or vendor name, or CANCEL.');
    return true;
  }
  state.queue.shift();
  const row = await writeMultiItem(ctx, state, { ...awaiting.item, vendor });
  await advanceMulti(ctx, state,
    row.ok ? `✅ ${row.vendor} · $${row.amount} (${row.category})` : `⚠️ ${row.error}`);
  return true;
}

/**
 * Entry point for a typed command; asks only when vendor or amount is missing.
 *
 * Returns TRUE when it handled the message and false when the router should keep
 * looking. Deliberately not `return ctx.send(...)`: send resolves to undefined,
 * so passing it up as the handled flag silently means "not handled".
 */
async function handleExpenseCommand(ctx, text) {
  const parsed = parseExpenseCommand(text);
  if (parsed.vendor && parsed.amount != null) {
    await addExpenseFromText(ctx, parsed);
    return true;
  }
  if (parsed.vendor) {
    await askForMissingField(ctx, 'amount', parsed);
    return true;
  }
  if (parsed.amount != null) {
    await askForMissingField(ctx, 'vendor', parsed);
    return true;
  }
  return false;   // neither — let the router keep going
}

/** Completes an add that was one field short. */
async function resumePendingAdd(ctx, text, state) {
  const { store, userId } = ctx;
  const value = text.trim();

  if (state.missing === 'amount') {
    const parsedAmount = extractCommandAmount(value);
    if (!parsedAmount) {
      return ctx.send('Send the amount as a number (e.g. 53.11), or CANCEL.');
    }
    await store.delete(`awaiting_add:${userId}`);
    return await addExpenseFromText(ctx, { ...state, amount: parsedAmount.amount });
  }

  const vendor = value.replace(/[,;:.!?]+/g, ' ').split(/\s+/).filter(w => w && !FILLER.test(w)).join(' ').trim();
  if (!vendor) return ctx.send('Send the store or vendor name, or CANCEL.');
  await store.delete(`awaiting_add:${userId}`);
  return await addExpenseFromText(ctx, { ...state, vendor });
}

async function findFailedPending(store, blobs, userId) {
  if (!blobs || blobs.length === 0) return null;
  for (const blob of blobs) {
    try {
      const entry = await store.get(blob.key, { type: 'json' });
      if (entry && (entry.userId === userId || entry.phone === userId) && entry.status === 'extraction_failed') {
        return blob;
      }
    } catch { /* skip */ }
  }
  return null;
}

/* ── R9: greetings / small talk (deterministic, no AI) ────────────────────── */

function looksLikeGreeting(text) {
  const t = (text || '').trim().toLowerCase().replace(/[!.,?]+$/, '');
  return /^(hi+|hey+|hello+|holla|yo|sup|howdy|hiya|good\s+(morning|afternoon|evening|night)|thanks?|thank\s*you|thankyou|thx|ty|cheers|gm|gn)$/i.test(t);
}

function greetingReply() {
  return [
    "Hey! 👋 I'm your budget bot.",
    '',
    'Send a receipt photo, or type an expense like "Walmart 45.23 Grocery".',
    'Ask me things like "how much on groceries?" or "am I over budget?"',
    'Type GUIDE for the full command list.',
  ].join('\n');
}

/* ── R10: shared field-edit logic + button-driven edit flows ──────────────── */

/**
 * Validate one user-supplied field value. Returns { ok, value } with the value
 * canonicalised (matched category casing, resolved card name), or
 * { ok: false, error }.
 *
 * Pulled out so the pending-receipt and logged-expense flows reject the same bad
 * input with the same wording, instead of each growing its own half-copy.
 */
async function validateFieldValue(field, value) {
  if (field === 'category') {
    const matched = CATEGORIES.find(c => c.toLowerCase() === value.toLowerCase());
    if (!matched) return { ok: false, error: `Unknown category. Choose from:\n${CATEGORIES.join(', ')}` };
    return { ok: true, value: matched };
  }
  if (field === 'amount' || field === 'tip') {
    const num = parseFloat(String(value).replace(/[$,]/g, ''));
    const label = field === 'tip' ? 'tip' : 'amount';
    if (isNaN(num) || num <= 0) return { ok: false, error: `Invalid ${label}. Use a positive number (e.g., '${label}: 52.10')` };
    return { ok: true, value: num };
  }
  if (field === 'store') {
    const name = String(value).trim();
    if (!name) return { ok: false, error: 'Send a store or vendor name.' };
    return { ok: true, value: name };
  }
  if (field === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return { ok: false, error: "Date must be YYYY-MM-DD (e.g., 'date: 2026-05-20')" };
    return { ok: true, value };
  }
  if (field === 'card') {
    let settings = {};
    try { settings = await getUserSettings(); } catch { /* none */ }
    const cards = settings.cards || [];
    const matched = resolveCardName(value, cards) || cards.find(c => c.toLowerCase() === value.toLowerCase());
    if (!matched) return { ok: false, error: cards.length ? `Unknown card. Choose from:\n${cards.join(', ')}` : 'No cards configured. Add cards in the dashboard settings first.' };
    return { ok: true, value: matched };
  }
  if (field === 'booking') {
    const method = String(value).toLowerCase().trim();
    if (method !== 'portal' && method !== 'direct') return { ok: false, error: "Booking must be 'portal' (8x UR) or 'direct' (4x UR)." };
    return { ok: true, value: method === 'direct' ? 'direct' : '' };
  }
  return { ok: false, error: 'Unknown field.' };
}

/** Apply a single field edit to a pending receipt's extraction. Returns
 *  { ok } or { ok: false, error }. Shared by typed edits ("amount: X") and the
 *  button flow. Async because `card` needs user settings. */
async function applyExtractionField(pending, field, value) {
  const ex = pending.extraction;
  if (field === 'category') {
    const res = await validateFieldValue('category', value);
    if (!res.ok) return res;
    ex.reward_category = res.value;
  } else if (field === 'amount') {
    const res = await validateFieldValue('amount', value);
    if (!res.ok) return res;
    ex.total_amount = res.value;
    ex.currency = 'USD';               // a typed amount is in dollars
    pending.conversionInfo = null;
  } else if (field === 'store') {
    ex.store_name = value;
  } else if (field === 'date') {
    const res = await validateFieldValue('date', value);
    if (!res.ok) return res;
    ex.purchase_date = res.value;
    const _my = monthYearFromDateStr(res.value) || currentMonthYear();
    pending.year = _my.year;
    pending.month = _my.month;
  } else if (field === 'card') {
    const res = await validateFieldValue('card', value);
    if (!res.ok) return res;
    ex.payment_method = res.value;
  } else if (field === 'booking') {
    const res = await validateFieldValue('booking', value);
    if (!res.ok) return res;
    ex.booking_method = res.value;
  } else if (field === 'tip') {
    const num = parseFloat(value);
    if (isNaN(num) || num <= 0) return { ok: false, error: "Invalid tip. Use a positive number (e.g., 'tip: 5.00')" };
    const prevTip = ex.tip || 0;
    ex.tip = num;
    ex.total_amount = Math.round(((ex.total_amount || 0) - prevTip + num) * 100) / 100;
  } else {
    return { ok: false, error: 'Unknown field.' };
  }
  return { ok: true };
}

function buildUpdatedPrompt(pending) {
  const e = pending.extraction;
  const tipLine = e.tip ? ` (incl. $${e.tip.toFixed(2)} tip)` : '';
  const lines = [
    'Updated!',
    `Store: ${e.store_name || 'Unknown'}`,
    `Date: ${e.purchase_date || 'Unknown'}`,
    `Category: ${e.reward_category || 'Misc'}`,
    totalLine(e, tipLine),
  ];
  if (e.payment_method) lines.push(`Card: ${e.payment_method}`);
  if (e.booking_method) lines.push(`Booking: Direct (4x UR)`);
  lines.push('', isForeign(e) ? FOREIGN_HINT : 'Reply YES to log, or CANCEL');
  return lines.join('\n');
}

async function renderPendingConfirm(ctx, pending, lead = '') {
  await setShown(ctx.store, ctx.userId, 'confirm', pending.id);
  const batchInfo = pending.batchTotal ? { index: pending.batchIndex, total: pending.batchTotal } : undefined;
  return ctx.send(lead + buildConfirmPrompt(pending.extraction, pending.conversionInfo, batchInfo), kbForPending(pending));
}

/** Routes an `edit:*` inline-keyboard callback (the `edit:` prefix is stripped). */
async function handleEditCallback(ctx, rest) {
  const { store, userId } = ctx;

  // ── Logged-expense edits (operate on lastlog) ──
  if (rest === 'last') {
    const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
    if (!lastlog || !lastlog.uuid) return ctx.send('No recent entry to edit.');
    const travel = lastlog.category === 'Travel' || lastlog.category === 'Holiday';
    return ctx.send(
      `Edit last entry:\n${lastlog.vendor} · $${lastlog.amount} (${lastlog.category})\n\nWhat do you want to change?`,
      kbEditLoggedMenu({ booking: travel })
    );
  }
  if (rest === 'lf:cat') return ctx.send('Pick a category:', kbCategoryPicker(CATEGORIES, 'edit:lastcat'));
  if (rest === 'lf:card') {
    let settings = {};
    try { settings = await getUserSettings(); } catch { /* none */ }
    const cards = settings.cards || [];
    if (!cards.length) return ctx.send('No cards configured. Add cards in the dashboard settings first.');
    return ctx.send('Pick a card:', kbCardPicker(cards, 'edit:lastcard'));
  }
  if (['lf:amt', 'lf:store', 'lf:date', 'lf:booking'].includes(rest)) {
    const field = { 'lf:amt': 'amount', 'lf:store': 'store', 'lf:date': 'date', 'lf:booking': 'booking' }[rest];
    await store.setJSON(`awaiting_edit:${userId}`, { scope: 'logged', field });
    const prompts = {
      amount:  'Send the new amount (e.g. 52.10):',
      store:   'Send the new store/vendor name:',
      date:    'Send the new date (YYYY-MM-DD):',
      booking: "Booking method — send 'portal' (8x UR) or 'direct' (4x UR):",
    };
    return ctx.send(prompts[field]);
  }
  if (rest.startsWith('lastcat:')) {
    const category = CATEGORIES[parseInt(rest.slice('lastcat:'.length), 10)];
    if (!category) return ctx.send('Unknown category.');
    return await editLoggedExpense(ctx, { category });
  }
  if (rest.startsWith('lastcard:')) {
    const idx = parseInt(rest.slice('lastcard:'.length), 10);
    if (idx === -1) return await editLoggedExpense(ctx, { paymentMethod: '' });
    let settings = {};
    try { settings = await getUserSettings(); } catch { /* none */ }
    const card = (settings.cards || [])[idx];
    if (!card) return ctx.send('Unknown card.');
    return await editLoggedExpense(ctx, { paymentMethod: card });
  }

  // ── Pending-receipt edits (operate on the current confirm blob) ──
  // The Edit button names its receipt; the menus it opens act on that one.
  if (rest.startsWith('menu:')) {
    const id = rest.slice('menu:'.length);
    if (!await store.get(`confirm:${userId}:${id}`, { type: 'json' })) return ctx.send(RECEIPT_GONE);
    await setShown(store, userId, 'confirm', id);
    rest = 'menu';
  }
  const current = await currentConfirm(store, userId);
  if (!current) return ctx.send('No pending receipt to edit. Send a receipt image first.');
  const { key, pending } = current;

  if (rest === 'menu') return ctx.send('What do you want to edit?', kbEditMenu());
  if (rest === 'back') return renderPendingConfirm(ctx, pending);
  if (rest === 'f:cat') return ctx.send('Pick a category:', kbCategoryPicker(CATEGORIES, 'edit:setcat'));
  if (rest === 'f:card') {
    let settings = {};
    try { settings = await getUserSettings(); } catch { /* none */ }
    const cards = settings.cards || [];
    if (!cards.length) return ctx.send('No cards configured. Add cards in the dashboard settings first.');
    return ctx.send('Pick a card:', kbCardPicker(cards, 'edit:setcard'));
  }
  if (['f:amt', 'f:store', 'f:date', 'f:tip'].includes(rest)) {
    const field = { 'f:amt': 'amount', 'f:store': 'store', 'f:date': 'date', 'f:tip': 'tip' }[rest];
    await store.setJSON(`awaiting_edit:${userId}`, { scope: 'pending', field, key });
    const prompts = {
      amount: 'Send the new amount (e.g. 52.10):',
      store:  'Send the new store/vendor name:',
      date:   'Send the new date (YYYY-MM-DD):',
      tip:    'Send the tip amount (e.g. 5.00):',
    };
    return ctx.send(prompts[field]);
  }
  if (rest.startsWith('setcat:')) {
    const category = CATEGORIES[parseInt(rest.slice('setcat:'.length), 10)];
    if (!category) return ctx.send('Unknown category.');
    pending.extraction.reward_category = category;
    await store.setJSON(key, pending);
    return ctx.send(buildUpdatedPrompt(pending), kbForPending(pending));
  }
  if (rest.startsWith('setcard:')) {
    const idx = parseInt(rest.slice('setcard:'.length), 10);
    if (idx === -1) {
      pending.extraction.payment_method = '';
    } else {
      let settings = {};
      try { settings = await getUserSettings(); } catch { /* none */ }
      const card = (settings.cards || [])[idx];
      if (!card) return ctx.send('Unknown card.');
      pending.extraction.payment_method = card;
    }
    await store.setJSON(key, pending);
    return ctx.send(buildUpdatedPrompt(pending), kbForPending(pending));
  }

  return ctx.send('Unknown edit action.');
}

/** Applies a typed value captured for a button-driven field edit. */
async function applyAwaitingEdit(ctx, text, state) {
  const { store, userId } = ctx;
  await store.delete(`awaiting_edit:${userId}`);
  const value = text.trim();

  if (state.scope === 'logged') {
    const res = await validateFieldValue(state.field, value);
    if (!res.ok) {
      await store.setJSON(`awaiting_edit:${userId}`, state);   // keep waiting
      return ctx.send(`${res.error}\n(or CANCEL)`);
    }
    const diff = {
      amount:  { amount: res.value },
      store:   { vendor: res.value },
      date:    { txDate: res.value },
      booking: { bookingMethod: res.value },
    }[state.field];
    if (!diff) return ctx.send('Unknown field.');
    return await editLoggedExpense(ctx, diff);
  }

  // The receipt that was being edited, even if another has arrived since.
  const asked = state.key && await store.get(state.key, { type: 'json' });
  if (state.key && !asked) return ctx.send(RECEIPT_GONE);
  const current = asked ? { key: state.key, pending: asked } : await currentConfirm(store, userId);
  if (!current) return ctx.send('No pending receipt to edit. Send a receipt image first.');
  const { key, pending } = current;
  await setShown(store, userId, 'confirm', pending.id);
  const res = await applyExtractionField(pending, state.field, value);
  if (!res.ok) {
    await store.setJSON(`awaiting_edit:${userId}`, state);     // re-prompt
    return ctx.send(`${res.error}\n(or CANCEL)`);
  }
  await store.setJSON(key, pending);
  return ctx.send(buildUpdatedPrompt(pending), kbForPending(pending));
}

/* ══════════════════════════════════════════════════════════════════════════════
   Learning from corrections

   Until now `settings.smartRules` was only ever written from the Settings UI, so
   every category correction — a perfectly labelled example of how this household
   files this vendor — was thrown away, and the next charge from the same shop
   asked the same question again.

   The offer comes on the SECOND correction of a vendor, not the first: one
   correction can be a one-off ("this Amazon order was a gift"), two is a pattern.
   Accepting writes a rule the user can then edit or delete in Settings like any
   other, and because smart rules are layer 1 of resolveCategory it short-circuits
   the LLM from then on — the only change here that makes the bot cheaper as it
   gets smarter.
   ══════════════════════════════════════════════════════════════════════════════ */

const CORRECTION_KEY = (userId, vendor) => `vlearn:${userId}:${String(vendor).toLowerCase().trim()}`;
const OFFER_AFTER_CORRECTIONS = 2;

/**
 * Records that `vendor` was re-filed into `category`. Returns the vendor pattern
 * to offer a rule for, or null when it is too early (or a rule already covers it).
 */
async function noteCategoryCorrection(ctx, vendor, category) {
  const { store, userId } = ctx;
  if (!vendor || !category) return null;

  try {
    const settings = await getUserSettings();
    if (applySmartRules(vendor, settings.smartRules)) return null;   // already covered
  } catch { /* fall through — a failed read must not block learning */ }

  const key = CORRECTION_KEY(userId, vendor);
  const prior = await store.get(key, { type: 'json' }).catch(() => null);
  if (prior?.muted) return null;                                    // "Not again"

  // Corrections to *different* categories cancel out rather than accumulate:
  // that vendor is genuinely mixed, and a rule would be wrong for half of them.
  const count = prior?.category === category ? (prior.count || 0) + 1 : 1;
  await store.setJSON(key, { category, count, vendor });

  return count >= OFFER_AFTER_CORRECTIONS ? { vendor, category } : null;
}

/** Buttons offering to remember a correction as a rule. */
function ruleOfferMessage(vendor, category) {
  return `Always put ${vendor} in ${category}?`;
}

async function handleLearnCallback(ctx, rest) {
  const { store, userId } = ctx;
  const pending = await store.get(`vlearn_offer:${userId}`, { type: 'json' }).catch(() => null);
  if (!pending) return ctx.send('That offer has expired.');
  await store.delete(`vlearn_offer:${userId}`);

  if (rest === 'no') return ctx.send('OK — I won\'t assume.');
  if (rest === 'never') {
    await store.setJSON(CORRECTION_KEY(userId, pending.vendor), { category: null, count: 0, muted: true });
    return ctx.send('OK — I won\'t ask about that one again.');
  }

  const outcome = await addSmartRule(pending.vendor, pending.category);
  await store.delete(CORRECTION_KEY(userId, pending.vendor)).catch(() => {});
  if (outcome === 'exists') {
    return ctx.send(`Already covered — ${pending.vendor} goes to ${pending.category}.`);
  }
  if (outcome === 'failed') {
    // addSmartRule swallows its own failure (learning must never break the
    // correction), so this is the only place the loss can be reported.
    await reportError('BOT-010', new Error(`rule not saved: ${pending.vendor} → ${pending.category}`),
      { flow: 'learn-rule' });
    return ctx.send(`Couldn't save that rule. Add it in Settings → Smart Rules. [BOT-010]`);
  }
  return ctx.send(`Got it — ${pending.vendor} goes to ${pending.category} from now on. Edit it in Settings → Smart Rules.`);
}

/** Edits an already-logged expense by append + delete (no in-place update
 *  primitive exists, and a category change moves the row to another sheet tab).
 *  Append first: a leftover duplicate can be removed, a lost expense can't. */
async function editLoggedExpense(ctx, changes) {
  return await once(ctx, `edit:${ctx.userId}`, () => applyLoggedEdit(ctx, changes));
}

async function applyLoggedEdit(ctx, changes) {
  const { store, userId } = ctx;
  const lastlog = await store.get(`lastlog:${userId}`, { type: 'json' }).catch(() => null);
  if (!lastlog || !lastlog.uuid) return ctx.send('No recent entry to edit.');

  // `??` rather than `||` throughout: clearing the card is `paymentMethod: ''`,
  // which is a real edit and must not fall back to the old value.
  const next = {
    category:      changes.category      ?? lastlog.category,
    amount:        changes.amount        ?? lastlog.amount,
    vendor:        changes.vendor        ?? lastlog.vendor,
    txDate:        changes.txDate        ?? lastlog.txDate,
    paymentMethod: changes.paymentMethod ?? lastlog.paymentMethod ?? '',
    bookingMethod: changes.bookingMethod ?? lastlog.bookingMethod ?? '',
  };

  // A date that crosses a month boundary belongs in a different month's sheet,
  // and this append+delete only ever touches lastlog.sheetId. Refuse rather
  // than silently write the row into the wrong month.
  if (changes.txDate) {
    const [y, m] = String(changes.txDate).split('-');
    const targetMonth = `${MONTH_NAMES[parseInt(m, 10) - 1]} ${parseInt(y, 10)}`;
    if (targetMonth !== lastlog.monthName) {
      return ctx.send(
        `That date is in ${targetMonth}, but this entry is on the ${lastlog.monthName} sheet.\n` +
        `Moving it between months has to be done from the dashboard.`
      );
    }
  }

  // An entry removed in the dashboard must not come back as an edited copy.
  try {
    if (!await expenseRowExists({ category: lastlog.category, uuid: lastlog.uuid, sheetId: lastlog.sheetId })) {
      throw new Error(`Row with UUID ${lastlog.uuid} not found`);
    }
  } catch (e) {
    await reportError('SHT-004', e, { flow: 'edit' });
    return ctx.send('Could not edit — the entry may have changed. Check the dashboard. [SHT-004]');
  }

  let result;
  try {
    result = await appendExpense({
      category: next.category, vendor: next.vendor, amount: next.amount,
      txDate: next.txDate, sheetId: lastlog.sheetId, monthName: lastlog.monthName,
      paymentMethod: next.paymentMethod, bookingMethod: next.bookingMethod,
      channel: ctx.channel,
    });
  } catch (e) {
    await reportError('SHT-009', e, { flow: 'edit' });
    return ctx.send('Edit failed while saving, so nothing was changed. Try again. [SHT-009]');
  }

  let leftover = '';
  try {
    await deleteExpenseByUUID({ category: lastlog.category, uuid: lastlog.uuid, sheetId: lastlog.sheetId });
  } catch (e) {
    await reportError('BOT-008', e, { flow: 'edit', uuid: lastlog.uuid });
    leftover = `\n⚠️ The old ${lastlog.category} entry for $${lastlog.amount} couldn't be removed. Delete it in the dashboard so it isn't counted twice. [BOT-008]`;
  }

  await store.setJSON(`lastlog:${userId}`, {
    ...lastlog, ...next, uuid: result.uuid, loggedAt: new Date().toISOString(),
  });

  if (isCostcoPurchase(lastlog.vendor)) {
    await followExpenseEdit({
      from: { uuid: lastlog.uuid, category: lastlog.category },
      to: { uuid: result.uuid, category: next.category, sheetId: lastlog.sheetId },
      txDate: changes.txDate,
    });
  }

  console.log(`bot-core: EDIT — ${next.vendor} → ${next.category} $${next.amount} by ${userId}`);
  const cardLine = next.paymentMethod ? `\nCard: ${next.paymentMethod}` : '';
  const sent = await ctx.send(
    `✏️ Updated: ${next.vendor} · $${next.amount} (${next.category})${cardLine}${leftover}`,
    kbLoggedActions()
  );

  // A category change is the user filing this vendor by hand — the one signal
  // worth learning from.
  if (changes.category && changes.category !== lastlog.category) {
    const offer = await noteCategoryCorrection(ctx, next.vendor, next.category);
    if (offer) {
      await store.setJSON(`vlearn_offer:${userId}`, offer);
      await ctx.send(ruleOfferMessage(offer.vendor, offer.category), kbLearnOffer());
    }
  }

  return sent;
}

/* ── R8: conversational agent fallback (Haiku, deterministic-first everywhere) ─ */

async function runBotAgent(ctx, text) {
  const { store, userId } = ctx;
  const monthName = currentMonthName();

  const tools = [
    { name: 'get_month_overview', description: "Get this month's salary, total spent, and per-category budget/spent/remaining.", input_schema: { type: 'object', properties: {} } },
    { name: 'get_recent_expenses', description: 'List the most recent logged expenses.', input_schema: { type: 'object', properties: { count: { type: 'integer', description: 'How many (max 20)' } } } },
    { name: 'log_expense', description: 'Log a new expense straight to the sheet. Vendor and amount are required; omit category unless the user named one, and omit date unless they said when.', input_schema: { type: 'object', properties: { vendor: { type: 'string' }, amount: { type: 'number' }, category: { type: 'string', enum: CATEGORIES }, card: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD, only if the user stated a date' } }, required: ['vendor', 'amount'] } },
    { name: 'set_salary', description: "Set/update this month's salary (asks the user to confirm if one already exists).", input_schema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] } },
    { name: 'set_budget', description: 'Set/update a category budget for this month.', input_schema: { type: 'object', properties: { category: { type: 'string' }, amount: { type: 'number' } }, required: ['category', 'amount'] } },
    { name: 'add_category', description: 'Add a new budget category.', input_schema: { type: 'object', properties: { name: { type: 'string' }, amount: { type: 'number' }, type: { type: 'string', enum: ['need', 'want', 'saving'] } }, required: ['name', 'amount'] } },
    { name: 'delete_last', description: 'Start deleting the most recently logged expense (secure multi-step confirmation).', input_schema: { type: 'object', properties: {} } },
  ];

  const execute = async (name, input) => {
    if (name === 'get_month_overview') {
      const sheetId = await getCurrentMonthSheetId(monthName);
      const t = await getTotals(sheetId);
      const cats = (t.categories || []).map(c => `${c.name}: spent $${(c.spent || 0).toFixed(2)} / budget $${(c.budget || 0).toFixed(2)} (left $${(c.remaining || 0).toFixed(2)})`).join('\n');
      const totalSpent = (t.categories || []).reduce((s, c) => s + (c.spent || 0), 0);
      return `Month: ${monthName}\nSalary: ${t.salary != null ? `$${t.salary}` : 'not set'}\nTotal spent: $${totalSpent.toFixed(2)}\n${cats}`;
    }
    if (name === 'get_recent_expenses') {
      const sheetId = await getCurrentMonthSheetId(monthName);
      const n = Math.min(Math.max(parseInt(input.count) || 5, 1), 20);
      const recent = await getRecentExpenses(sheetId, n);
      if (!recent.length) return 'No recent expenses.';
      return recent.map(r => `${r.txDate || ''} ${r.vendor || 'Unknown'} $${(r.amount || 0).toFixed(2)} (${r.category})`).join('\n');
    }
    if (name === 'log_expense') {
      const amount = parseFloat(input.amount);
      if (isNaN(amount) || amount <= 0) return 'Invalid amount.';
      const vendor = String(input.vendor || '').trim();
      if (!vendor) return 'Vendor is required — ask the user where the money went.';
      // Same path as the typed fast path: category is resolved server-side
      // (smart rules → Groq) unless the user named one, and the user gets the
      // same confirmation before anything is written.
      // Groq does not enforce the tool's enum (it has answered "groceries" for
      // "Grocery"). prepareExpense matches case-insensitively, but it would
      // quietly re-categorise an unknown name — send that back to the model.
      let category = null;
      if (input.category) {
        const wanted = String(input.category).trim().toLowerCase();
        category = CATEGORIES.find(c => c.toLowerCase() === wanted) || null;
        if (!category) {
          return `Unknown category "${input.category}". Valid categories: ${CATEGORIES.join(', ')}. Ask the user which one, or omit category.`;
        }
      }
      const explicitDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.date || ''));
      await addExpenseFromText(ctx, {
        vendor, amount,
        category,
        card: input.card || null,
        date: explicitDate ? input.date : null,
        explicitDate,
      });
      return { result: 'Expense logged and shown to the user.', userNotified: true };
    }
    if (name === 'set_salary')  { await handleSetSalary(ctx, String(input.amount)); return { result: 'Prompted user.', userNotified: true }; }
    if (name === 'set_budget')  { await handleSetBudget(ctx, String(input.category), String(input.amount)); return { result: 'Prompted user.', userNotified: true }; }
    if (name === 'add_category'){ await handleAddCategory(ctx, String(input.name), String(input.amount), (input.type || 'want').toLowerCase()); return { result: 'Prompted user.', userNotified: true }; }
    if (name === 'delete_last') { await handleDelete(ctx, 'last'); return { result: 'Started secure delete.', userNotified: true }; }
    return 'Unknown tool.';
  };

  const system = [
    'You are Fundient, a friendly Telegram assistant for a personal/household budget tracker.',
    'Be concise and warm. Use tools to read data and to take actions — never invent numbers.',
    `Expense categories: ${CATEGORIES.join(', ')}.`,
    'log_expense writes straight to the sheet and shows the user the result with an Undo button — do not ask them to confirm first. Vendor and amount are required; if either is missing from what they said, ask for just that one thing instead of guessing.',
    'Omit the category unless the user named one explicitly — the server resolves it from their own rules. Omit the date unless they said when.',
    'For the other money-changing actions (set_salary, set_budget, add_category, delete_last) the tool shows a confirmation; after calling one, reply with at most a short one-line acknowledgement (or nothing).',
    'For questions, answer directly using get_month_overview / get_recent_expenses.',
  ].join('\n');

  const history = await recallConversation(ctx);
  const { text: finalText, acted } = await runToolLoop({ userText: text, system, tools, execute, history });

  await rememberTurn(ctx, 'user', text);
  if (finalText && finalText.trim()) {
    await rememberTurn(ctx, 'assistant', finalText.trim());
    await ctx.send(finalText.trim());
    return true;
  }
  return acted;   // a tool already messaged the user → handled; else not handled
}

/* ── Short conversational memory for the agent (§9.6) ─────────────────────────
   Every message used to arrive stateless, so "actually that was on the amex"
   could not resolve what "that" meant. Three turns each way is enough for the
   follow-ups people actually send, and small enough not to move the token bill. */

const CONVO_KEY  = (userId) => `convo:${userId}`;
const CONVO_TURNS = 6;                        // 3 exchanges
const CONVO_TTL_MS = 30 * 60 * 1000;

async function recallConversation(ctx) {
  const state = await ctx.store.get(CONVO_KEY(ctx.userId), { type: 'json' }).catch(() => null);
  if (!state) return [];
  if (new Date(state.expires) <= new Date()) {
    await ctx.store.delete(CONVO_KEY(ctx.userId)).catch(() => {});
    return [];
  }
  return state.turns || [];
}

async function rememberTurn(ctx, role, content) {
  try {
    const state = await ctx.store.get(CONVO_KEY(ctx.userId), { type: 'json' }).catch(() => null);
    const turns = [...(state?.turns || []), { role, content }].slice(-CONVO_TURNS);
    await ctx.store.setJSON(CONVO_KEY(ctx.userId), {
      turns, expires: new Date(Date.now() + CONVO_TTL_MS).toISOString(),
    });
  } catch (e) {
    console.warn('bot-core: conversation memory write failed (non-fatal)', e.message);
  }
}

// resolveSplitItems is exported for tests: it holds the three-layer decision
// that used to be one keyword call, and the split flow that reaches it starts
// from an image extraction, which is a very expensive way to assert a rule.
export { CATEGORIES, DAILY_LIMIT, getRateCount, resolveSplitItems };
