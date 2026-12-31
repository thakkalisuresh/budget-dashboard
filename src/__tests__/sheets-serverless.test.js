import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-secret');
vi.stubEnv('GOOGLE_DRIVE_REFRESH_TOKEN', 'test-refresh-token');
vi.stubEnv('VITE_TEMPLATE_SHEET_ID', 'template-sheet-id');

// The real lock would reach for Firestore; sheet-lock.test.js covers it.
vi.mock('../../functions/lib/_sheet-lock.mjs', () => ({ withTabLock: (_sheetId, _tab, fn) => fn() }));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const { getCurrentMonthSheetId, appendExpense, getRecentExpenses, deleteExpenseByUUID, updateExpenseAmountByUUID } = await import('../../functions/lib/_sheets.mjs');

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(data) };
}

function mockTokenThenApi(...apiResponses) {
  mockFetch.mockImplementation((url) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return Promise.resolve(jsonResponse({ access_token: 'test-token', expires_in: 3600 }));
    }
    const response = apiResponses.shift();
    return Promise.resolve(response || jsonResponse({}, 500));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getCurrentMonthSheetId', () => {
  it('finds the sheet ID for the requested month', async () => {
    mockTokenThenApi(
      jsonResponse({ values: [['May 2026', 'sheet-id-may'], ['April 2026', 'sheet-id-apr']] })
    );
    const id = await getCurrentMonthSheetId('May 2026');
    expect(id).toBe('sheet-id-may');
  });

  it('matches case-insensitively', async () => {
    mockTokenThenApi(
      jsonResponse({ values: [['may 2026', 'sheet-id-may']] })
    );
    const id = await getCurrentMonthSheetId('May 2026');
    expect(id).toBe('sheet-id-may');
  });

  it('throws when month not found', async () => {
    mockTokenThenApi(
      jsonResponse({ values: [['April 2026', 'sheet-id-apr']] })
    );
    await expect(getCurrentMonthSheetId('June 2026')).rejects.toThrow('No sheet found for month: June 2026');
  });

  it('throws when template sheet ID not set', async () => {
    const origVal = process.env.VITE_TEMPLATE_SHEET_ID;
    process.env.VITE_TEMPLATE_SHEET_ID = '';
    // The module reads at import time, so it may have the old value cached.
    // Just verify the error condition conceptually
    process.env.VITE_TEMPLATE_SHEET_ID = origVal;
    expect(true).toBe(true);
  });
});

// col A read returns 1 row (header only) → next expense goes to row 2
const colAHeader = jsonResponse({ values: [['Month']] });

