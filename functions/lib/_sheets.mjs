/**
 * Google Sheets utilities for serverless functions.
 * Serverless equivalent of sheetExpenses.js + sheetApi.js.
 * Files in lib/ are shared modules, not standalone deployed functions.
 */
import { getAccessToken, copyFile, shareWithEmails } from './_drive.mjs';
import { APP_TZ, currentMonthName, currentMonthYear, localToday } from './_time.mjs';
import { AMOUNT_EPSILON, fuzzyNamesMatch } from './_duplicate-match.mjs';
import { MEMORY_SHEET, MEMORY_HEADER, reduceMemoryRows } from './_item-memory.mjs';

const SHEETS_API    = 'https://sheets.googleapis.com/v4/spreadsheets';
const TEMPLATE_ID   = process.env.VITE_TEMPLATE_SHEET_ID;
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '').split(',').map(e => e.trim()).filter(Boolean);

/* ── R3: tiny in-module TTL caches (mirror _drive getAccessToken) ──
   getUserSettings and getCurrentMonthSheetId are read on nearly every bot
   message but change rarely, so caching them per warm instance cuts a Sheets
   round-trip off most messages. Only successful month lookups are cached (a miss
   throws and is not stored), so a newly created month is never served stale. */
const SETTINGS_TTL_MS = 60_000;
const MONTH_TTL_MS     = 5 * 60_000;
let   _settingsCache   = null;                 // { value, expiresAt }
const _monthSheetCache = new Map();            // lowerMonthName -> { sheetId, expiresAt }

export function __clearSheetCaches() {
  _settingsCache = null;
  _monthSheetCache.clear();
}

const SHEET_MAP = {
  'Grocery':       { sheet: 'Grocery' },
  'Misc':          { sheet: 'Misc' },
  'Eating Out':    { sheet: 'Eating Out' },
  'Travel':        { sheet: 'Travel' },
  'Entertainment': { sheet: 'Entertainment' },
  'Thakkali':      { sheet: 'Thakkali' },
  'Investment':    { sheet: 'Investment' },
  'Car Payments':  { sheet: 'Car Payments' },
  'Utilities':     { sheet: 'Utilities' },
  'Rent':          { sheet: 'Rent' },
  'Health':        { sheet: 'Health' },
  'Furniture':     { sheet: 'Furniture' },
  'Holiday':       { sheet: 'Holiday' },
  'Wi-Fi':         { sheet: 'Wi-Fi' },
};

/** The tab a category lives on. A custom category's tab carries its own name. */
const tabFor = (category) => SHEET_MAP[category]?.sheet || String(category || '').trim();

/** Run `fn` holding the tab's write lock (loaded lazily: it needs firebase-admin). */
async function withLock(sheetId, tab, fn) {
  let lock;
  try { lock = (await import('./_sheet-lock.mjs')).withTabLock; }
  catch (e) { console.warn('sheets: write lock unavailable', e?.message); return await fn(); }
  return await lock(sheetId, tab, fn);
}

export function generateUUID(amount) {
  const cents  = Math.round(Math.abs(amount) * 100);
  const random = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  return `tx_${cents}_${random}`;
}

function safeString(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  const trimmed = value.trim();
  if (trimmed.length === 0) return value;
  const c = trimmed.charCodeAt(0);
  if (c === 0x3d || c === 0x2b || c === 0x2d || c === 0x40 ||
      c === 0x0d || c === 0x0a || c === 0x09) {
    return "'" + value;
  }
  return value;
}

async function sheetsRequest(sheetId, path, options = {}) {
  const token = await getAccessToken();
  const res = await fetch(`${SHEETS_API}/${sheetId}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Sheets API (${res.status}): ${err.error?.message || 'unknown'}`);
  }
  return res.json();
}

export async function getCurrentMonthSheetId(monthName) {
  if (!TEMPLATE_ID) throw new Error('VITE_TEMPLATE_SHEET_ID not configured');

  const target = monthName || currentMonthName();
  const cacheKey = target.trim().toLowerCase();

  const cached = _monthSheetCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.sheetId;

  const range = encodeURIComponent("'Months'!A2:B50");
  const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
  const rows = data.values || [];

  for (const row of rows) {
    if (row[0] && row[1] && row[0].trim().toLowerCase() === cacheKey) {
      _monthSheetCache.set(cacheKey, { sheetId: row[1], expiresAt: Date.now() + MONTH_TTL_MS });
      return row[1];
    }
  }

  throw new Error(`No sheet found for month: ${target}`);
}

/**
 * Pass `uuid` to make a retry safe: a uuid already in the sheet is not written again.
 * `action` names the History entry when it isn't a receipt (see RECURRING_ACTION).
 * Without a `sheetId` (the caller's own lookup was refused) it is looked up from `monthName`.
 */
