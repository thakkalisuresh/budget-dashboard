import { apiFetch, fetchRaw, writeCell } from './sheetApi.js';
import {
  getEffectiveSheetMap, colLetter, safeText, parseAmounts, buildFormula,
  generateTransactionUUID, uuidStart, detectV2, coerceTxDate,
} from './sheetHelpers.js';
import { fetchDetailRows, invalidateDetailCache } from './sheetDetail.js';
import { appendHistoryEntry, fetchHistory } from './sheetHistory.js';
import { renameCategory } from './sheetCategories.js';
import { moveTransactionCategory, writeRowAmounts, appendV2Row } from './sheetExpenses.js';
import { isAddAction, canUndoAction } from './historyActions.js';
import { codedError } from './errorCodes.js';

const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

const goneError = (vendor) =>
  codedError('SHT-004', `The "${vendor}" row is no longer there, so nothing was changed.`);

/** Rows straight from the sheet: undo writes by row number, so a cached copy won't do. */
function freshRows(category, accessToken, sheetId, monthName) {
  invalidateDetailCache(sheetId, category);
  return fetchDetailRows(category, accessToken, sheetId, monthName);
}

/**
 * The row a History entry is about. By ID when the entry has one. Entries logged
 * before IDs were recorded fall back to vendor plus `fits`, but only when exactly
 * one row qualifies: undoing the wrong purchase is worse than not undoing.
 */
function findEntryRow(rows, entry, fits) {
  if (entry.uuid) {
    const row = rows.find(r => r.uuids.includes(entry.uuid));
    if (!row) throw goneError(entry.vendor);
    return row;
  }
  const matches = rows.filter(r => same(r.description, entry.vendor) && fits(r));
  if (matches.length === 0) throw goneError(entry.vendor);
  if (matches.length > 1) {
    throw codedError('BOT-002', `More than one "${entry.vendor}" row matches, so nothing was changed. Edit it from its category instead.`);
  }
  return matches[0];
}

/** Put a deleted V2 row back exactly as it was. Returns what was restored. */
async function restoreV2Row(sheetId, accessToken, entry, values, monthName) {
  const { category, vendor, amount } = entry;
  let source = entry;
  if (!entry.uuid) {
    // Older deletes logged no ID, date or card; the entry that added the row has them.
    const adds = (await fetchHistory(sheetId, accessToken)).filter(h =>
      isAddAction(h.action) && h.uuid && same(h.category, category) && same(h.vendor, vendor) && near(h.amount, amount));
    if (adds.length !== 1) {
      throw codedError('BOT-002', `Couldn't tell which "${vendor}" charge this was. Please add it back by hand.`);
    }
    source = adds[0];
  }
  if (values.some(r => r?.includes(source.uuid))) {
    throw codedError('BOT-002', `"${vendor}" is already in ${category}.`);
  }
  const tx = {
    date: coerceTxDate(source.txDate), vendor, amount, uuid: source.uuid,
    paymentMethod: source.paymentMethod, bookingMethod: source.bookingMethod,
  };
  await appendV2Row(sheetId, category, values, monthName, tx, accessToken);
  return { uuid: tx.uuid, txDate: tx.date, paymentMethod: tx.paymentMethod, bookingMethod: tx.bookingMethod };
}

/** Put a deleted amount back on its V1 vendor row, recreating the row if needed. */
async function restoreV1Amount(sheetId, accessToken, { vendor, amount }, config, values) {
  const dataRows = values.slice(1);
  const found = dataRows.findIndex(r => {
    const desc = r[config.descCol];
    return desc && String(desc).trim().toLowerCase() === vendor.toLowerCase();
  });
  if (found >= 0) {
    const sheetRow = found + 2;
    const existing = parseAmounts(dataRows[found][config.amtCol] ?? '');
    const newUUID = generateTransactionUUID(amount);
    await writeCell(sheetId, config.sheet, sheetRow, config.amtCol, buildFormula([...existing, amount]), accessToken);
    await writeCell(sheetId, config.sheet, sheetRow, uuidStart(config) + existing.length, newUUID, accessToken);
  } else {
    const now = new Date();
    const newUUID = generateTransactionUUID(amount);
    const uuidCol = uuidStart(config);
    const newRow = Array(uuidCol + 1).fill('');
    newRow[0] = now.toLocaleString('en-US', { month: 'short' });
    newRow[1] = now.getFullYear();
    newRow[config.descCol] = safeText(vendor);
    newRow[config.amtCol]  = amount;
    newRow[uuidCol]        = newUUID;

    let targetRow = -1;
    for (let i = 0; i < dataRows.length; i++) {
      const desc = dataRows[i][config.descCol];
      const amt  = dataRows[i][config.amtCol];
      const hasDesc = desc && String(desc).trim() !== '';
      const hasAmt  = amt  && String(amt).trim()  !== '';
      if (!hasDesc && !hasAmt) { targetRow = i + 2; break; }
    }

    if (targetRow >= 0) {
      const range = encodeURIComponent(`'${config.sheet}'!A${targetRow}:${colLetter(uuidCol)}${targetRow}`);
      await apiFetch(sheetId, `/values/${range}?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [newRow] }),
      });
    } else {
      const appendRange = encodeURIComponent(`'${config.sheet}'!A:${colLetter(uuidCol)}`);
      await apiFetch(sheetId, `/values/${appendRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [newRow] }),
      });
    }
  }
}

