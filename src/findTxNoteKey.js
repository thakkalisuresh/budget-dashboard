// Web only, so kept out of transactionNotes.js, which must match the bot's copy.
import { namesForSameTab } from './sheetHelpers.js';
import { txNoteKey } from './transactionNotes.js';

const hasContent = (n) => !!n && !!(n.note || n.tags?.length || n.splitId || n.location);

/**
 * The key a transaction's note is stored under, for reading or changing it.
 * A note may have been saved under another name for the same tab ('Utilties'
 * for Utilities), so those are tried when this name has none.
 */
export function findTxNoteKey(notes, sheetId, category, vendor, amount) {
  const own = txNoteKey(sheetId, category, vendor, amount);
  if (hasContent(notes[own])) return own;
  return namesForSameTab(category)
    .map(name => txNoteKey(sheetId, name, vendor, amount))
    .find(key => hasContent(notes[key])) ?? own;
}
