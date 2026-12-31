// ════════════════════════════════════════════════════════════════════════════
// monthList.js — pure rules about the list of month sheets: how it is ordered,
// which month opens by default, and which month a dated purchase belongs to.
// ════════════════════════════════════════════════════════════════════════════

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/** "April 2026" → a sortable number (year * 12 + month index), or null. */
function monthOrdinal(name) {
  const [month, year] = String(name || '').trim().toLowerCase().split(/\s+/);
  const idx = MONTH_NAMES.indexOf(month);
  const yr = parseInt(year, 10);
  return idx < 0 || isNaN(yr) ? null : yr * 12 + idx;
}

/** Newest first; names that aren't months go last. */
export function sortMonthsNewestFirst(months) {
  return [...months].sort((a, b) =>
    (monthOrdinal(b.name) ?? -1) - (monthOrdinal(a.name) ?? -1));
}

/**
 * Which month should be open. A month the user picked stays open for as long as
 * it exists — the list reloads on every hourly token refresh, and re-picking
 * then would move them to another sheet mid-edit. Otherwise: the current
 * calendar month, else the newest. `months` must be newest first.
 */
export function pickMonth({ months, currentLabel, selectedId, userPicked = false }) {
  if (userPicked && months.some(m => m.sheetId === selectedId)) return selectedId;
  const current = months.find(m => m.name.toLowerCase() === currentLabel.toLowerCase());
  return (current || months[0]).sheetId;
}

/** The month whose sheet a 'YYYY-MM-DD' purchase belongs in, else `fallback`. */
export function monthForDate(months, dateIso, fallback) {
  const parts = /^(\d{4})-(\d{2})-\d{2}$/.exec(dateIso || '');
  if (!parts) return fallback;
  const ordinal = Number(parts[1]) * 12 + Number(parts[2]) - 1;
  return (months || []).find(m => monthOrdinal(m.name) === ordinal) || fallback;
}

/** What to tell the user when a purchase isn't from the open month; '' when it is. */
export function saveMonthNote(months, dateIso, openMonth) {
  const target = monthForDate(months, dateIso, null);
  if (target) return target.sheetId === openMonth.sheetId ? '' : `Will be saved to ${target.name}`;
  const parts = /^(\d{4})-(\d{2})-\d{2}$/.exec(dateIso || '');
  if (!parts || monthOrdinal(openMonth.name) === Number(parts[1]) * 12 + Number(parts[2]) - 1) return '';
  const month = MONTH_NAMES[Number(parts[2]) - 1];
  return `No sheet for ${month[0].toUpperCase()}${month.slice(1)} ${parts[1]}, so this will be saved to ${openMonth.name}`;
}