export async function undoHistoryEntry(sheetId, accessToken, entry, monthName = '') {
  const { action, category, vendor, amount, details } = entry;
  const isCategoryLevel = action === 'Moved' || action === 'Category Renamed';
  const config = getEffectiveSheetMap()[category];
  if (!canUndoAction(action)) throw codedError('BOT-002', `"${action}" can't be undone.`);
  if (!isCategoryLevel && !config) throw codedError('SHT-003', `Unknown category: ${category}`);

  // What the row holds once the undo is done. The bot reads the newest entry per
  // ID, so a restored or reverted transaction has to be logged with it.
  let restored = {};

  if (isAddAction(action) || action === 'Updated') {
    const rows = await freshRows(category, accessToken, sheetId, monthName);
    const row  = findEntryRow(rows, entry, r => r.amounts.some(a => near(a, amount)));
    const idx  = entry.uuid ? row.uuids.indexOf(entry.uuid) : row.amounts.findIndex(a => near(a, amount));
    const without = (list) => list.filter((_, i) => i !== idx);
    await writeRowAmounts(category, row.rowIndex, without(row.amounts), accessToken, sheetId, without(row.uuids), row._v2);

  } else if (action === 'Edited') {
    const match = details?.match(/was:\s*\$?([\d.]+)/);
    if (!match) throw codedError('BOT-002', 'This entry does not say what the amount was before.');
    const prevAmount = parseFloat(match[1]);
    const rows = await freshRows(category, accessToken, sheetId, monthName);
    const row  = findEntryRow(rows, entry, r => near(r.amounts.reduce((a, b) => a + b, 0), amount));
    await writeRowAmounts(category, row.rowIndex, [prevAmount], accessToken, sheetId, [], row._v2);
    if (row._v2) {
      restored = {
        amount: prevAmount, uuid: row.uuids[0], txDate: row.date,
        paymentMethod: row.paymentMethod, bookingMethod: row.bookingMethod,
      };
    }

  } else if (action === 'Deleted') {
    if (amount == null) throw codedError('BOT-002', 'This entry has no amount to put back.');
    const values = await fetchRaw(sheetId, config.sheet, accessToken);
    if (detectV2(values, monthName)) {
      restored = await restoreV2Row(sheetId, accessToken, entry, values, monthName);
    } else {
      await restoreV1Amount(sheetId, accessToken, entry, config, values);
    }
    invalidateDetailCache(sheetId, category);

  } else if (action === 'Renamed') {
    const match = details?.match(/^(.+?)\s*→\s*(.+)$/);
    if (!match) throw codedError('BOT-002', 'This entry does not say what the name was before.');
    const rows = await freshRows(category, accessToken, sheetId, monthName);
    const row  = findEntryRow(rows, entry, () => true);
    await writeCell(sheetId, config.sheet, row.rowIndex, row._v2 ? 3 : config.descCol, safeText(match[1].trim()), accessToken);
    invalidateDetailCache(sheetId, category);

  } else if (action === 'Moved') {
    // details: 'FromCategory → ToCategory' — the row now lives in ToCategory,
    // so undo is a reverse-move back to FromCategory with the same UUID.
    const match = details?.match(/^(.+?)\s*→\s*(.+)$/);
    if (match) {
      const fromCat = match[1].trim();
      const toCat   = match[2].trim();
      const rows = await freshRows(toCat, accessToken, sheetId, monthName);
      const row = (entry.uuid ? rows.find(r => (r.uuids || []).includes(entry.uuid)) : null)
        ?? rows.find(r => r.description.toLowerCase() === vendor.toLowerCase());
      if (row) {
        const idx = entry.uuid ? (row.uuids || []).indexOf(entry.uuid) : -1;
        const rowTotal = row.amounts.reduce((a, b) => a + b, 0);
        // If the destination merged into a V1 vendor row that holds other
        // amounts too, move back only the matched amount — not the whole row.
        const amtIndex = (idx >= 0 && row.amounts.length > 1 &&
          amount != null && Math.abs(rowTotal - amount) > 0.005) ? idx : null;
        await moveTransactionCategory(toCat, fromCat, row, accessToken, sheetId, monthName, amtIndex);
      } else {
        throw goneError(vendor);
      }
    }

  } else if (action === 'Category Renamed') {
    const match = details?.match(/^(.+?)\s*→\s*(.+)$/);
    if (match) {
      const originalName = match[1].trim();
      const currentName  = match[2].trim();
      await renameCategory(sheetId, accessToken, { oldName: currentName, newName: originalName });
    }
  }

  await appendHistoryEntry(sheetId, accessToken, {
    action: 'Undo',
    category,
    vendor,
    amount,
    details: `Reverted: ${action}`,
    ...restored,
  });
}
