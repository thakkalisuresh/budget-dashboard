/**
 * Plain-language one-liners for the wallet webhook's JSON `message` field and
 * the Telegram category prompt. Pure string builders — the phone automations
 * show `message` as a banner, so each is a single line that says what happened
 * to the charge (logged / waiting on Telegram / NOT logged).
 */

const usd = (n) => `$${Number(n).toFixed(2)}`;
const onCard = (card) => (card ? ` on ${card}` : '');

const SYMBOLS = { EUR: '€', GBP: '£', INR: '₹' };

/** A native-currency amount: "€16.00", or "16.00 CHF" when there is no symbol we print. */
export const money = (n, currency) =>
  SYMBOLS[currency] ? `${SYMBOLS[currency]}${Number(n).toFixed(2)}` : `${Number(n).toFixed(2)} ${currency}`;

/**
 * " (€16.00 converted at 0.873)" for a charge the webhook converted to USD, else "".
 * The rate is units of the original currency per USD. The result is an ESTIMATE:
 * the bank's own rate and fees differ by a few percent.
 */
export const fxNote = (fx) =>
  fx ? ` (${money(fx.original, fx.currency)} converted at ${Number(fx.rate).toFixed(3)})` : '';

/** "September 2026" → "Sep 2026" */
export const shortMonth = (monthName) => String(monthName || '').replace(/^([A-Za-z]{3})[A-Za-z]*/, '$1');

export const msgWritten = ({ amount, vendor, card, category, monthName, fx }) =>
  `✅ ${usd(amount)} at ${vendor}${fxNote(fx)}${onCard(card)} → ${category}. Added to your ${monthName} budget in Fundient.`;

export const msgWrittenDuplicate = ({ amount, vendor, category, monthName, notified, fx }) =>
  `✅ ${usd(amount)} at ${vendor}${fxNote(fx)} → ${category}, added to ${monthName}. ` +
  `⚠️ Possible duplicate — ${notified ? 'check Telegram' : 'check History → Duplicates'}.`;

export const msgNeedsCategory = ({ amount, vendor, monthName, fx }) =>
  `🤔 ${usd(amount)} at ${vendor}${fxNote(fx)} — I need a category. Pick one on Telegram and I'll add it to ${monthName}.`;

export const msgSplitParked = ({ amount, vendor, fx }) =>
  `🧾 ${usd(amount)} at ${vendor}${fxNote(fx)} — upload the receipt on Telegram to split it, or SKIP to log as one.`;

export const msgDuplicateSkipped = ({ amount, vendor, fx }) =>
  `⏭ ${usd(amount)} at ${vendor}${fxNote(fx)} looks like a duplicate of a charge just logged — skipped. ` +
  `Tap "Log it anyway" on Telegram if it was separate.`;

export const msgRecurringLogged = ({ amount, vendor, fx, logged }) =>
  `🔁 ${usd(amount)} at ${vendor}${fxNote(fx)} is already in as your recurring ${logged.vendor}, so it wasn't added again. Its date is updated.`;

export const msgUnreadable = (field) => ({
  amount: "⚠️ Couldn't read the amount from that notification — nothing was logged.",
  merchant: "⚠️ Couldn't read the store name from that notification — nothing was logged.",
  email: '⚠️ No account email came with that charge — nothing was logged.',
}[field] || "⚠️ Couldn't read that notification — nothing was logged.");

export const msgNoSheet = (monthName) =>
  `⚠️ No sheet for ${monthName} yet — create the month in Fundient first.`;

export const msgWriteFailed = ({ amount, vendor }) =>
  `❌ Save FAILED — this charge was NOT logged. Re-enter ${usd(amount)} at ${vendor} by hand.`;

export const msgHeld = ({ amount, vendor }) =>
  `⏳ Google wouldn't save ${usd(amount)} at ${vendor}. It's held, and I'll add it automatically. No need to re-enter it.`;

export const msgHeldNoSheet = ({ amount, vendor, monthName }) =>
  `⏳ No sheet for ${monthName} yet, so ${usd(amount)} at ${vendor} is held. Create the month in Fundient and I'll add it automatically.`;