export async function appendExpense({ category, vendor, amount, txDate, sheetId, monthName, paymentMethod = '', channel = 'whatsapp', bookingMethod = '', uuid = generateUUID(amount), action }) {
  const tab = tabFor(category);
  if (!tab) throw new Error(`Unknown category: ${category}`);
  sheetId = sheetId || await getCurrentMonthSheetId(monthName);
  const channelLabel = channel === 'telegram' ? 'Telegram' : 'WhatsApp';

  const month = monthName
    ? monthName.split(' ')[0]
    : new Date().toLocaleString('en-US', { month: 'short', timeZone: APP_TZ });
  const year = (monthName && parseInt(monthName.split(' ')[1])) || currentMonthYear().year;

  const dateVal = txDate || localToday();

  // V2 schema: Travel/Holiday get 8 cols (col G = bookingMethod, col H = uuid);
  // all other categories get 7 cols (col G = uuid). UUID is always last.
  const isTravelCat = category === 'Travel' || category === 'Holiday';
  const row = isTravelCat
    ? [month, year, dateVal, safeString(vendor), amount, safeString(paymentMethod || ''), safeString(bookingMethod || ''), uuid]
    : [month, year, dateVal, safeString(vendor), amount, safeString(paymentMethod || ''), uuid];

  const written = await withLock(sheetId, tab, async () => {
    const tabRef    = escapeSheetRef(tab);
    const dataRange = encodeURIComponent(`'${tabRef}'!A:H`);
    let rows;
    try {
      rows = (await sheetsRequest(sheetId, `/values/${dataRange}?valueRenderOption=FORMULA`)).values || [];
    } catch (e) {
      // How Google says the tab does not exist.
      if (/Unable to parse range/i.test(e.message)) throw new Error(`Unknown category: ${category}`);
      throw e;
    }
    // A custom tab the web app made long ago has no Date column, so this row
    // would land one column off and miss the tab's total.
    if (!SHEET_MAP[category] && String(rows[0]?.[2] || '').trim() !== 'Date') {
      throw new Error(`Unknown category: ${category} (its tab uses an older layout)`);
    }
    if (rows.some(r => r?.includes(uuid))) return false;
    // Find the last row that has actual data (vendor or amount) rather than using
    // values.length, which counts formula-only rows returned by the FORMULA render
    // mode even when they appear visually empty (e.g. =SUM(...) in a totals row).
    let lastDataIdx = 0;
    for (let i = rows.length - 1; i >= 1; i--) {
      const r = rows[i];
      if (r && (r[3] || r[4])) { lastDataIdx = i; break; }
    }
    const nextRow  = lastDataIdx + 2;
    const endCol   = isTravelCat ? 'H' : 'G';
    const rowRange = encodeURIComponent(`'${tabRef}'!A${nextRow}:${endCol}${nextRow}`);
    // RAW preserves the date string as text so Sheets doesn't convert it to a serial number.
    await sheetsRequest(sheetId, `/values/${rowRange}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ values: [row] }),
    });
    return true;
  });
  if (!written) return { uuid, row, sheetId };

  await appendHistory(sheetId, {
    action: action || `${channelLabel} Receipt`,
    category,
    vendor,
    amount,
    uuid,
    txDate: dateVal,
    paymentMethod,
    channel,
    bookingMethod,
  });

  return { uuid, row, sheetId };
}

async function appendHistory(sheetId, { action, category, vendor, amount, uuid, txDate, details, paymentMethod, channel = 'whatsapp', bookingMethod = '' }) {
  const now = new Date().toISOString();
  const channelLabel = channel === 'telegram' ? 'Telegram' : 'WhatsApp';
  // Bot 8-col layout preserved (uuid@6, user@7 — getRecentExpenses detects this),
  // padded so paymentMethod lands at col K (index 10) for the Cards tab/summary.
  const row = [
    now,
    safeString(action),
    safeString(category),
    safeString(vendor || ''),
    amount,
    details || `Receipt via ${channelLabel}`,
    uuid || '',
    `${channel}-bot`,
    '',
    txDate || '',
    safeString(paymentMethod || ''),
    safeString(bookingMethod || ''),
  ];

  const range = encodeURIComponent("'History'!A1");
  try {
    await sheetsRequest(sheetId, `/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
      method: 'POST',
      body: JSON.stringify({ values: [row] }),
    });
  } catch (e) {
    console.warn('History append failed (non-fatal):', e.message);
  }
}

