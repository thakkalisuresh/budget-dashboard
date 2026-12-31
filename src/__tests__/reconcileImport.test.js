import { describe, it, expect, vi, beforeEach } from 'vitest';

let logged = [];
vi.mock('../sheetsApi.js', async (orig) => ({
  ...(await orig()),
  fetchAllLoggedTransactions: async () => logged,
}));

const { runDeduplication, reconcileFingerprint, removeCredited } = await import('../reconcileDedup.js');
const { normalizeStatementDate } = await import('../sheetHelpers.js');

const tx = (over = {}) => ({ id: '1', vendor: 'Netflix', amount: 15.99, type: 'purchase', date: '2026-06-09', ...over });
const run = (txs, month = 'June 2026', fps = []) => runDeduplication(txs, 's', 't', month, [], fps);

beforeEach(() => { logged = []; });

describe('normalizeStatementDate — formats statements actually use', () => {
  it.each([
    ['06/09/26', '2026-06-09'],
    ['6-9-2026', '2026-06-09'],
    ['Jun 9, 2026', '2026-06-09'],
    ['June 9 2026', '2026-06-09'],
  ])('%s', (raw, iso) => expect(normalizeStatementDate(raw)).toBe(iso));

  it('takes a missing year from the month being reconciled, across New Year', () => {
    expect(normalizeStatementDate('06/09', 'June 2026')).toBe('2026-06-09');
    expect(normalizeStatementDate('12/28', 'January 2027')).toBe('2026-12-28');
    expect(normalizeStatementDate('01/03', 'December 2026')).toBe('2027-01-03');
    expect(normalizeStatementDate('Jun 9', 'June 2026')).toBe('2026-06-09');
  });

  it('without a month, takes the most recent past occurrence', () => {
    vi.useFakeTimers({ now: new Date(2027, 0, 2, 12) });
    expect(normalizeStatementDate('12/28')).toBe('2026-12-28');
    expect(normalizeStatementDate('01/02')).toBe('2027-01-02');
    vi.useRealTimers();
  });

  it('rejects impossible dates instead of guessing', () => {
    expect(normalizeStatementDate('13/45/2026')).toBe(null);
    expect(normalizeStatementDate('02/30/2026')).toBe(null);
    expect(normalizeStatementDate('2026-02-30')).toBe(null);
  });
});

describe('runDeduplication dates', () => {
  it.each(['06/09', '06/09/2026', '06/09/26'])('treats PDF date %s as this month', async (date) => {
    const [r] = await run([tx({ date })]);
    expect(r.status).toBe('new');
    expect(r.date).toBe('2026-06-09');
  });

  it('still separates other months', async () => {
    const [r] = await run([tx({ date: '05/30' })]);
    expect(r.status).toBe('cross_month');
    expect(r.date).toBe('2026-05-30');
  });
});

describe('reconciled fingerprints', () => {
  it('skips the same statement line when re-uploaded', async () => {
    const [r] = await run([tx({ date: '06/09' })], 'June 2026', [reconcileFingerprint(tx())]);
    expect(r.status).toBe('already_logged');
  });

  it('does not skip the same charge next month', async () => {
    const [r] = await run([tx({ date: '2026-07-09' })], 'July 2026', [reconcileFingerprint(tx())]);
    expect(r.status).toBe('new');
  });

  it('does not mistake a refund for the purchase it refunds', async () => {
    const [r] = await run([tx({ type: 'credit' })], 'June 2026', [reconcileFingerprint(tx())]);
    expect(r.status).toBe('credit');
  });

  it('ignores fingerprints saved before they carried a date', async () => {
    const [r] = await run([tx()], 'June 2026', ['netflix_15.99']);
    expect(r.status).toBe('new');
  });

  it('has no fingerprint for an undated line', () => {
    expect(reconcileFingerprint(tx({ date: null }))).toBe(null);
  });
});

describe('removeCredited', () => {
  const rows = [
    { rowIndex: 2, description: 'Costco', amounts: [50], uuids: ['a'], _v2: true },
    { rowIndex: 3, description: 'Costco', amounts: [20], uuids: ['b'], _v2: true },
  ];

  it('picks the purchase with the refunded amount, not the first vendor match', () => {
    expect(removeCredited(rows, 'Costco', 20)).toEqual({ row: rows[1], amounts: [], uuids: [] });
  });

  it('keeps the other amounts and their IDs on an older multi-amount row', () => {
    const v1 = [{ rowIndex: 2, description: 'Costco', amounts: [50, 20, 5], uuids: ['a', 'b', 'c'], _v2: false }];
    expect(removeCredited(v1, 'Costco', 20)).toEqual({ row: v1[0], amounts: [50, 5], uuids: ['a', 'c'] });
  });

  it('returns null when nothing matches', () => {
    expect(removeCredited(rows, 'Costco', 7)).toBe(null);
  });
});
