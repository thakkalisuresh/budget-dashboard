import { getCustomCategories } from './customCategories.js';
import { BUILT_IN_SHEET_MAP } from './fetchDetail.js';

export const SHEET_MAP = {
  'Grocery':       { sheet: 'Grocery',       descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Misc':          { sheet: 'Misc',          descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Eating Out':    { sheet: 'Eating Out',    descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Travel':        { sheet: 'Travel',        descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Entertainment': { sheet: 'Entertainment', descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Thakkali':      { sheet: 'Thakkali',      descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Investment':    { sheet: 'Investment',    descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Car Payments':  { sheet: 'Car Payments',  descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Utilities':     { sheet: 'Utilities',     descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Utilties':      { sheet: 'Utilities',     descCol: 2, amtCol: 3,  uuidStartCol: 4  }, // intentional misspelling — some sheets use this legacy name
  'Rent':          { sheet: 'Rent',          descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Health':        { sheet: 'Health',        descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Furniture':     { sheet: 'Furniture',     descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Holiday':       { sheet: 'Holiday',       descCol: 2, amtCol: 3,  uuidStartCol: 4  },
  'Wi-Fi':         { sheet: 'Wi-Fi',         descCol: 2, amtCol: 3,  uuidStartCol: 4  },
};

export const CATEGORIES = [
  'Grocery', 'Eating Out', 'Misc', 'Travel', 'Thakkali', 'Entertainment',
  'Investment', 'Car Payments', 'Utilities', 'Rent', 'Health', 'Furniture', 'Holiday', 'Wi-Fi',
];

export const colLetter = (i) => String.fromCharCode(65 + i);

export function getEffectiveSheetMap() {
  return { ...SHEET_MAP, ...getCustomCategories() };
}

export function getAllCategoryNames() {
  return Object.keys(getEffectiveSheetMap());
}

/**
 * One category name per tab, for anything that reads every tab. The map also
 * holds old misspellings of a tab's name; reading by those too would count its
 * rows twice.
 */
export function getTabCategories() {
  const seen = new Set();
  return Object.entries(getEffectiveSheetMap())
    .filter(([, { sheet }]) => !seen.has(sheet) && seen.add(sheet))
    .map(([name]) => name);
}

/** Every name for the tab `category` is on, including old misspellings. */
export function namesForSameTab(category) {
  const map = getEffectiveSheetMap();
  if (!map[category]) return [category];
  return Object.keys(map).filter(name => map[name].sheet === map[category].sheet);
}

export function safeText(value) {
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

export function escapeSheetRef(name) {
  return String(name).replace(/'/g, "''");
}

export function escapeFormulaString(name) {
  return String(name).replace(/"/g, '""');
}

// ─── Date utilities ───────────────────────────────────────────────────────────

/** Today where the user is. (toISOString is UTC: already tomorrow on a US evening.) */
export function todayIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Google Sheets stores dates as serial numbers when written with USER_ENTERED
 * value input option. The epoch is December 30, 1899 (accounting for the
 * spreadsheet bug where 1900 is treated as a leap year).
 * Converts a Sheets serial number → 'YYYY-MM-DD' ISO string.
 */
export function sheetsSerialToISO(serial) {
  const d = new Date(Date.UTC(1899, 11, 30) + serial * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * Parse a raw cell value from Google Sheets into a 'YYYY-MM-DD' string.
 * Handles three cases:
 *   - Already ISO string '2026-06-01' → returned as-is
 *   - Serial number 46174 (number or numeric string) → converted to ISO
 *   - Empty / null → ''
 */
export function parseSheetDate(raw) {
  if (!raw && raw !== 0) return '';
  if (typeof raw === 'number') return sheetsSerialToISO(raw);
  const s = String(raw).trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;          // already ISO
  if (/^\d+$/.test(s)) return sheetsSerialToISO(Number(s)); // numeric string serial
  return s;
}

// Defensive: only a non-empty string is a valid transaction date; anything else
// (null, boolean, number) falls back to today. Guards the date cell against
// callers passing the wrong positional arg.
export function coerceTxDate(txDate) {
  return (typeof txDate === 'string' && txDate.trim()) ? txDate : todayIso();
}

export function formatTxDate(dateStr) {
  if (!dateStr) return '';
  try {
    const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
        .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        .replace(',', '');
    }
    return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).replace(',', '');
  } catch { return String(dateStr); }
}

const _MONTH_ABBR = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

/** 'YYYY-MM-DD' for a real calendar date, else null (rejects Feb 30, month 13). */
function isoIfValid(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

/**
 * A date as printed on a statement or receipt → 'YYYY-MM-DD', or null if it
 * can't be read. Slash dates are US order.
 *
 * PDF statements often print no year. With `monthName` ("June 2026") the year is
 * the one that puts the date closest to that month; without it, the most recent
 * past occurrence.
 */
export function normalizeStatementDate(dateStr, monthName = '') {
  const s = String(dateStr || '').trim();
  let y, m, d;
  let match;
  if ((match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
    [, y, m, d] = match;
  } else if ((match = s.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}|\d{2}))?$/))) {
    [, m, d, y] = match;
  } else if ((match = s.match(/^([a-z]{3,9})\.? (\d{1,2})(?:,? (\d{4}))?$/i))) {
    m = _MONTH_ABBR.indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
    [, , d, y] = match;
  } else {
    return null;
  }
  m = Number(m);
  d = Number(d);
  if (y) return isoIfValid(y.length === 2 ? 2000 + Number(y) : Number(y), m, d);

  const [refMonth, refYear] = String(monthName).trim().split(/\s+/);
  const refIdx = _MONTH_ABBR.indexOf((refMonth || '').slice(0, 3).toLowerCase());
  if (refIdx >= 0 && Number(refYear)) {
    const gap = m - 1 - refIdx;
    return isoIfValid(Number(refYear) + (gap > 6 ? -1 : gap < -6 ? 1 : 0), m, d);
  }
  const thisYear = isoIfValid(new Date().getFullYear(), m, d);
  return thisYear && thisYear <= todayIso() ? thisYear : isoIfValid(new Date().getFullYear() - 1, m, d);
}

// ─── Schema detection (v1 vs v2) ─────────────────────────────────────────────

const _V2_MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

export function isV2EligibleMonth(monthName) {
  if (!monthName) return true;
  const parts = String(monthName).trim().split(/\s+/);
  const mIdx = _V2_MONTHS.findIndex(m => m.toLowerCase() === (parts[0] || '').toLowerCase());
  const yr = parseInt(parts[1], 10);
  if (mIdx < 0 || isNaN(yr)) return true;
  return yr > 2026 || (yr === 2026 && mIdx >= 5);
}

export function detectV2(values, monthName = '') {
  return isV2EligibleMonth(monthName) &&
    Array.isArray(values) && Array.isArray(values[0]) &&
    String(values[0][2] || '').trim() === 'Date';
}

// ─── Formula helpers ─────────────────────────────────────────────────────────

export function parseAmounts(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === '') return [];
  const str = String(rawValue).replace(/[$,]/g, '').trim();
  if (str.startsWith('=')) {
    return str.slice(1).split('+').map(v => parseFloat(v.trim())).filter(v => !isNaN(v) && v > 0);
  }
  const num = parseFloat(str);
  return isNaN(num) || num <= 0 ? [] : [num];
}

export function buildFormula(amounts) {
  if (amounts.length === 0) return '';
  if (amounts.length === 1) return String(amounts[0]);
  return '=' + amounts.join('+');
}

// ─── Transaction UUID ────────────────────────────────────────────────────────

export function generateTransactionUUID(amount) {
  const cents  = Math.round(Math.abs(amount) * 100);
  const random = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  return `tx_${cents}_${random}`;
}

export function uuidStart(config) {
  return config.uuidStartCol ?? (config.amtCol + 1);
}

// ─── Fuzzy matching ──────────────────────────────────────────────────────────

export function fuzzyNamesMatch(a, b) {
  if (!a || !b) return false;
  const clean = s => s.toLowerCase().trim().replace(/[^a-z0-9\s]/g, '');
  const ca = clean(a);
  const cb = clean(b);
  if (ca === cb) return true;
  if (cb.includes(ca) || ca.includes(cb)) return true;
  const words = s => s.split(/\s+/).filter(w => w.length >= 4);
  const wa = words(ca);
  const wb = words(cb);
  return wa.some(w => wb.some(x => x.includes(w) || w.includes(x)));
}