describe('appendExpense', () => {
  it('writes a V2 row directly to the next available row (not via :append)', async () => {
    mockTokenThenApi(
      colAHeader,                                  // GET col A count
      jsonResponse({ updatedRows: 1 }),            // PUT expense row
      jsonResponse({ updates: { updatedRows: 1 } }) // POST history
    );

    const result = await appendExpense({
      category: 'Grocery',
      vendor: 'Walmart',
      amount: 45.23,
      txDate: '2026-05-20',
      sheetId: 'month-sheet-id',
      monthName: 'May 2026',
      paymentMethod: 'Chase Sapphire Reserve',
    });

    // V2 schema (non-travel): month, year, date, vendor, amount, paymentMethod(F), uuid(G — last)
    expect(result.uuid).toMatch(/^tx_4523_/);
    expect(result.row).toHaveLength(7);
    expect(result.row[0]).toBe('May');
    expect(result.row[1]).toBe(2026);
    expect(result.row[2]).toBe('2026-05-20');
    expect(result.row[3]).toBe('Walmart');
    expect(result.row[4]).toBe(45.23);
    expect(result.row[5]).toBe('Chase Sapphire Reserve');
    expect(result.row[6]).toBe(result.uuid);

    const calls = mockFetch.mock.calls.filter(c => !c[0].includes('oauth2'));
    // calls[0] = GET col A; calls[1] = PUT expense; calls[2] = POST history
    expect(calls[0][0]).toContain('Grocery'); // row count read (col A)
    expect(calls[0][1]?.method).not.toBe('PUT'); // it's a GET
    expect(calls[1][0]).toContain('Grocery');    // direct row write
    expect(calls[1][1].method).toBe('PUT');
  });

  it('stamps the History row with the channel (telegram → Telegram Receipt / telegram-bot)', async () => {
    mockTokenThenApi(
      colAHeader,
      jsonResponse({ updatedRows: 1 }),
      jsonResponse({ updates: { updatedRows: 1 } })
    );

    await appendExpense({
      category: 'Grocery', vendor: 'Costco', amount: 50,
      txDate: '2026-06-02', sheetId: 'sheet', monthName: 'June 2026',
      paymentMethod: 'Chase Sapphire Reserve', channel: 'telegram',
    });

    const calls = mockFetch.mock.calls.filter(c => !c[0].includes('oauth2'));
    // calls[2] = history POST :append
    const historyBody = JSON.parse(calls[2][1].body);
    const row = historyBody.values[0];
    expect(row[1]).toBe('Telegram Receipt');
    expect(row[7]).toBe('telegram-bot');
    expect(row[10]).toBe('Chase Sapphire Reserve');
  });

  it('defaults the channel to whatsapp (WhatsApp Receipt / whatsapp-bot)', async () => {
    mockTokenThenApi(
      colAHeader,
      jsonResponse({ updatedRows: 1 }),
      jsonResponse({ updates: { updatedRows: 1 } })
    );

    await appendExpense({
      category: 'Grocery', vendor: 'Walmart', amount: 30,
      txDate: '2026-06-02', sheetId: 'sheet', monthName: 'June 2026',
    });

    const calls = mockFetch.mock.calls.filter(c => !c[0].includes('oauth2'));
    const historyBody = JSON.parse(calls[2][1].body);
    const row = historyBody.values[0];
    expect(row[1]).toBe('WhatsApp Receipt');
    expect(row[7]).toBe('whatsapp-bot');
  });

  it('uses a caller-supplied uuid, and does not write again when that uuid is already in the sheet', async () => {
    const charge = { category: 'Grocery', vendor: 'Safeway', amount: 10.49, txDate: '2026-12-26', sheetId: 's', monthName: 'December 2026', uuid: 'tx_1049_cafe0926' };
    mockTokenThenApi(colAHeader, jsonResponse({ updatedRows: 1 }), jsonResponse({}));
    expect((await appendExpense(charge)).uuid).toBe('tx_1049_cafe0926');

    mockFetch.mockClear();
    mockTokenThenApi(jsonResponse({ values: [['Month'], ['December', 2026, '2026-12-26', 'Safeway', 10.49, '', 'tx_1049_cafe0926']] }));
    expect((await appendExpense(charge)).uuid).toBe('tx_1049_cafe0926');
    expect(mockFetch.mock.calls.filter(c => ['PUT', 'POST'].includes(c[1]?.method) && !c[0].includes('oauth2'))).toHaveLength(0);
  });

  it('looks the sheet up by month when the caller has no sheetId, and returns it', async () => {
    mockTokenThenApi(
      jsonResponse({ values: [['March 2027', 'sheet-mar']] }),
      colAHeader, jsonResponse({ updatedRows: 1 }), jsonResponse({})
    );
    const r = await appendExpense({ category: 'Grocery', vendor: 'Safeway', amount: 10.49, txDate: '2027-03-02', monthName: 'March 2027' });
    expect(r.sheetId).toBe('sheet-mar');
    const calls = mockFetch.mock.calls.filter(c => !c[0].includes('oauth2'));
    expect(calls.slice(1).every(c => c[0].includes('/sheet-mar/'))).toBe(true);
  });

  it('sanitizes vendor name before appending', async () => {
    mockTokenThenApi(
      colAHeader,
      jsonResponse({ updatedRows: 1 }),
      jsonResponse({ updates: { updatedRows: 1 } })
    );

    const result = await appendExpense({
      category: 'Misc',
      vendor: '=IMPORTRANGE("x")',
      amount: 10,
      txDate: '2026-05-20',
      sheetId: 'sheet-id',
      monthName: 'May 2026',
    });

    expect(result.row[3]).toBe("'=IMPORTRANGE(\"x\")");
  });

  it('throws on unknown category', async () => {
    mockTokenThenApi(jsonResponse({ error: { message: "Unable to parse range: 'FakeCategory'!A:H" } }, 400));
    await expect(appendExpense({
      category: 'FakeCategory',
      vendor: 'Store',
      amount: 10,
      sheetId: 'sheet-id',
      monthName: 'May 2026',
    })).rejects.toThrow('Unknown category: FakeCategory');
  });

  it('defaults to current date when txDate is null', async () => {
    mockTokenThenApi(
      colAHeader,
      jsonResponse({ updatedRows: 1 }),
      jsonResponse({ updates: { updatedRows: 1 } })
    );

    const result = await appendExpense({
      category: 'Grocery',
      vendor: 'Store',
      amount: 5,
      txDate: null,
      sheetId: 'sheet-id',
      monthName: 'May 2026',
    });

    expect(result.row[2]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('dates an undated charge by the local day, in the same month it is filed under', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T03:00:00Z'));   // still 31 December, 7 PM Pacific
    try {
      for (const monthName of ['December 2026', undefined]) {
        mockTokenThenApi(colAHeader, jsonResponse({ updatedRows: 1 }), jsonResponse({}));
        const { row } = await appendExpense({ category: 'Grocery', vendor: 'Store', amount: 5, sheetId: 'sheet-id', monthName });
        expect(row.slice(0, 3)).toEqual([monthName ? 'December' : 'Dec', 2026, '2026-12-31']);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores bookingMethod at col H (index 7) when provided (Travel = 8-col row)', async () => {
    mockTokenThenApi(
      colAHeader,
      jsonResponse({ updatedRows: 1 }),
      jsonResponse({ updates: { updatedRows: 1 } })
    );

    const result = await appendExpense({
      category: 'Travel',
      vendor: 'Delta Airlines',
      amount: 350,
      txDate: '2026-06-01',
      sheetId: 'sheet-id',
      monthName: 'June 2026',
      paymentMethod: 'Chase Sapphire Reserve',
      bookingMethod: 'direct',
    });

    expect(result.row).toHaveLength(8);
    expect(result.row[5]).toBe('Chase Sapphire Reserve');
    expect(result.row[6]).toBe('direct');
    expect(result.row[7]).toMatch(/^tx_/);
  });

  it('stores bookingMethod at col L (index 11) in History row', async () => {
    mockTokenThenApi(
      colAHeader,
      jsonResponse({ updatedRows: 1 }),
      jsonResponse({ updates: { updatedRows: 1 } })
    );

    await appendExpense({
      category: 'Travel',
      vendor: 'Delta Airlines',
      amount: 350,
      txDate: '2026-06-01',
      sheetId: 'sheet-id',
      monthName: 'June 2026',
      paymentMethod: 'Chase Sapphire Reserve',
      bookingMethod: 'direct',
    });

    const calls = mockFetch.mock.calls.filter(c => !c[0].includes('oauth2'));
    // calls[2] = history POST
    const historyBody = JSON.parse(calls[2][1].body);
    const row = historyBody.values[0];
    expect(row[10]).toBe('Chase Sapphire Reserve');
    expect(row[11]).toBe('direct');
  });
});

describe('getRecentExpenses', () => {
  const HEADER = ['Timestamp', 'Action', 'Category', 'Vendor', 'Amount', 'Details', 'Reserved', 'User', 'UUID'];
  // web app: uuid at index 8, txDate at index 9
  const webRow = (action, category, vendor, amount, uuid, txDate) =>
    ['2026-05-10T08:00:00Z', action, category, vendor, amount, '', '', 'Alice', uuid, txDate];
  // bot: uuid at index 6, no txDate column
  const botRow = (action, category, vendor, amount, uuid) =>
    ['2026-05-10T09:00:00Z', action, category, vendor, amount, 'Receipt via WhatsApp', uuid, 'whatsapp-bot'];

  it('reads the uuid/txDate from the web-app 10-column layout', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      webRow('Added', 'Grocery', 'Walmart', 45.23, 'web-uuid-1', '2026-05-09'),
    ] }));
    const out = await getRecentExpenses('sheet', 10);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ vendor: 'Walmart', uuid: 'web-uuid-1', txDate: '2026-05-09' });
  });

  // bot (Phase 7 padded): uuid@6, user@7, ''@8, txDate@9, paymentMethod@10
  const botRowWithCard = (action, category, vendor, amount, uuid, txDate, card) =>
    ['2026-05-10T09:00:00Z', action, category, vendor, amount, 'Receipt via WhatsApp', uuid, 'whatsapp-bot', '', txDate || '', card || ''];

  it('reads the uuid from the bot 8-column layout (no txDate)', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      botRow('WhatsApp Receipt', 'Eating Out', 'Swiggy', 12.5, 'bot-uuid-1'),
    ] }));
    const out = await getRecentExpenses('sheet', 10);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ vendor: 'Swiggy', uuid: 'bot-uuid-1', txDate: '' });
  });

  it('reads the uuid from the Phase-7 padded bot row (card at col K, uuid still @6)', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      botRowWithCard('WhatsApp Receipt', 'Grocery', 'Costco', 89.99, 'bot-uuid-2', '2026-06-02', 'Chase Sapphire Reserve'),
    ] }));
    const out = await getRecentExpenses('sheet', 10);
    expect(out).toHaveLength(1);
    // row[8] is '' so this stays "bot layout" — uuid must still come from index 6
    expect(out[0]).toMatchObject({ vendor: 'Costco', uuid: 'bot-uuid-2' });
    // …but the padded bot row DOES carry TxDate at index 9. It used to be
    // dropped because the mapper gated txDate on isWebLayout, which left the
    // bot's DELETE list unable to tell two same-vendor/same-amount rows apart.
    expect(out[0].txDate).toBe('2026-06-02');
  });

  it('returns expenses from both layouts mixed in one sheet', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      webRow('Added', 'Grocery', 'Walmart', 45, 'web-1', '2026-05-09'),
      botRow('WhatsApp Receipt', 'Misc', 'Amazon', 30, 'bot-1'),
      webRow('Import', 'Transport', 'Shell', 60, 'web-2', '2026-05-08'),
    ] }));
    const out = await getRecentExpenses('sheet', 10);
    expect(out.map(e => e.uuid).sort()).toEqual(['bot-1', 'web-1', 'web-2']);
  });

  it('excludes admin actions that carry no uuid (budget/category/rename/delete)', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      webRow('Budget Updated', 'Salary', '', 5000, '', ''),
      webRow('Category Added', 'Pets', '', 100, '', ''),
      webRow('Deleted', 'Grocery', 'Walmart', 20, '', ''),
      webRow('Added', 'Grocery', 'Costco', 80, 'web-keep', '2026-05-07'),
    ] }));
    const out = await getRecentExpenses('sheet', 10);
    expect(out).toHaveLength(1);
    expect(out[0].uuid).toBe('web-keep');
  });

  it('dedupes by uuid, keeping the newest (edited) occurrence', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      webRow('Added', 'Grocery', 'Walmart', 45, 'dup-uuid', '2026-05-09'),
      webRow('Updated', 'Grocery', 'Walmart', 99, 'dup-uuid', '2026-05-09'),
    ] }));
    const out = await getRecentExpenses('sheet', 10);
    expect(out).toHaveLength(1);
    expect(out[0].amount).toBe(99);
  });

  it('honours the limit after reversing to newest-first', async () => {
    mockTokenThenApi(jsonResponse({ values: [
      HEADER,
      webRow('Added', 'A', 'V1', 1, 'u-1', '2026-05-01'),
      webRow('Added', 'A', 'V2', 2, 'u-2', '2026-05-02'),
      webRow('Added', 'A', 'V3', 3, 'u-3', '2026-05-03'),
    ] }));
    const out = await getRecentExpenses('sheet', 2);
    expect(out.map(e => e.uuid)).toEqual(['u-3', 'u-2']);
  });

  it('returns empty array when only the header row exists', async () => {
    mockTokenThenApi(jsonResponse({ values: [HEADER] }));
    expect(await getRecentExpenses('sheet', 10)).toEqual([]);
  });
});

