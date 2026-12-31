// A store name with a stray < made Telegram refuse the whole message.
import { it, expect, vi, afterEach } from 'vitest';

vi.stubEnv('TELEGRAM_BOT_TOKEN', 't');
const { sendMessage } = await import('../../functions/lib/_telegram.mjs');
afterEach(() => vi.unstubAllGlobals());

const reply = (status, body) => new Response(JSON.stringify(body), { status });

it('sends again as plain text when Telegram cannot read the formatting', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(reply(400, { ok: false, description: "Bad Request: can't parse entities: byte 9" }))
    .mockResolvedValueOnce(reply(200, { ok: true }));
  vi.stubGlobal('fetch', fetchMock);
  const res = await sendMessage(1, 'Toys <3 Us', [[{ text: 'YES', callback_data: 'YES' }]]);
  expect(res.ok).toBe(true);
  const [first, second] = fetchMock.mock.calls.map(c => JSON.parse(c[1].body));
  expect(first.parse_mode).toBeTruthy();
  expect(second.parse_mode).toBeUndefined();
  expect(second).toMatchObject({ text: 'Toys <3 Us', reply_markup: first.reply_markup });
});

it('reports other refusals without a second try', async () => {
  const fetchMock = vi.fn(async () => reply(403, { ok: false, description: 'Forbidden: bot was blocked by the user' }));
  vi.stubGlobal('fetch', fetchMock);
  expect((await sendMessage(1, 'hi')).ok).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