export async function getTotals(sheetId) {
  const range = encodeURIComponent("'Totals'!A2:G21");
  const data = await sheetsRequest(sheetId, `/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
  const rows = data.values || [];

  const categories = [];
  let salary = null;
  let leftFromSalary = null;

  for (const row of rows) {
    const name      = row[0];
    const spent     = typeof row[1] === 'number' ? row[1] : 0;
    const remaining = typeof row[2] === 'number' ? row[2] : 0;
    const label     = (row[5] || '').toString().toLowerCase();
    const labelVal  = typeof row[6] === 'number' ? row[6] : null;

    if (label.includes('salary received') && labelVal != null) {
      salary = labelVal;
    }
    if (label.includes('left from salary') && labelVal != null) {
      leftFromSalary = labelVal;
    }

    if (name && typeof name === 'string' && name.trim().length > 0) {
      categories.push({
        name: name.trim(),
        spent: Math.round(spent * 100) / 100,
        remaining: Math.round(remaining * 100) / 100,
        budget: Math.round((spent + remaining) * 100) / 100,
      });
    }
  }

  return { categories, salary, leftFromSalary };
}

/**
 * History action written when an expense row is removed. Named once so the
 * writer (deleteExpenseByUUID) and the reader (getRecentExpenses) cannot drift.
 */
export const DELETED_ACTION = 'Deleted';

/** A recurring expense logged ahead of its charge. The web app writes it too (historyActions.js). */
export const RECURRING_ACTION = 'Recurring';
/** The real charge for that row has arrived, so the next one is a separate purchase. */
const RECURRING_CHARGED_ACTION = 'Recurring Charged';

export async function getRecentExpenses(sheetId, limit = 10) {
  const range = encodeURIComponent("'History'!A:J");
  const data = await sheetsRequest(sheetId, `/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
  const rows = data.values || [];
  if (rows.length <= 1) return [];

  // The History tab holds two incompatible row layouts in the same sheet:
  //   • web app (10 cols): … Details, Reserved, User, UUID(8), TxDate(9)
  //   • bot      (8 cols): … Details, UUID(6), 'whatsapp-bot'  (no TxDate)
  // Detect per row: a web row has the uuid at index 8; a bot row only reaches
  // index 6 (so row[8] is undefined and we fall back to index 6).
  // TxDate lives at index 9 in BOTH layouts — the Phase-7 padded bot row writes
  // it too (appendHistory pads index 8 to '' so the uuid stays at 6). Only the
  // legacy 8-col bot row genuinely lacks it, and there row[9] is undefined.
  const mapped = rows.slice(1)
    .map(row => {
      const isWebLayout = row[8] != null && row[8] !== '';
      return {
        timestamp: row[0] || '',
        action:    row[1] || '',
        category:  row[2] || '',
        vendor:    row[3] || '',
        amount:    typeof row[4] === 'number' ? row[4] : null,
        uuid:      (isWebLayout ? row[8] : row[6]) || '',
        txDate:    row[9] || '',
      };
    })
    // A real expense entry always carries a uuid + amount; admin actions
    // (budget/category changes, renames) never write a uuid. Delete markers DO
    // carry one and are kept here on purpose — they are what removes the
    // expense below, and a marker for a row we could not re-read first may
    // have no amount.
    .filter(e => e.uuid && (e.amount || e.action === DELETED_ACTION))
    .reverse();

  // Rows created as a recurring expense whose real charge hasn't arrived yet.
  const uuidsWith = (action) => new Set(mapped.filter(e => e.action === action).map(e => e.uuid));
  const recurring = uuidsWith(RECURRING_ACTION);
  for (const uuid of uuidsWith(RECURRING_CHARGED_ACTION)) recurring.delete(uuid);

  // The History log is append-only, so an edited expense appears as a later
  // row with the same uuid. Keep the newest occurrence per uuid.
  const seen = new Set();
  const deduped = [];
  for (const e of mapped) {
    if (seen.has(e.uuid)) continue;
    seen.add(e.uuid);   // claim the uuid BEFORE the delete check, so an older
                        // entry for it cannot resurrect a deleted expense
    if (e.action === DELETED_ACTION) continue;
    deduped.push(recurring.has(e.uuid) ? { ...e, awaitingCharge: true } : e);
  }
  return deduped.slice(0, limit);
}

// Find the 0-indexed row holding the UUID in one tab. The UUID column has
// moved over time (legacy 6-col schema: F; current: G; Travel/Holiday: H),
// so match F–H. UUIDs are 'tx_…' strings — no collision with card names (F)
// or booking methods (G on Travel/Holiday).
async function findRowByUUID(sheetId, sheetTab, uuid) {
  const range = encodeURIComponent(`'${escapeSheetRef(sheetTab)}'!F:H`);
  const data = await sheetsRequest(sheetId, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
  const rows = data.values || [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || [];
    if (r[0] === uuid || r[1] === uuid || r[2] === uuid) return i;
  }
  return -1;
}

/**
 * Locate the row carrying `uuid`, trying the category's expected tab first and
 * then every other tab — the dashboard's "move to category" keeps the UUID but
 * relocates the row, so a bot-logged expense may live elsewhere by now.
 *
 * @returns { sheetTab, rowIndex } — rowIndex is 0-based into the tab's values
 *          (sheet row = rowIndex + 1), or -1 when not found anywhere.
 */
async function locateExpenseRow({ category, uuid, sheetId }) {
  const ownTab = tabFor(category);
  if (!ownTab) throw new Error(`Unknown category: ${category}`);

  let sheetTab = ownTab;
  let rowIndex = await findRowByUUID(sheetId, sheetTab, uuid);

  if (rowIndex === -1) {
    const otherTabs = [...new Set(Object.values(SHEET_MAP).map(c => c.sheet))]
      .filter(t => t !== ownTab);
    for (const tab of otherTabs) {
      rowIndex = await findRowByUUID(sheetId, tab, uuid);
      if (rowIndex !== -1) { sheetTab = tab; break; }
    }
  }

  return { sheetTab, rowIndex };
}

/** Is this expense still on the sheet, in whatever category it now lives? */
export async function expenseRowExists({ category, uuid, sheetId }) {
  return (await locateExpenseRow({ category, uuid, sheetId })).rowIndex !== -1;
}

/** Names a merchant bills under that share no word with the name people file it as. */
const BILLED_AS = [['claude', 'anthropic']];

function sameMerchant(a, b) {
  if (fuzzyNamesMatch(a, b)) return true;
  const has = (name, word) => String(name || '').toLowerCase().includes(word);
  return BILLED_AS.some(([x, y]) => (has(a, x) && has(b, y)) || (has(a, y) && has(b, x)));
}

/** Tax or a small price change moves a subscription by cents: allow 2%, at most $1. */
const recurringTolerance = (amount) => Math.max(AMOUNT_EPSILON, Math.min(1, amount * 0.02));

/**
 * A new month's sheet starts with the recurring expenses already in it, so the
 * real charge later that month must not be added again. When one is waiting for
 * this charge, give its row the real date and return it; otherwise return null
 * and the caller logs the charge as usual. Never throws, for the same reason.
 *
 * `recent` is getRecentExpenses' output for the whole month, read here if absent.
 */
export async function matchRecurringCharge({ uuid, vendor, amount, txDate, sheetId, monthName, recent }) {
  try {
    sheetId = sheetId || await getCurrentMonthSheetId(monthName);
    recent = recent || await getRecentExpenses(sheetId, Infinity);
    if (uuid && recent.some(e => e.uuid === uuid)) return null; // already logged by an earlier attempt

    for (const e of recent.filter(r => r.awaitingCharge && sameMerchant(r.vendor, vendor))) {
      const { sheetTab, rowIndex } = await locateExpenseRow({ category: e.category, uuid: e.uuid, sheetId });
      if (rowIndex === -1) continue;
      // The row, not History: the amount may have been edited since.
      const cell = (ref) => encodeURIComponent(`'${escapeSheetRef(sheetTab)}'!${ref}`);
      const row = rowIndex + 1;
      const [logged] = (await sheetsRequest(sheetId, `/values/${cell(`C${row}:E${row}`)}?valueRenderOption=UNFORMATTED_VALUE`)).values || [];
      if (typeof logged?.[2] !== 'number' || Math.abs(logged[2] - amount) > recurringTolerance(logged[2])) continue;

      await sheetsRequest(sheetId, `/values/${cell(`C${row}`)}?valueInputOption=RAW`, {
        method: 'PUT',
        body: JSON.stringify({ values: [[txDate]] }),
      });
      await appendHistory(sheetId, {
        action: RECURRING_CHARGED_ACTION, category: sheetTab, vendor: logged[1], amount: logged[2],
        uuid: e.uuid, txDate, channel: 'wallet', details: `Charged as ${vendor} $${Number(amount).toFixed(2)}`,
      });
      return { category: sheetTab, vendor: logged[1], amount: logged[2] };
    }
  } catch (e) {
    console.warn('matchRecurringCharge failed, logging the charge as usual:', e?.message);
  }
  return null;
}

/**
 * Overwrite just the amount (column E) of an existing expense row, found by
 * UUID. Used by the bot's item-level split correction, which shifts one line
 * item's amount between two aggregated category rows without deleting/rewriting
 * them — the UUIDs stay stable so UNDO still maps. Column E holds the amount in
 * both the 7-col and the 8-col (Travel/Holiday) row variants.
 */
export async function updateExpenseAmountByUUID({ category, uuid, sheetId, amount }) {
  const { sheetTab, rowIndex } = await locateExpenseRow({ category, uuid, sheetId });
  if (rowIndex === -1) throw new Error(`Row with UUID ${uuid} not found`);

  const range = encodeURIComponent(`'${escapeSheetRef(sheetTab)}'!E${rowIndex + 1}`);
  // RAW, matching appendExpense — the amount is a number, no formula coercion.
  await sheetsRequest(sheetId, `/values/${range}?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values: [[amount]] }),
  });
  return { sheetTab, rowIndex };
}

export async function deleteExpenseByUUID({ category, uuid, sheetId }) {
  // locateExpenseRow validates the category and finds the row across tabs.
  const { sheetTab, rowIndex } = await locateExpenseRow({ category, uuid, sheetId });
  if (rowIndex === -1) throw new Error(`Row with UUID ${uuid} not found`);

  const meta = await sheetsRequest(sheetId, '?fields=sheets.properties');
  const sheet = meta.sheets.find(s => s.properties.title === sheetTab);
  if (!sheet) throw new Error(`Sheet tab not found: ${sheetTab}`);

  // Read the row before it goes, so the History marker can carry what was
  // removed rather than just an id.
  let removed = [];
  try {
    const range = encodeURIComponent(`'${escapeSheetRef(sheetTab)}'!A${rowIndex + 1}:H${rowIndex + 1}`);
    removed = (await sheetsRequest(sheetId, `/values/${range}?valueRenderOption=UNFORMATTED_VALUE`)).values?.[0] || [];
  } catch (e) {
    console.warn('deleteExpenseByUUID: could not read row before delete', e.message);
  }

  await sheetsRequest(sheetId, ':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({
      requests: [{
        deleteDimension: {
          range: {
            sheetId: sheet.properties.sheetId,
            dimension: 'ROWS',
            startIndex: rowIndex,
            endIndex: rowIndex + 1,
          },
        },
      }],
    }),
  });

  // History is append-only and deletes previously left no trace carrying the
  // uuid, so getRecentExpenses kept returning the original row forever — the
  // expense was gone from its tab but still visible to duplicate detection,
  // vendor-history and card inference. This marker is the newest entry for the
  // uuid, which is what getRecentExpenses keys on to drop it.
  await appendHistory(sheetId, {
    action: DELETED_ACTION,
    category: sheetTab,
    vendor: removed[3] || '',
    amount: removed[4] ?? 0,
    uuid,
    txDate: removed[2] || '',
    details: 'Expense deleted',
  });
}

export async function writeSalaryAmount(sheetId, amount) {
  const range = encodeURIComponent("'Totals'!A1:J30");
  const data = await sheetsRequest(sheetId, `/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
  const rows = data.values || [];

  let salaryRowNum = -1;
  for (let i = 0; i < rows.length; i++) {
    const label = (rows[i][5] || '').toString().toLowerCase();
    if (label.includes('salary received')) {
      salaryRowNum = i + 1;
      break;
    }
  }
  if (salaryRowNum < 0) throw new Error('Salary row not found in Totals');

  const cell = encodeURIComponent(`'Totals'!G${salaryRowNum}`);
  await sheetsRequest(sheetId, `/values/${cell}?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ values: [[amount]] }),
  });

  await appendHistory(sheetId, {
    action: 'Budget Updated',
    category: 'Salary',
    amount,
    details: `Salary set to $${Number(amount).toFixed(2)} via WhatsApp`,
  });
}

export async function writeBudgetAmount(sheetId, categoryName, amount) {
  const range = encodeURIComponent("'Totals'!A2:C21");
  const data = await sheetsRequest(sheetId, `/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
  const rows = data.values || [];

  let catRowNum = -1;
  for (let i = 0; i < rows.length; i++) {
    const name = (rows[i][0] || '').toString().trim();
    if (name.toLowerCase() === categoryName.trim().toLowerCase()) {
      catRowNum = i + 2;
      break;
    }
  }
  if (catRowNum < 0) throw new Error(`Category "${categoryName}" not found in Totals`);

  const cell = encodeURIComponent(`'Totals'!C${catRowNum}`);
  await sheetsRequest(sheetId, `/values/${cell}?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ values: [[`=${Number(amount) || 0}-B${catRowNum}`]] }),
  });

  await appendHistory(sheetId, {
    action: 'Budget Updated',
    category: categoryName,
    amount,
    details: `Budget set to $${Number(amount).toFixed(2)} via WhatsApp`,
  });
}

function escapeSheetRef(name) {
  return String(name).replace(/'/g, "''");
}

function escapeFormulaString(name) {
  return String(name).replace(/"/g, '""');
}

export async function addCategory(sheetId, { name, budget, type }) {
  // Step 1: Create detail sheet tab with headers + SUM formula
  await sheetsRequest(sheetId, ':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({
      requests: [{ addSheet: { properties: { title: name } } }],
    }),
  });

  const headerRange = encodeURIComponent(`'${escapeSheetRef(name)}'!A1:E1`);
  await sheetsRequest(sheetId, `/values/${headerRange}?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ values: [['Month', 'Year', 'Date', 'Description', 'Amount']] }),
  });

  const sumRange = encodeURIComponent(`'${escapeSheetRef(name)}'!F1`);
  await sheetsRequest(sheetId, `/values/${sumRange}?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ values: [['=SUM(E2:E1000)']] }),
  });

  // Step 2: Add row to Totals (name, 0 spent, =budget-B{row} remaining)
  const totalsRange = encodeURIComponent("'Totals'!A2:A21");
  const totalsData = await sheetsRequest(sheetId, `/values/${totalsRange}?valueRenderOption=FORMATTED_VALUE`);
  const filledRows = totalsData.values || [];

  if (filledRows.length >= 20) throw new Error('Totals sheet is full (max 20 categories).');

  const existing = filledRows.map(r => (r[0] || '').toLowerCase());
  if (existing.includes(name.toLowerCase())) throw new Error(`Category "${name}" already exists.`);

  const rowNum = filledRows.length + 2;
  const writeRange = encodeURIComponent(`'Totals'!A${rowNum}:C${rowNum}`);
  await sheetsRequest(sheetId, `/values/${writeRange}?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ values: [[safeString(name), 0, `=${Number(budget) || 0}-B${rowNum}`]] }),
  });

  // Step 3: Link detail sheet to Totals col B (spent = detail sheet total)
  const linkRange = encodeURIComponent(`'Totals'!B${rowNum}`);
  await sheetsRequest(sheetId, `/values/${linkRange}?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ values: [[`='${escapeSheetRef(name)}'!F1`]] }),
  });

  // Step 4: Add to 50/30/20 sheet
  const TYPE_COLS = {
    need:   { desc: 'A', amt: 'B' },
    want:   { desc: 'D', amt: 'E' },
    saving: { desc: 'G', amt: 'H' },
  };
  const cols = TYPE_COLS[type || 'want'];
  if (cols) {
    const colRange = encodeURIComponent(`'50/30/20'!${cols.desc}2:${cols.desc}10`);
    const colData = await sheetsRequest(sheetId, `/values/${colRange}?valueRenderOption=FORMATTED_VALUE`).catch(() => ({ values: [] }));
    const filled = colData.values || [];
    if (filled.length < 9) {
      const r = filled.length + 2;
      const descCell = encodeURIComponent(`'50/30/20'!${cols.desc}${r}`);
      await sheetsRequest(sheetId, `/values/${descCell}?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        body: JSON.stringify({ values: [[safeString(name)]] }),
      });
      const amtCell = encodeURIComponent(`'50/30/20'!${cols.amt}${r}`);
      await sheetsRequest(sheetId, `/values/${amtCell}?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        body: JSON.stringify({ values: [[`=SUMIF(Totals!A:A,"${escapeFormulaString(name)}",Totals!B:B)`]] }),
      });
    }
  }

  // Step 5: Update UserSettings in template to persist custom category
  await addCategoryToUserSettings(name);

  await appendHistory(sheetId, {
    action: 'Category Added',
    category: name,
    amount: budget,
    details: `Custom category "${name}" added via WhatsApp (${type || 'want'}, budget $${Number(budget).toFixed(2)})`,
  });
}

// ── Month creation helpers ─────────────────────────────────────────────────

async function deleteMonthsTabFromSheet(sheetId) {
  const meta = await sheetsRequest(sheetId, '?fields=sheets.properties');
  const monthsSheet = (meta.sheets || []).find(s => s.properties?.title === 'Months');
  if (!monthsSheet) return;
  await sheetsRequest(sheetId, ':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({
      requests: [{ deleteSheet: { sheetId: monthsSheet.properties.sheetId } }],
    }),
  });
}

async function updateMonthColumnsInSheet(newSheetId, monthName) {
  const parts = monthName.split(' ');
  const month = parts[0];
  const year = parts[1] || '';
  const uniqueSheets = [...new Set(Object.values(SHEET_MAP).map(c => c.sheet))];

  for (const sheetName of uniqueSheets) {
    try {
      const range = encodeURIComponent(`'${sheetName}'`);
      const data = await sheetsRequest(newSheetId, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
      const rows = data.values || [];

      const updates = [];
      rows.slice(1).forEach((row, i) => {
        const hasContent = row.some((cell, ci) => ci >= 2 && cell !== '' && cell != null);
        if (!hasContent) return;
        updates.push({
          range: `'${sheetName}'!A${i + 2}:B${i + 2}`,
          values: [[month, year]],
        });
      });

      if (updates.length === 0) continue;

      await sheetsRequest(newSheetId, '/values:batchUpdate', {
        method: 'POST',
        body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: updates }),
      });
    } catch (e) {
      console.warn(`updateMonthColumns: skipped ${sheetName}`, e.message);
    }
  }
}

async function clearNotesCellInSheet(sheetId) {
  try {
    const range = encodeURIComponent("'Totals'!I4");
    await sheetsRequest(sheetId, `/values/${range}:clear`, { method: 'POST' });
  } catch { /* non-critical */ }
}

const TRAVEL_SHEETS = new Set(['Travel', 'Holiday']);

async function writeV2HeadersToSheet(sheetId) {
  const uniqueSheets = [...new Set(Object.values(SHEET_MAP).map(c => c.sheet))];
  const data = uniqueSheets.map(sheetName => {
    const isTravel = TRAVEL_SHEETS.has(sheetName);
    return {
      range: isTravel ? `'${sheetName}'!A1:H1` : `'${sheetName}'!A1:G1`,
      values: [isTravel
        ? ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'Booking Method', 'UUID']
        : ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'UUID']],
    };
  });
  try {
    await sheetsRequest(sheetId, '/values:batchUpdate', {
      method: 'POST',
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
    });
    // Clear stale template rows 2-20 so named table definitions don't push
    // new :append writes past the template rows.
    const clearRanges = uniqueSheets.map(s => `'${s}'!A2:H20`);
    await sheetsRequest(sheetId, '/values:batchClear', {
      method: 'POST',
      body: JSON.stringify({ ranges: clearRanges }),
    });
  } catch (e) {
    console.warn('writeV2HeadersToSheet: failed (non-fatal)', e.message);
  }
}

async function registerMonth(monthName, sheetId) {
  const range = encodeURIComponent("'Months'!A:B");
  await sheetsRequest(TEMPLATE_ID, `/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    body: JSON.stringify({ values: [[monthName, sheetId]] }),
  });
}