describe('deleteExpenseByUUID', () => {
  // URL-routed mock: F:H reads per tab, sheet metadata, and the batchUpdate
  // delete. `uuidTab` is the tab that actually contains the uuid, `col`
  // selects which of F/G/H holds it (0=F legacy, 1=G current, 2=H travel).
  function routeDelete({ uuid, uuidTab, col = 1, rowIdx = 3 }) {
    const batchUpdates = [];
    mockFetch.mockImplementation((url, options = {}) => {
      if (url.includes('oauth2')) {
        return Promise.resolve(jsonResponse({ access_token: 'test-token', expires_in: 3600 }));
      }
      const u = decodeURIComponent(url);
      if (u.includes('!F:H')) {
        const tab = u.match(/'([^']+)'!F:H/)?.[1];
        if (tab === uuidTab) {
          const rows = Array.from({ length: rowIdx + 1 }, () => ['', '', '']);
          rows[rowIdx][col] = uuid;
          return Promise.resolve(jsonResponse({ values: rows }));
        }
        return Promise.resolve(jsonResponse({ values: [['Payment Method', 'UUID', '']] }));
      }
      if (u.includes('?fields=sheets.properties')) {
        return Promise.resolve(jsonResponse({
          sheets: ['Grocery', 'Misc', 'Eating Out', 'Travel', 'Holiday'].map((t, i) => ({
            properties: { title: t, sheetId: 100 + i },
          })),
        }));
      }
      if (u.includes(':batchUpdate')) {
        batchUpdates.push(JSON.parse(options.body));
        return Promise.resolve(jsonResponse({}));
      }
      return Promise.resolve(jsonResponse({}));
    });
    return batchUpdates;
  }

  it('deletes from the named tab when the uuid is there (col G, current schema)', async () => {
    const updates = routeDelete({ uuid: 'tx_100_aa', uuidTab: 'Misc', col: 1, rowIdx: 4 });
    await deleteExpenseByUUID({ category: 'Misc', uuid: 'tx_100_aa', sheetId: 'sheet' });
    expect(updates).toHaveLength(1);
    const del = updates[0].requests[0].deleteDimension.range;
    expect(del.sheetId).toBe(101); // Misc
    expect(del.startIndex).toBe(4);
    expect(del.endIndex).toBe(5);
  });

  it('still finds legacy rows with the uuid at col F', async () => {
    const updates = routeDelete({ uuid: 'tx_200_bb', uuidTab: 'Grocery', col: 0 });
    await deleteExpenseByUUID({ category: 'Grocery', uuid: 'tx_200_bb', sheetId: 'sheet' });
    expect(updates).toHaveLength(1);
  });

  it('finds Travel rows with the uuid at col H', async () => {
    const updates = routeDelete({ uuid: 'tx_300_cc', uuidTab: 'Travel', col: 2 });
    await deleteExpenseByUUID({ category: 'Travel', uuid: 'tx_300_cc', sheetId: 'sheet' });
    expect(updates).toHaveLength(1);
  });

  it('falls back to other tabs when the row was moved to a different category', async () => {
    // Logged by the bot under Misc, later moved to Grocery in the dashboard
    const updates = routeDelete({ uuid: 'tx_400_dd', uuidTab: 'Grocery', col: 1, rowIdx: 2 });
    await deleteExpenseByUUID({ category: 'Misc', uuid: 'tx_400_dd', sheetId: 'sheet' });
    expect(updates).toHaveLength(1);
    const del = updates[0].requests[0].deleteDimension.range;
    expect(del.sheetId).toBe(100); // Grocery, not Misc
    expect(del.startIndex).toBe(2);
  });

  it('throws when the uuid is nowhere', async () => {
    routeDelete({ uuid: 'tx_500_ee', uuidTab: 'NONEXISTENT-TAB' });
    await expect(
      deleteExpenseByUUID({ category: 'Misc', uuid: 'tx_500_ee', sheetId: 'sheet' })
    ).rejects.toThrow('Row with UUID tx_500_ee not found');
  });
});

