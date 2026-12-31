/**
 * Telling a store name from the card issuer in a wallet notification.
 *
 * Amex purchases arrive as an Apple Wallet notification whose TITLE is the
 * issuer: "American Express" / "Corner Market, Portland, OR" / "$23.45". The text parser
 * sometimes returned that title as the store, so the charge was filed under
 * "American Express". These checks run on whatever the parser answers.
 */
import { normCard } from './_card-resolver.mjs';

/** Vendor given to a charge whose notification names no store. */
export const UNKNOWN_STORE = 'Unknown store';

// Whole names only: "American Express Travel" and "Capital One Cafe" are stores.
// "Bilt" is left out because rent is paid to it.
const ISSUERS = new Set([
  'americanexpress', 'amex', 'chase', 'chasebank', 'capitalone', 'capitalonemobile',
  'wallet', 'applewallet', 'applepay', 'samsungwallet', 'googlewallet',
]);

/** True when `name` is the card or its issuer. `title` is the notification title. */
export function isCardIssuer(name, title = '') {
  const n = normCard(name);
  if (!n) return false;
  const t = normCard(title);
  return ISSUERS.has(n) || n === t || n === t.replace(/\d{3,4}$/, '');
}

/** A parked charge still waiting for its store name (older ones carry the issuer instead). */
export const isStoreMissing = (blob) => blob?.vendor === UNKNOWN_STORE || isCardIssuer(blob?.vendor);

/**
 * The store line of a Wallet-style notification: what is left once the title and
 * the amount are removed. Null unless exactly one plain line remains.
 */
export function storeFromNotification(text, title = '') {
  let body = String(text || '').trim();
  const t = String(title || '').trim();
  if (t && body.toLowerCase().startsWith(t.toLowerCase())) body = body.slice(t.length);
  const lines = body.split(/\r?\n/)
    .map(l => l.replace(/[$€£₹]\s?\d[\d.,]*\s*$/, '').trim())
    .filter(l => l && !isCardIssuer(l, t));
  if (lines.length !== 1 || /[$€£₹]/.test(lines[0])) return null;
  const store = lines[0].replace(/,\s*[^,]+,\s*[A-Z]{2}$/, '').trim();
  // A sentence ("Your purchase at X was approved.") is not a store name.
  if (!/[a-z0-9]/i.test(store) || store.length > 60 || /\b(purchase|charge|transaction|payment|approved|declined)\b/i.test(store)) return null;
  return store;
}
