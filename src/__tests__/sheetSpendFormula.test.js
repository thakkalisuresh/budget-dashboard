// The spreadsheet's own summary tabs add up the category tabs, not the History log.
import { describe, it, expect, vi } from 'vitest';
import { spendSource } from '../sheetSpendFormula.js';
import { ensureCardsSummarySheet } from '../sheetCards.js';
import { ensurePersonSplitSheet } from '../sheetSplit.js';

describe('spendSource', () => {
  it('reads each category tab the spreadsheet has, once', () => {
    const { data } = spendSource(['Totals', 'Grocery', 'Utilities', 'History'], 'October 2026');
    expect(data.match(/D2:F/g)).toHaveLength(2);
    expect(data).toContain('"Utilities"');
    expect(data).not.toMatch(/History|Misc/);
  });

  it('keeps History for months whose rows carry no card', () => {
    expect(spendSource(['Grocery'], 'April 2026').data).toBe('History!A:K');
  });
});

describe('the summary tabs', () => {
  const open = async (ensure, titles) => {
    const sent = [];
    global.fetch = vi.fn(async (url, o = {}) => {
      if (o.method === 'POST') sent.push(JSON.parse(o.body));
      return { ok: true, json: async () => ({ sheets: titles.map(title => ({ properties: { title } })) }) };
    });
    await ensure();
    return { sent, cells: sent.at(-1).data.flatMap(d => d.values.flat()).filter(v => v.startsWith('=')) };
  };

  it('replaces the old formula in a Cards Summary tab that already exists', async () => {
    const { sent, cells } = await open(
      () => ensureCardsSummarySheet('cards-old', 't', 'October 2026'), ['Grocery', 'Cards Summary']);
    expect(sent).toHaveLength(1);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toContain("'Grocery'!");
    expect(cells[0]).not.toContain('History');
  });

  it('writes By Person from the category tabs', async () => {
    const { cells } = await open(
      () => ensurePersonSplitSheet('split-old', 't', undefined, undefined, 'October 2026'), ['Grocery', 'By Person']);
    expect(cells.filter(f => f.includes("'Grocery'!"))).toHaveLength(4);
    expect(cells.join()).not.toContain('History');
  });
});