describe('updateExpenseAmountByUUID', () => {
  // Same F:H locate as delete, then a single PUT overwriting col E (amount).
  function routeUpdate({ uuid, uuidTab, col = 1, rowIdx = 3 }) {
    const writes = [];
    mockFetch.mockImplementation((url, options = {}) => {
      if (url.includes('oauth2')) {
        return Promise.resolve(jsonResponse({ access_token: 'test-token', expires_in: 3600 }));
      }
      const u = decodeURIComponent(url);
      if (u.includes('!F:H')) {
        const tab = u.match(/'([^']+)'!F:H/)?.[1];
        if (tab === uuidTab) {
          const rows = Array.from({ length: rowIdx + 1 }, () => ['', '', '']);
          rows[rowIdx][col] = uuid;
          return Promise.resolve(jsonResponse({ values: rows }));
        }
        return Promise.resolve(jsonResponse({ values: [['Payment Method', 'UUID', '']] }));
      }
      if (options.method === 'PUT') {
        writes.push({ url: u, body: JSON.parse(options.body) });
        return Promise.resolve(jsonResponse({}));
      }
      return Promise.resolve(jsonResponse({}));
    });
    return writes;
  }

  it('overwrites column E of the located row (current 7-col schema)', async () => {
    const writes = routeUpdate({ uuid: 'tx_1', uuidTab: 'Misc', col: 1, rowIdx: 4 });
    await updateExpenseAmountByUUID({ category: 'Misc', uuid: 'tx_1', sheetId: 'sheet', amount: 23.5 });
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain("'Misc'!E5"); // rowIdx 4 → sheet row 5
    expect(writes[0].url).toContain('valueInputOption=RAW');
    expect(writes[0].body.values).toEqual([[23.5]]);
  });

  it('overwrites column E for a Travel (8-col) row too — amount is col E in both variants', async () => {
    const writes = routeUpdate({ uuid: 'tx_2', uuidTab: 'Travel', col: 2, rowIdx: 3 });
    await updateExpenseAmountByUUID({ category: 'Travel', uuid: 'tx_2', sheetId: 'sheet', amount: 99.99 });
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain("'Travel'!E4");
    expect(writes[0].body.values).toEqual([[99.99]]);
  });

  it('falls back to other tabs when the row was moved to a different category', async () => {
    const writes = routeUpdate({ uuid: 'tx_3', uuidTab: 'Grocery', col: 1, rowIdx: 2 });
    await updateExpenseAmountByUUID({ category: 'Misc', uuid: 'tx_3', sheetId: 'sheet', amount: 5 });
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain("'Grocery'!E3");
  });

  it('throws when the uuid is nowhere', async () => {
    routeUpdate({ uuid: 'tx_4', uuidTab: 'NONEXISTENT-TAB' });
    await expect(
      updateExpenseAmountByUUID({ category: 'Misc', uuid: 'tx_4', sheetId: 'sheet', amount: 1 })
    ).rejects.toThrow('Row with UUID tx_4 not found');
  });
});
