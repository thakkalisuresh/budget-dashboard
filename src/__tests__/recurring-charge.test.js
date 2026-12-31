// The real charge for a recurring expense dates the existing row instead of adding a second.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.stubEnv('GOOGLE_CLIENT_ID', 'x');
vi.stubEnv('GOOGLE_CLIENT_SECRET', 'x');
vi.stubEnv('GOOGLE_DRIVE_REFRESH_TOKEN', 'x');
vi.stubEnv('VITE_TEMPLATE_SHEET_ID', 'template');
vi.mock('../../functions/lib/_sheet-lock.mjs', () => ({ withTabLock: (_s, _t, fn) => fn() }));

const { matchRecurringCharge } = await import('../../functions/lib/_sheets.mjs');

const HEAD = ['Month', 'Year', 'Date', 'Vendor', 'Amount', 'Payment Method', 'UUID'];
let tabs;
let history;
const recurringRow = (vendor, amount, uuid, date) => {
  tabs.Thakkali.push(['Oct', 2026, date, vendor, amount, '', uuid]);
  history.push(['2026-09-30T12:00:00Z', 'Recurring', 'Thakkali', vendor, amount, '', '', 'me', uuid, date]);
};

beforeEach(() => {
  tabs = { Thakkali: [HEAD] };
  history = [['Timestamp']];
  recurringRow('Streambox', 8.00, 'tx_800_a', '2026-10-01');
  recurringRow('Claude', 50, 'tx_5000_c', '2026-10-17');
  const json = (data) => ({ ok: true, status: 200, json: async () => data });
  global.fetch = vi.fn(async (url, options = {}) => {
    const u = decodeURIComponent(url);
    if (u.includes('oauth2')) return json({ access_token: 't', expires_in: 3600 });
    const body = options.body && JSON.parse(options.body);
    if (u.includes(":append")) { history.push(...body.values); return json({}); }
    if (u.includes("'History'")) return json({ values: history });
    const [, tab, from, row] = /'([^']+)'!([A-Z])(\d*)/.exec(u);
    const rows = tabs[tab] || [];
    if (options.method === 'PUT') { rows[row - 1][2] = body.values[0][0]; return json({}); }
    return json({ values: from === 'F' ? rows.map(r => r.slice(5, 8)) : [rows[row - 1].slice(2, 5)] });
  });
});

const charge = (over) => matchRecurringCharge({ sheetId: 's', monthName: 'October 2026', vendor: 'Streamboxcombill', amount: 8.00, txDate: '2026-10-14', ...over });

describe('matchRecurringCharge', () => {
  it('moves the recurring row to the real date and adds no row', async () => {
    expect(await charge()).toEqual({ category: 'Thakkali', vendor: 'Streambox', amount: 8.00 });
    expect(tabs.Thakkali[1][2]).toBe('2026-10-14');
    expect(tabs.Thakkali).toHaveLength(3);
  });

  it('matches once: a second charge the same month is a separate purchase', async () => {
    await charge();
    expect(await charge({ txDate: '2026-10-24' })).toBeNull();
    expect(tabs.Thakkali[1][2]).toBe('2026-10-14');
  });

  it('matches Claude billed by Anthropic with tax added', async () => {
    expect(await charge({ vendor: 'Anthropic Pbc', amount: 50.25, txDate: '2026-10-16' })).toMatchObject({ vendor: 'Claude' });
    expect(tabs.Thakkali[2][2]).toBe('2026-10-16');
  });

  it('compares with the amount now on the row, not the one first logged', async () => {
    tabs.Thakkali[1][4] = 11.00;
    expect(await charge()).toBeNull();
    expect(await charge({ amount: 11.00 })).toMatchObject({ amount: 11.00 });
  });

  it('leaves a different amount, a different store and a hand-added row alone', async () => {
    expect(await charge({ amount: 300.00 })).toBeNull();
    expect(await charge({ vendor: 'Taco Stand' })).toBeNull();
    history[1][1] = 'Added';
    expect(await charge()).toBeNull();
  });

  it('logs normally when the recurring row was removed or Google fails', async () => {
    tabs.Thakkali.splice(1, 1);
    expect(await charge()).toBeNull();
    global.fetch = vi.fn(async () => { throw new Error('down'); });
    expect(await charge({ vendor: 'Anthropic', amount: 50 })).toBeNull();
  });
});