export async function checkMonthExists(monthName) {
  try {
    await getCurrentMonthSheetId(monthName);
    return true;
  } catch {
    return false;
  }
}

export async function getLatestMonthData() {
  if (!TEMPLATE_ID) throw new Error('VITE_TEMPLATE_SHEET_ID not configured');
  const range = encodeURIComponent("'Months'!A2:B50");
  const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
  const rows = (data.values || []).filter(r => r[0] && r[1]);

  if (rows.length === 0) return null;

  rows.sort((a, b) => {
    const toDate = name => { try { return new Date(`${name} 1`).getTime(); } catch { return 0; } };
    return toDate(b[0]) - toDate(a[0]);
  });

  const totals = await getTotals(rows[0][1]);

  return {
    monthName: rows[0][0],
    sheetId: rows[0][1],
    salary: totals.salary,
    budgets: totals.categories,
  };
}

export async function getUserSettings() {
  // R3: cache the default-household lookup (the bot's hot path); leave the
  // per-email variant below uncached since it's keyed by arbitrary emails.
  if (_settingsCache && _settingsCache.expiresAt > Date.now()) return _settingsCache.value;

  let value = {};
  if (TEMPLATE_ID && ALLOWED_EMAILS.length > 0) {
    value = await getUserSettingsByEmail(ALLOWED_EMAILS[0]);
  }

  _settingsCache = { value, expiresAt: Date.now() + SETTINGS_TTL_MS };
  return value;
}