/** What the user can do about a refused save, from the error it gave. */
const heldFix = (error) => {
  const month = /No sheet found for month: (.+)/.exec(error || '')?.[1];
  if (month) return `There's no sheet for ${month} yet. Create the month in Fundient and I'll add what's held at 08:00, or after the next charge.`;
  const category = /Unknown category: (.+)/.exec(error || '')?.[1];
  if (category) return `The budget has no usable tab for ${category}. Add that category in Fundient and I'll save it there.`;
  return null;
};

const heldLines = (charges) => charges.map(c => `• ${c.vendor} · ${usd(c.amount)} → ${c.category}`).join('\n');

/** Telegram: the first charge of an outage was held. */
export const tgHeld = ({ amount, vendor }, error) => heldFix(error)
  ? `⏳ ${vendor} · ${usd(amount)} is held, not logged yet\n${heldFix(error)}`
  : `⏳ Google won't save to your budget right now\n` +
  `${vendor} · ${usd(amount)} is held, along with any that follow. I'll add them once saving works again.\n\n` +
  `If this lasts, check whether your Google storage is full: one.google.com/storage`;

export const tgHeldSaved = (charges) =>
  `✅ Saved ${charges.length} held charge${charges.length === 1 ? '' : 's'}\n${heldLines(charges)}`;

/** Daily reminder while Google still refuses. */
export const tgHeldStuck = (charges, error) =>
  `⏳ ${charges.length === 1 ? 'This charge is' : `These ${charges.length} charges are`} still held, not logged yet\n${heldLines(charges)}\n\n` +
  (heldFix(error) || `${error}\nI'll keep trying. Check whether your Google storage is full: one.google.com/storage`);

/** A foreign charge whose rate could not be looked up: nothing was written. */
export const msgConvertFailed = ({ original, currency }) =>
  `⚠️ Couldn't convert ${money(original, currency)} to dollars — nothing was logged. Add it by hand.`;

export const tgConvertFailed = ({ original, currency, vendor }) =>
  `⚠️ Couldn't convert ${money(original, currency)} at ${vendor} to dollars — not logged. Add it by hand.`;

export const msgVendorDisabled = (vendor) =>
  `ℹ️ ${vendor} is on your ignore list — nothing was logged.`;

export const msgUnauthorized = () =>
  '❌ Fundient rejected the automation key — nothing was logged.';

const STORE_MISSING_ASK = 'The notification had no store name. Add it, or tap a category to log it as is:';

/** Telegram text for the category-confirm prompt. */
export const tgCategoryPrompt = ({ vendor, amount, card, monthName, suggested, fx, storeMissing }) =>
  `🤔 ${storeMissing ? 'Store name missing' : 'Categorize this charge'}\n` +
  `${vendor} · ${usd(amount)}${fxNote(fx)}${card ? ` · ${card}` : ''} · ${shortMonth(monthName)}\n` +
  (storeMissing ? STORE_MISSING_ASK : `Best guess: ${suggested}. Tap the right one:`);

/** Telegram text for the "skipped a likely duplicate" note (button: Log it anyway). */
export const tgDuplicateNote = ({ vendor, amount, card, monthName, priorVendor, ageSec, fx, by }) =>
  `⏭ Skipped a likely duplicate\n` +
  `${vendor} · ${usd(amount)}${fxNote(fx)}${card ? ` · ${card}` : ''} · ${shortMonth(monthName)}\n` +
  `${priorVendor ? `Looks like ${priorVendor} from ${ageSec}s ago. ` : ''}` +
  (by === 'card'
    ? `Same amount on the same card arrived from another phone within 3 minutes. If it was a separate purchase, tap:`
    : `Same amount arrived from the same phone within 2 minutes. If it was a separate purchase, tap:`);

/** Telegram text when a charge was already in as a recurring expense (button: Log it anyway). */
export const tgRecurringLogged = ({ vendor, amount, card, fx, txDate, logged }) =>
  `🔁 Already logged as a recurring expense\n` +
  `${vendor} · ${usd(amount)}${fxNote(fx)}${card ? ` · ${card}` : ''}\n` +
  `Matched ${logged.vendor} · ${usd(logged.amount)} in ${logged.category}, now dated ${txDate}. If this was a separate purchase, tap:`;

