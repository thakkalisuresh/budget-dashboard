import { it, expect, vi, beforeEach } from 'vitest';

// The smallest React that can run one hook: state lives in `cells`, and render()
// calls the hook again to see the latest of it. Effects are not needed here.
let cells, cursor;
const cell = (init) => {
  const i = cursor++;
  if (!(i in cells)) cells[i] = init();
  return i;
};
vi.mock('react', () => ({
  useState: (init) => {
    const i = cell(() => (typeof init === 'function' ? init() : init));
    return [cells[i], v => { cells[i] = typeof v === 'function' ? v(cells[i]) : v; }];
  },
  useRef: (init) => cells[cell(() => ({ current: init }))],
  useCallback: (fn) => fn,
  useEffect: () => {},
}));

const documents = {}; // file name → what Claude reads from it
vi.mock('../receiptHelpers.js', async (orig) => ({
  ...(await orig()),
  extractFromFile: vi.fn(async (file) => {
    if (file.failsOnce) { file.failsOnce = false; throw new Error('read failed'); }
    return documents[file.name];
  }),
  checkDuplicatesByMonth: async (rows, _token, _months, openMonth) =>
    rows.map(r => ({ ...r, selected: true, txDate: '2026-06-09', target: openMonth })),
}));

const save = vi.fn();
vi.mock('../useExpense.js', () => ({ addOrUpdateExpense: (...args) => save(...args) }));

const { useReceiptScanner } = await import('../useReceiptScanner.js');

// eslint-disable-next-line react-hooks/rules-of-hooks
const render = () => { cursor = 0; return useReceiptScanner({ accessToken: 't', sheetId: 'jun', monthName: 'June 2026' }); };
const scan = (...files) => render().handleFileChange({ target: { files } });

const row = (vendor) => ({ vendor, amount: 10, category: 'Misc', date: '06/09' });
const STATEMENT = { name: 'statement.png' };
const RECEIPT   = { name: 'receipt.png' };

beforeEach(() => {
  cells = [];
  save.mockReset();
  documents['statement.png'] = { type: 'statement', transactions: [row('Netflix'), row('Shell')] };
  documents['receipt.png']   = { type: 'receipt', vendor: 'Walmart', amount: 20, category: 'Grocery', date: null };
});

it('finishes after importing a single statement instead of reviewing it again', async () => {
  await scan(STATEMENT);
  expect(render().phase).toBe('statement-reviewing');
  await render().handleStatementImport();
  expect(render().phase).toBe('summary');
  expect(save).toHaveBeenCalledTimes(2);
});

it('still reviews a receipt that was picked together with a statement', async () => {
  await scan(STATEMENT, RECEIPT);
  await render().handleStatementImport();
  expect(render().phase).toBe('confirming');
  expect(render().vendor).toBe('Walmart');
});

it('moves on to the receipt after a statement that was only readable the second time', async () => {
  await scan({ ...STATEMENT, failsOnce: true }, RECEIPT);
  expect(render().phase).toBe('statement-reviewing');
  await render().handleStatementImport();
  expect(render().phase).toBe('confirming');
  expect(render().vendor).toBe('Walmart');
});

const failFor = (vendor) => save.mockImplementation(async (_category, v) => {
  if (v === vendor) throw new Error('quota');
});

it('reports the statement rows that failed apart from the ones that saved', async () => {
  failFor('Shell');
  await scan(STATEMENT);
  await render().handleStatementImport();
  const s = render();
  expect(s.phase).toBe('summary');
  expect(s.stmtSaved.map(t => t.vendor)).toEqual(['Netflix']);
  expect(s.stmtFailed.map(t => t.vendor)).toEqual(['Shell']);
});

it.each(['handleClose', 'handleSkip'])(
  'still shows failed rows when the receipt after the statement is dropped with %s', async (leave) => {
    failFor('Shell');
    await scan(STATEMENT, RECEIPT);
    await render().handleStatementImport();
    await render()[leave]();
    expect(render().phase).toBe('summary');
    render().handleClose();
    expect(render().phase).toBe('idle');
    expect(render().stmtFailed).toEqual([]);
  });