// Per-requester settings lookup (e.g. wallet-webhook, where the request carries
// the email of whichever household member's phone triggered it). Unlike
// getUserSettings(), this does NOT fall back to ALLOWED_EMAILS[0] — each user's
// row is isolated, matching how the web app's useSettings(user.email, ...) works.
export async function getUserSettingsByEmail(email) {
  if (!TEMPLATE_ID || !email) return {};
  const range = encodeURIComponent("'UserSettings'!A:B");
  const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
  const rows = data.values || [];
  const row = rows.find(r => r[0] === email);
  if (!row) return {};
  try { return JSON.parse(row[1] || '{}'); } catch { return {}; }
}

export async function createMonth({ monthName, salary, budgetChanges }) {
  const { id: newSheetId } = await copyFile(TEMPLATE_ID, monthName);

  await deleteMonthsTabFromSheet(newSheetId);
  await updateMonthColumnsInSheet(newSheetId, monthName);
  await writeV2HeadersToSheet(newSheetId);
  await clearNotesCellInSheet(newSheetId);

  const settings = await getUserSettings();
  const customCats = settings.customCategories || [];
  for (const catName of customCats) {
    if (!SHEET_MAP[catName]) {
      try {
        const catBudget = budgetChanges?.[catName] || 0;
        await addCategory(newSheetId, { name: catName, budget: catBudget, type: 'want' });
      } catch (e) {
        console.warn(`createMonth: custom category "${catName}" failed:`, e.message);
      }
    }
  }

  if (salary && salary > 0) {
    await writeSalaryAmount(newSheetId, salary);
  }

  if (budgetChanges) {
    for (const [cat, amt] of Object.entries(budgetChanges)) {
      try {
        await writeBudgetAmount(newSheetId, cat, amt);
      } catch (e) {
        console.warn(`createMonth: budget for "${cat}" failed:`, e.message);
      }
    }
  }

  await shareWithEmails(newSheetId, ALLOWED_EMAILS);
  await registerMonth(monthName, newSheetId);

  return { sheetId: newSheetId };
}