/** Daily nudge for a parked category charge (buttons: kbCategoryConfirm, same as the original prompt). */
export const tgCategoryNudge = ({ vendor, amount, card, monthName, txDate, suggested, parkedHours, fromEmail, storeMissing }) =>
  `⏰ Still waiting on a category\n` +
  `${vendor} · ${usd(amount)}${card ? ` · ${card}` : ''} · ${shortMonth(monthName)}${!/\d{4}/.test(monthName || '') && /^\d{4}-/.test(txDate || '') ? ` ${txDate.slice(0, 4)}` : ''} · parked ${parkedHours}h\n` +
  (storeMissing ? STORE_MISSING_ASK : `Best guess: ${suggested}. Tap the right one:`) +
  (fromEmail ? `\nFrom ${fromEmail}` : '');

/**
 * Daily nudge for parked split-receipt charges in one chat. `items` must be in
 * the order the SKIP handler picks from (first = the one SKIP acts on).
 */
export const tgSplitNudge = (items) => {
  if (items.length === 1) {
    const [i] = items;
    return `⏰ Still waiting on a receipt\n${i.vendor} · ${usd(i.amount)} · parked ${i.parkedHours}h\n` +
      `Upload the receipt to split it, or tap SKIP to log it as one ${i.category} expense.`;
  }
  return `⏰ Still waiting on ${items.length} receipts\n` +
    items.map(i => `• ${i.vendor} · ${usd(i.amount)} · parked ${i.parkedHours}h`).join('\n') +
    `\nUpload a receipt to split one, or tap SKIP to log as one expense. SKIP logs the first listed; tap again for the next.`;
};

/** Daily nudge for a split that was started and left (buttons: Continue / Don't log). */
export const tgSplitResumeNudge = ({ vendor, amount, parkedHours, left, partlySaved }) =>
  `⏰ Unfinished receipt split\n${vendor} · ${usd(amount)} · waiting ${parkedHours}h\n` +
  (partlySaved ? 'Part of it is saved; this much is not. Tap Continue to try again.'
    : left > 0 ? `${left} item${left === 1 ? '' : 's'} still need${left === 1 ? 's' : ''} a category. Nothing is logged yet.`
      : 'It only needs your YES. Nothing is logged yet.');

/**
 * A $0 tap: a pre-authorization hold (gas pump, EV charger) whose real amount
 * posts later and is never sent to the phone. Nothing is logged until the user
 * replies with the amount on Telegram.
 */
const holdIcon = (fuel) => (fuel ? '⛽' : '💳');

export const msgAmountPending = ({ vendor, fuel }) =>
  `${holdIcon(fuel)} $0 hold at ${vendor} — reply on Telegram with the final amount and I'll log it.`;

/** Telegram prompt for a $0 hold (button: don't log). The reply is a bare amount. */
export const tgAmountPrompt = ({ vendor, card, monthName, fuel }) =>
  `${holdIcon(fuel)} What was the final amount?\n` +
  `${vendor}${card ? ` · ${card}` : ''} · ${shortMonth(monthName)}\n` +
  `The tap came through as $0 (${fuel ? 'the pump only holds a placeholder' : 'a pre-authorization hold'}). ` +
  `Reply with the amount, e.g. 52.18.`;

/** Daily nudge for a $0 hold nobody has answered. */
export const tgAmountNudge = ({ vendor, card, monthName, txDate, parkedHours, fuel }) =>
  `⏰ Still need the final amount\n` +
  `${holdIcon(fuel)} ${vendor}${card ? ` · ${card}` : ''} · ${shortMonth(monthName)}` +
  `${/^\d{4}-\d{2}-\d{2}/.test(txDate || '') ? ` ${txDate.slice(5, 10)}` : ''} · waiting ${parkedHours}h\n` +
  `Reply with the amount, e.g. 52.18.`;