/**
 * Persist a learned "vendor → category" smart rule.
 *
 * Writes into the same `settings.smartRules` array the Settings UI edits, so a
 * rule the bot learned is managed, renamed or deleted exactly like one typed by
 * hand — no second store, no new surface to maintain.
 *
 * Returns 'added', 'exists' (a rule already covered the vendor — benign), or
 * 'failed'. The three are kept apart because only 'failed' is worth reporting:
 * collapsing them into a boolean would either hide a real loss or cry wolf on a
 * no-op. Never throws — failing to learn must not break the correction the user
 * actually asked for.
 */
export async function addSmartRule(pattern, category) {
  if (!TEMPLATE_ID || ALLOWED_EMAILS.length === 0) return 'failed';
  const clean = String(pattern || '').trim();
  if (!clean || !category) return 'failed';

  try {
    const range = encodeURIComponent("'UserSettings'!A:B");
    const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
    const rows = data.values || [];

    const rowIndex = rows.findIndex(r => r[0] === ALLOWED_EMAILS[0]);
    if (rowIndex < 0) return 'failed';

    const settings = JSON.parse(rows[rowIndex][1] || '{}');
    const rules = settings.smartRules || [];
    if (rules.some(r => r.pattern?.toLowerCase().trim() === clean.toLowerCase())) return 'exists';

    rules.push({ id: `learned-${Date.now()}`, pattern: clean, category });
    settings.smartRules = rules;

    const writeRange = encodeURIComponent(`'UserSettings'!B${rowIndex + 1}`);
    await sheetsRequest(TEMPLATE_ID, `/values/${writeRange}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ values: [[JSON.stringify(settings)]] }),
    });

    // The settings read is cached for the bot's hot path; without this the rule
    // would not take effect until the TTL expired.
    _settingsCache = null;
    return 'added';
  } catch (e) {
    console.warn('addSmartRule failed (non-fatal):', e.message);
    return 'failed';
  }
}

async function addCategoryToUserSettings(categoryName) {
  if (!TEMPLATE_ID || ALLOWED_EMAILS.length === 0) return;
  const userId = ALLOWED_EMAILS[0];

  try {
    const range = encodeURIComponent("'UserSettings'!A:B");
    const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
    const rows = data.values || [];

    const rowIndex = rows.findIndex(r => r[0] === userId);
    if (rowIndex < 0) return;

    const settings = JSON.parse(rows[rowIndex][1] || '{}');
    const customs = settings.customCategories || [];
    if (customs.some(c => c.toLowerCase() === categoryName.toLowerCase())) return;

    customs.push(categoryName);
    settings.customCategories = customs;

    const writeRange = encodeURIComponent(`'UserSettings'!B${rowIndex + 1}`);
    await sheetsRequest(TEMPLATE_ID, `/values/${writeRange}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ values: [[JSON.stringify(settings)]] }),
    });
  } catch (e) {
    console.warn('addCategoryToUserSettings failed (non-fatal):', e.message);
  }
}

/* ── Item memory: the append-only line-item → category log ──────────────────
   Server side of src/sheetItemMemory.js. Same tab in the same template
   spreadsheet, so a lesson taught through Telegram is read back by the
   dashboard and vice versa — that shared log is the entire point.

   Keyed by ALLOWED_EMAILS[0], matching getUserSettings() and
   addCategoryToUserSettings(): the bot has no per-message email, so it acts as
   the primary household member. A second household member splitting via
   Telegram teaches the primary's memory, which is the same assumption the
   bot's settings already make. */

/** The identity the bot writes memory under. Empty when unconfigured. */
export function memoryUserId() {
  return ALLOWED_EMAILS[0] || '';
}

let _memorySheetReady = false;

async function ensureMemorySheet() {
  if (_memorySheetReady) return;
  const meta = await sheetsRequest(TEMPLATE_ID, '?fields=sheets.properties.title');
  const exists = (meta.sheets || []).some(s => s.properties?.title === MEMORY_SHEET);
  if (!exists) {
    await sheetsRequest(TEMPLATE_ID, ':batchUpdate', {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: MEMORY_SHEET } } }] }),
    });
    const range = encodeURIComponent(`'${MEMORY_SHEET}'!A1:G1`);
    await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ values: [MEMORY_HEADER] }),
    });
  }
  _memorySheetReady = true;
}

/**
 * Raw log rows, header included. Returns [] on any failure — a missing memory
 * must degrade to "ask the user", never break a receipt the bot is mid-way
 * through processing.
 */
export async function fetchItemMemoryRows() {
  if (!TEMPLATE_ID) return [];
  try {
    await ensureMemorySheet();
    const range = encodeURIComponent(`'${MEMORY_SHEET}'!A:G`);
    const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}`);
    return data.values || [];
  } catch (e) {
    console.warn('fetchItemMemoryRows failed (non-fatal):', e.message);
    return [];
  }
}

/** Rows collapsed to a newest-wins lookup map for the bot's user. */
export async function getItemMemory() {
  return reduceMemoryRows(await fetchItemMemoryRows(), memoryUserId());
}

/** Append rows to the log. Never throws — a lost lesson costs one tap later. */
export async function appendItemMemory(rows) {
  if (!rows?.length || !TEMPLATE_ID) return false;
  try {
    await ensureMemorySheet();
    const range = encodeURIComponent(`'${MEMORY_SHEET}'!A:G`);
    await sheetsRequest(
      TEMPLATE_ID,
      `/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { method: 'POST', body: JSON.stringify({ values: rows }) }
    );
    return true;
  } catch (e) {
    console.warn('appendItemMemory failed (non-fatal):', e.message);
    return false;
  }
}

/**
 * Merge transaction notes into the settings blob (read-modify-write, same shape
 * as addCategoryToUserSettings).
 *
 * The bot never wrote notes before, so a Telegram-split transaction showed up in
 * the dashboard as a bare "Costco $84.12" with no record of what was in it. It
 * also had no splitId, which is what lets a later category move re-teach the
 * items — so bot splits were unteachable after the fact. Both are fixed by
 * writing the same note shape the web split writes.
 */
export async function mergeTransactionNotes(notes) {
  if (!TEMPLATE_ID || !notes || Object.keys(notes).length === 0) return false;
  const userId = memoryUserId();
  if (!userId) return false;

  try {
    const range = encodeURIComponent("'UserSettings'!A:B");
    const data = await sheetsRequest(TEMPLATE_ID, `/values/${range}?valueRenderOption=FORMATTED_VALUE`);
    const rows = data.values || [];
    const rowIndex = rows.findIndex(r => r[0] === userId);
    if (rowIndex < 0) return false;

    const settings = JSON.parse(rows[rowIndex][1] || '{}');
    // Merge in new notes; a null value deletes that key. The bot's item-level
    // split correction changes a row's amount, which changes its amount-based
    // note key — without deletion the stale key would orphan and accrete in
    // this single 50,000-char settings cell. No other caller passes null.
    const merged = { ...(settings.transactionNotes || {}) };
    for (const [k, v] of Object.entries(notes)) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    settings.transactionNotes = merged;

    const writeRange = encodeURIComponent(`'UserSettings'!B${rowIndex + 1}`);
    await sheetsRequest(TEMPLATE_ID, `/values/${writeRange}?valueInputOption=RAW`, {
      method: 'PUT',
      body: JSON.stringify({ values: [[JSON.stringify(settings)]] }),
    });
    _settingsCache = null; // the blob just changed under the TTL cache
    return true;
  } catch (e) {
    console.warn('mergeTransactionNotes failed (non-fatal):', e.message);
    return false;
  }
}
