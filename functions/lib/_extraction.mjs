/**
 * AI-powered receipt extraction — Gemini primary, Claude fallback.
 * Photos and PDFs: gemini-3.8-flash → gemini-3.6-flash → gemini-3.5-flash-lite
 *                  → Groq (photos only) → claude-sonnet-4-6 → claude-haiku-4-5
 * Typed text:      Groq → gemini-3.5-flash-lite → Claude
 * Files in lib/ are shared modules, not standalone deployed functions.
 */

import { GROQ_URL, GROQ_TEXT_MODEL, GROQ_VISION_MODEL, groqParams, groqContent, reportGroqFailure } from './_groq.mjs';

const GEMINI_API_KEY    = process.env.GEMINI_API_KEY;
const GEMINI_URL        = 'https://generativelanguage.googleapis.com/v1beta/models';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_URL     = 'https://api.anthropic.com/v1/messages';

// On 9 real Costco photos, read twice each, 3.8 and 3.6 got 146 of 146 items
// right and 3.5-flash-lite 144, but they take about 10 s a read against 2 s.
const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
// Typed text needs speed: the wallet webhook has 30 s in all.
const GEMINI_TEXT_MODEL = 'gemini-3.5-flash-lite';
const CLAUDE_MODELS = ['claude-sonnet-4-6', 'claude-haiku-4-5'];
const PRIMARY_MODEL = GEMINI_MODELS[0];
const VISION_RETRIES = 1;  // slow reads: leave time for the fallbacks within the bot's 120 s
const TEXT_RETRIES   = 2;

const CATEGORIES = [
  'Grocery', 'Eating Out', 'Misc', 'Travel', 'Thakkali', 'Entertainment',
  'Investment', 'Car Payments', 'Utilities', 'Rent', 'Health', 'Furniture', 'Holiday', 'Wi-Fi',
];

const SYSTEM_PROMPT = `You are a transaction parser for a personal budget tracker. Extract structured data from images (receipt photos, wallet app screenshots like Apple Pay/Google Pay/Samsung Pay, bank app screenshots, SMS notification screenshots) and return ONLY valid JSON — no markdown, no explanation, no preamble.`;

/** Today in YYYY-MM-DD. Isolated so tests can freeze it. */
/**
 * The household's timezone.
 *
 * Cloud Functions runs in UTC, so `new Date().toISOString()` is the UTC date —
 * which after ~5pm Pacific is already TOMORROW. Every evening expense was being
 * dated a day late, and one logged late on the 31st landed in the NEXT month's
 * sheet entirely.
 *
 * Mirrors the timezone _error-log.mjs already uses for digest timestamps.
 */
export const HOUSEHOLD_TZ = 'America/Los_Angeles';

/** Today where the user actually is, as YYYY-MM-DD. */
export function todayISO(now = new Date()) {
  // en-CA formats as YYYY-MM-DD, which is exactly the shape we store.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: HOUSEHOLD_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/**
 * Statement/receipt dates are often printed as MM/DD with no year (Amex BCP
 * does this). Without today's date in the prompt the model invents a year from
 * its training prior — historically 2024 — and `_bot-core` then routes the
 * expense to the wrong year tab. Every prompt builder gets this block.
 */
function dateRules(today) {
  const year = Number(today.slice(0, 4));
  return `- Today is ${today}. If a transaction date shows no year (e.g. "03/14" or "Mar 14"), use the most recent past occurrence of that month/day: never a future date, and never earlier than ${year - 1} unless the year is printed on the document.
- If a year IS printed, use it exactly as printed.`;
}

function buildUserPrompt(today = todayISO()) {
  return `Extract data from this transaction image. The image could be:
- A physical receipt photo
- A wallet app screenshot (Apple Pay, Google Pay, Samsung Pay, Venmo, Zelle, PayPal, etc.)
- A bank app or SMS notification screenshot showing a charge or transfer

Return EXACTLY this JSON structure:

{"store_name":"Store Name","purchase_date":"YYYY-MM-DD","total_amount":45.23,"tax_amount":3.50,"currency":"USD","items":[{"name":"Item name","amount":5.99,"item_category":"Grocery","code":"1234567","sold_by_weight":false}],"discounts":[{"applies_to_code":"1234567","amount":4.00}],"reward_category":"Grocery","is_transfer":false,"payment_method":"Chase Sapphire Reserve","warehouse":null,"multi_buys":[]}

Rules:
- store_name: The merchant/vendor name (for transfers, use the recipient name)
- purchase_date: Date in YYYY-MM-DD format. If unclear, use null
${dateRules(today)}
- total_amount: Final total/charge amount. Must be a positive number, no currency symbol
- tax_amount: Tax amount if shown, else null
- currency: 3-letter ISO code visible (USD, INR, EUR, GBP, etc.). Default "USD" if not shown
- items: Array of line items, each {name, amount, item_category, code}. amount is a POSITIVE price. Empty array [] for non-receipt images
- item_category (per line item): your best guess of which budget category that single item belongs to, exactly one of: ${CATEGORIES.join(', ')}. Use it for receipts that mix categories (e.g. a Costco run with groceries + clothing + electronics). If you cannot tell for an item (e.g. ambiguous clothing/electronics), use null and the user will be asked.
- code (per line item): the item/article number printed next to that line, as a string (Costco prints a 6-7 digit article number). Use null if the line has no number.
- sold_by_weight (per line item): true if the price depends on weight (a printed weight or per-pound price, or fresh meat, seafood or deli cut to weight), else false.
- discounts: Array of coupon / instant-savings / manufacturer-discount lines, each {applies_to_code, amount}. On a Costco instant-savings line like "0000385751 / 1860911  -4.00", applies_to_code is the article number AFTER the "/" (here "1860911") — the item it reduces — and amount is the POSITIVE dollars saved (4.00). Put every discount here; NEVER list a discount as an item and NEVER give an item a negative amount. Empty array [] if there are no discounts.
- reward_category: MUST be exactly one of: ${CATEGORIES.join(', ')}. Pick the closest match. Use "Misc" if none fit. For transfers (is_transfer=true), set to null (user will pick).
- is_transfer: true if this is a peer-to-peer payment, money transfer, or sending money (Zelle, Venmo, PayPal P2P, bank transfer, "sent to" someone). false for purchases at merchants.
- payment_method: The card or account name if visible. On Apple Pay / Google Pay / Samsung Pay wallet screenshots the card name appears prominently near the top (e.g. "Sapphire Reserve", "Blue Cash Preferred") — extract it exactly as shown. Use null if no card is visible.
- warehouse: For a Costco receipt, the warehouse name and number printed at the top (e.g. "Kirkland #8"). null for anything else.
- multi_buys: On a Costco receipt, copy every "3 @ 4.99" line, in order, as {"quantity":3,"unit_price":4.99}. Copy them exactly as printed; do not work out which item each belongs to, and do not change any item's amount, which stays the printed line total. [] if there are none.

If the image is completely unreadable, return:
{"store_name":null,"purchase_date":null,"total_amount":null,"tax_amount":null,"currency":"USD","items":[],"reward_category":null,"is_transfer":false,"payment_method":null}

Respond with ONLY the JSON object. No other text.`;
}

/** Non-purchase categories the parser may report. Anything else becomes 'other'. */
const NON_PURCHASE_KINDS = ['declined', 'statement', 'deposit', 'payment', 'refund', 'other'];

/** Extra prompt rules for callers that must tell purchases from other notifications. */
const NON_PURCHASE_RULES = `
- The first line is often the notification title, which names the card or its issuer ("American Express", "Quicksilver Credit Card"). That is NEVER store_name. "American Express / Blue Bottle, Seattle, WA / $12.00" is store_name "Blue Bottle". If no store is named, store_name is null; it is still a purchase.
- is_purchase: true ONLY if the text reports money that was just spent at a merchant (an approved purchase or charge). false for anything else: a declined or failed purchase, a statement or bill ready, a payment due/reminder, a deposit or incoming transfer, a payment you made toward your own card/loan/autopay confirmation, a refund or credit, a security alert or one-time code, greetings or random text. When a real purchase is described but hard to read, still answer true.
- non_purchase_kind: when is_purchase is false, one of ${NON_PURCHASE_KINDS.join(', ')} (declined = declined/failed purchase; statement = statement/bill/payment-due notice; deposit = money received; payment = payment or autopay toward an account; refund = refund/credit/reversal; other = anything else). null when is_purchase is true.`;

function buildTextPrompt(text, today = todayISO(), { detectNonPurchase = false } = {}) {
  const shape = detectNonPurchase
    ? '{"store_name":"...","purchase_date":"YYYY-MM-DD","total_amount":45.23,"tax_amount":null,"currency":"USD","items":[],"reward_category":"...","is_transfer":false,"payment_method":null,"is_purchase":true,"non_purchase_kind":null}'
    : '{"store_name":"...","purchase_date":"YYYY-MM-DD","total_amount":45.23,"tax_amount":null,"currency":"USD","items":[],"reward_category":"...","is_transfer":false,"payment_method":null}';
  const empty = detectNonPurchase
    ? '{"store_name":null,"purchase_date":null,"total_amount":null,"tax_amount":null,"currency":"USD","items":[],"reward_category":null,"is_transfer":false,"payment_method":null,"is_purchase":false,"non_purchase_kind":"other"}'
    : '{"store_name":null,"purchase_date":null,"total_amount":null,"tax_amount":null,"currency":"USD","items":[],"reward_category":null,"is_transfer":false,"payment_method":null}';
  return `Extract transaction data from this text (likely a bank SMS, payment notification, or transaction alert):

"""
${text}
"""

Return EXACTLY this JSON structure:
${shape}

Rules:
- store_name: Merchant/vendor name from the text (for transfers, use the recipient name)
- purchase_date: Date in YYYY-MM-DD if mentioned. If not, use null
${dateRules(today)}
- total_amount: The charge amount exactly as printed, in its ORIGINAL currency. Positive number, no currency symbol. Do not convert it to dollars
- tax_amount: null (text usually doesn't mention tax separately)
- currency: 3-letter ISO code of the currency total_amount is written in. Detect from the symbol or code in the text: $ = USD, € = EUR, £ = GBP, ₹ = INR (also "Rs" and "INR"), or a printed code such as CAD, AUD, CHF, JPY. "€16.00" is total_amount 16 with currency "EUR". Default "USD" only when the text shows a $ or no currency at all
- items: Always empty []
- reward_category: MUST be exactly one of: ${CATEGORIES.join(', ')}. Pick closest match based on merchant. Use "Misc" if unclear. For transfers, set to null.
- is_transfer: true if this is a peer-to-peer payment (Zelle, Venmo, PayPal P2P, bank transfer "to" someone). false for merchant charges.
- payment_method: The card or account name if the text names it (e.g. "Chase Sapphire Reserve", "Card ending 1234", "Amex Gold"). Extract it exactly as shown. Use null if no card/account is mentioned.${detectNonPurchase ? NON_PURCHASE_RULES : ''}

If the text doesn't look like a transaction notification (e.g., random text, greetings), return:
${empty}

Respond with ONLY the JSON object. No other text.`;
}

/* ── sanitization ── */

/**
 * Second line of defence for the missing-year problem (see `dateRules`).
 * If the model still returns an implausible year — a future date, or older than
 * last year — remap to the most recent past occurrence of that month/day.
 * Conservative by design: a plausible year is never rewritten, and an
 * unparseable value is left alone for the caller to reject.
 */
/**
 * Coerce whatever the model returned into YYYY-MM-DD.
 *
 * The prompt asks for YYYY-MM-DD, but models drift — and every guard
 * downstream assumed compliance. repairPurchaseYear matched strict ISO only,
 * so a receipt dated "07/15/2024" sailed past the stale-year check with its
 * wrong year intact, and then got written to the sheet in that shape too.
 * That is how a real receipt ended up routed at "July 2024" and failed with
 * SHT-002 (2026-07-29).
 *
 * Day/month order is read as US convention (MM/DD), matching the receipts this
 * app actually sees — dollars, US cards. A date that cannot be read confidently
 * is returned untouched rather than guessed at: a wrong date silently written
 * to a budget is worse than one that fails loudly.
 */
export function normalizePurchaseDate(value) {
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (!s) return value;

  const pad = (n) => String(n).padStart(2, '0');
  const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

  // Already strict ISO — the common, compliant case.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Sloppy ISO: 2024-7-5
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return iso(m[1], m[2], m[3]);

  // ISO timestamp: keep the date half.
  m = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(s);
  if (m) return m[1];

  // US slash/dash: 7/15/2024, 07-15-24
  m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const [, mo, d, rawY] = m;
    const y = rawY.length === 2 ? String(2000 + Number(rawY)) : rawY;
    if (Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= 31) {
      return iso(y, mo, d);
    }
    return value; // out of range — do not guess
  }

  // Long form: "July 15, 2024" / "15 July 2024"
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    const dt = new Date(parsed);
    return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }

  return value;
}

export function repairPurchaseYear(dateStr, today = todayISO()) {
  if (typeof dateStr !== 'string') return dateStr;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return dateStr;

  const [, y, mo, d] = m;
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const asMs = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(asMs) || Number.isNaN(todayMs)) return dateStr;

  const currentYear = Number(today.slice(0, 4));
  const GRACE_MS = 2 * 24 * 60 * 60 * 1000; // clock skew / timezone slack
  const tooFuture = asMs > todayMs + GRACE_MS;
  const tooOld = Number(y) < currentYear - 1;
  if (!tooFuture && !tooOld) return dateStr;

  // Prefer this year; fall back to last year when that would still be future.
  for (const candidateYear of [currentYear, currentYear - 1]) {
    const candidate = `${candidateYear}-${mo}-${d}`;
    const ms = Date.parse(`${candidate}T00:00:00Z`);
    if (!Number.isNaN(ms) && ms <= todayMs + GRACE_MS) {
      if (candidate !== dateStr) {
        console.warn(`repairPurchaseYear: remapped ${dateStr} → ${candidate} (today ${today})`);
      }
      return candidate;
    }
  }
  return dateStr;
}

export function sanitizeExtraction(data) {
  if (!data || typeof data !== 'object') return data;
  const result = { ...data };

  if (typeof result.purchase_date === 'string') {
    // Normalize the shape BEFORE repairing the year — the year guard only
    // recognises YYYY-MM-DD, so anything else silently bypassed it.
    result.purchase_date = repairPurchaseYear(normalizePurchaseDate(result.purchase_date));
  }

  if (typeof result.store_name === 'string') {
    result.store_name = safeString(result.store_name);
  }
  if (typeof result.payment_method === 'string') {
    result.payment_method = safeString(result.payment_method);
  }
  if (result.warehouse !== undefined) {
    result.warehouse = typeof result.warehouse === 'string' ? safeString(result.warehouse) : null;
  }
  if (typeof result.reward_category === 'string') {
    // Not 'Misc': that would be indistinguishable from a real Misc answer and
    // could corroborate Groq's own Misc. null is what transfers already yield.
    if (!CATEGORIES.includes(result.reward_category)) {
      result.reward_category = null;
    }
  }
  if (typeof result.total_amount === 'number') {
    result.total_amount = Math.abs(result.total_amount);
  }
  if (Array.isArray(result.items)) {
    result.items = result.items.map(item => {
      const out = {
        ...item,
        name: typeof item.name === 'string' ? safeString(item.name) : item.name,
        // Item amounts keep their sign. Math.abs() used to run here and turned a
        // −$4 Costco instant-savings line (misfiled by the model as an item) into
        // a +$4 PHANTOM CHARGE. Discounts now travel in result.discounts, and a
        // stray negative item is netted by applyDiscounts — neither wants abs.
        amount: item.amount,
        // Per-item category hint: keep only if it's a known category, else null
        // (the deterministic categorizer + user picker handle the rest).
        item_category: CATEGORIES.includes(item.item_category) ? item.item_category : null,
      };
      // Article/item number, used to net discounts onto the right line. Only
      // set when present, so items that never carried a code stay unchanged.
      if (item.code != null) {
        const codeStr = String(item.code).trim();
        out.code = codeStr ? safeString(codeStr) : null;
      }
      if (item.sold_by_weight !== undefined) out.sold_by_weight = item.sold_by_weight === true;
      return out;
    });
  }
  // Discount lines (coupons / instant savings) travel in their own array so a
  // saving is never a line item. Keep only entries with a usable positive
  // amount; the code they reference may be absent (an unmatched discount still
  // folds into the remainder downstream rather than being dropped).
  if (Array.isArray(result.discounts)) {
    result.discounts = result.discounts
      .map(d => (d && typeof d === 'object') ? {
        applies_to_code: d.applies_to_code == null ? null : safeString(String(d.applies_to_code).trim()),
        amount: typeof d.amount === 'number' ? Math.abs(d.amount) : Math.abs(Number(d.amount)),
      } : null)
      .filter(d => d && Number.isFinite(d.amount) && d.amount > 0);
  } else if (result.discounts !== undefined) {
    result.discounts = [];
  }
  // "3 @ 4.99" lines, for the Costco price check.
  if (result.multi_buys !== undefined) {
    result.multi_buys = (Array.isArray(result.multi_buys) ? result.multi_buys : [])
      .map(m => ({ quantity: Number(m?.quantity), unit_price: Number(m?.unit_price) }))
      .filter(m => m.quantity > 0 && m.unit_price > 0 && Number.isFinite(m.quantity * m.unit_price));
  }
  if (typeof result.is_transfer !== 'boolean') {
    result.is_transfer = false;
  }
  if (typeof result.currency !== 'string' || result.currency.length !== 3) {
    result.currency = 'USD';
  } else {
    result.currency = result.currency.toUpperCase();
  }
  return result;
}

function safeString(value) {
  if (typeof value !== 'string' || value.length === 0) return value;
  const trimmed = value.trim();
  if (trimmed.length === 0) return value;
  const c = trimmed.charCodeAt(0);
  if (c === 0x3d || c === 0x2b || c === 0x2d || c === 0x40 ||
      c === 0x0d || c === 0x0a || c === 0x09) {
    return "'" + value;
  }
  return value;
}

function parseJSON(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('No JSON in response');
  return JSON.parse(match[0]);
}

/* ── Gemini API ── */

async function callGemini(model, base64, mediaType, userPrompt) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured');

  const url = `${GEMINI_URL}/${model}:generateContent?key=${GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [
        { inline_data: { mime_type: mediaType, data: base64 } },
        { text: userPrompt ?? buildUserPrompt() },
      ] }],
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Gemini API (${model}): ${msg}`);
  }

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseJSON(text);
}

async function callGeminiText(model, text, opts) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured');

  const url = `${GEMINI_URL}/${model}:generateContent?key=${GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildTextPrompt(text, undefined, opts) }] }],
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Gemini API (${model}): ${msg}`);
  }

  const data = await res.json();
  const responseText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseJSON(responseText);
}

/* ── Claude API ── */

async function callClaude(model, base64, mediaType, userPrompt) {
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured');

  const contentBlock = mediaType === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }
    : { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } };

  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: [contentBlock, { type: 'text', text: userPrompt ?? buildUserPrompt() }],
      }],
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Claude API (${model}): ${msg}`);
  }

  const data = await res.json();
  const text = data.content?.[0]?.text || '';
  return parseJSON(text);
}

async function callClaudeText(model, text, opts) {
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured');

  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: buildTextPrompt(text, undefined, opts) }],
      }],
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Claude API (${model}): ${msg}`);
  }

  const data = await res.json();
  const responseText = data.content?.[0]?.text || '';
  return parseJSON(responseText);
}

/* ── Groq ──────────────────────────────────────────────────────────────────
   Groq is the cheap, fast first choice for TEXT. For IMAGES it stays a
   fallback, on measurement rather than taste: an eval over the receipts already
   in Drive (scripts/eval-vision.mjs) found its reading accurate — 9/9 exact on
   vendor and amount — but only 10 of 17 requests completed at all, 8 of those 10
   needed rate-limit backoff, and the mean latency was 36s against Gemini's 16s.
   Inside a 120s webhook that also uploads to Drive and writes to Sheets, that is
   a throughput problem, not an accuracy one.

   Groq has no documented PDF support, so the PDF path skips it entirely. */

// Groq model ids and the request quirks of reasoning models live in _groq.mjs.

async function callGroq(messages, model) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY not configured');

  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model, temperature: 0,
      ...groqParams(model),
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    await reportGroqFailure(model, res.status, err?.error);
    throw new Error(`Groq API (${model}): ${err?.error?.message || `HTTP ${res.status}`}`);
  }
  const data = await res.json();
  return parseJSON(groqContent(data));
}

const callGroqVision = (base64, mediaType, userPrompt) => callGroq([{
  role: 'user',
  content: [
    { type: 'text', text: userPrompt ?? buildUserPrompt() },
    { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } },
  ],
}], GROQ_VISION_MODEL);

const callGroqText = (text, opts) => callGroq(
  [{ role: 'user', content: buildTextPrompt(text, undefined, opts) }], GROQ_TEXT_MODEL
);

/* ── public extraction with full fallback chain ── */

/**
 * Walks a provider chain and returns the first usable answer.
 *
 * Each step is `{ label, run, retries }`. Keeping the walk in one place means
 * the ORDER of providers is data, not control flow duplicated three times — the
 * whole point of the Groq-first reshuffle was that the order had to change in
 * three functions at once.
 */
async function runChain(flow, steps) {
  let lastError;
  for (const step of steps) {
    const attempts = (step.retries ?? 0) + 1;
    for (let i = 0; i < attempts; i++) {
      try {
        return { ok: true, raw: await step.run(), model: step.label };
      } catch (e) {
        lastError = e;
        console.warn(`${flow}: ${step.label} attempt ${i + 1} failed:`, e.message);
      }
    }
  }
  console.error(`EXTR-005 — All extraction models exhausted (${flow}):`, lastError?.message);
  return { ok: false, error: 'illegible', message: lastError?.message };
}

const isPdf = (mediaType) => mediaType === 'application/pdf';

/** Image/PDF chain: Gemini leads, Groq covers, Claude is the last straw. */
function visionSteps(base64, mediaType, userPrompt) {
  const steps = [
    { label: PRIMARY_MODEL, retries: VISION_RETRIES, run: () => callGemini(PRIMARY_MODEL, base64, mediaType, userPrompt) },
    ...GEMINI_MODELS.slice(1).map(model => ({ label: model, run: () => callGemini(model, base64, mediaType, userPrompt) })),
  ];
  // Groq documents image input only — sending it a PDF would burn a step to
  // reach the same Claude fallback more slowly.
  if (!isPdf(mediaType)) {
    steps.push({ label: GROQ_VISION_MODEL, run: () => callGroqVision(base64, mediaType, userPrompt) });
  }
  steps.push(...CLAUDE_MODELS.map(model => ({ label: model, run: () => callClaude(model, base64, mediaType, userPrompt) })));
  return steps;
}

export async function extractReceipt(base64, mediaType) {
  const res = await runChain('extractReceipt', visionSteps(base64, mediaType));
  return res.ok
    ? { ok: true, data: sanitizeExtraction(res.raw), model: res.model }
    : res;
}

/* ── Batch extraction (one image → multiple transactions) ── */

function buildBatchUserPrompt(today = todayISO()) {
  return `Analyze this image and extract ALL distinct transactions it contains. The image could be:
- A bank app transaction history or statement screenshot (may show many charges)
- An Apple Wallet, Google Pay, or Samsung Pay history screen (may show several payments)
- A single physical receipt photo (one transaction)
- A single wallet-app confirmation screen (one transaction)

Return EXACTLY this JSON structure — always a "transactions" array, even for a single transaction:

{"transactions":[{"store_name":"Store Name","purchase_date":"YYYY-MM-DD","total_amount":45.23,"tax_amount":null,"currency":"USD","items":[{"name":"Item name","amount":5.99,"item_category":"Grocery","code":"1234567","sold_by_weight":false}],"discounts":[{"applies_to_code":"1234567","amount":4.00}],"reward_category":"Grocery","is_transfer":false,"payment_method":"Chase Sapphire Reserve","warehouse":null,"multi_buys":[]}]}

Rules for each transaction object in the array:
- store_name: The merchant/vendor name (for transfers, use the recipient name)
- purchase_date: Date in YYYY-MM-DD format. If unclear, use null
${dateRules(today)}
- total_amount: Final charge/payment amount. Must be a positive number, no currency symbol
- tax_amount: Tax amount if shown, else null
- currency: 3-letter ISO code (USD, INR, EUR, GBP, etc.). Default "USD" if not shown
- items: Array of line items, each {name, amount, item_category, code}. amount is a POSITIVE price. Use [] unless this is a physical receipt with itemized lines
- item_category (per line item): best guess of the budget category for that single item, exactly one of: ${CATEGORIES.join(', ')}, or null if ambiguous (e.g. clothing/electronics). Used to split mixed receipts.
- code (per line item): the item/article number printed next to that line, as a string (Costco prints a 6-7 digit article number), or null if none.
- sold_by_weight (per line item): true if the price depends on weight (a printed weight or per-pound price, or fresh meat, seafood or deli cut to weight), else false.
- discounts: Array of coupon / instant-savings / manufacturer-discount lines, each {applies_to_code, amount}. On a Costco instant-savings line like "0000385751 / 1860911  -4.00", applies_to_code is the article number AFTER the "/" ("1860911") and amount is the POSITIVE dollars saved (4.00). Put every discount here; NEVER list a discount as an item and NEVER give an item a negative amount. Empty array [] if none.
- reward_category: MUST be exactly one of: ${CATEGORIES.join(', ')}. Pick the closest match. Use "Misc" if none fit. For transfers (is_transfer=true), set to null.
- is_transfer: true if this is a peer-to-peer payment (Zelle, Venmo, PayPal P2P, bank transfer "sent to" someone). false for merchant purchases.
- payment_method: Card or account name if visible, else null
- warehouse: For a Costco receipt, the warehouse name and number printed at the top (e.g. "Kirkland #8"). null for anything else.
- multi_buys: On a Costco receipt, copy every "3 @ 4.99" line, in order, as {"quantity":3,"unit_price":4.99}. Copy them exactly as printed; do not work out which item each belongs to, and do not change any item's amount, which stays the printed line total. [] if there are none.

If the image is completely unreadable or contains no transactions, return: {"transactions":[]}

Respond with ONLY the JSON object. No other text.`;
}

function parseBatchJSON(raw) {
  return Array.isArray(raw?.transactions) ? raw.transactions : [];
}

export async function extractReceiptBatch(base64, mediaType) {
  const prompt = buildBatchUserPrompt();
  const res = await runChain('extractReceiptBatch', visionSteps(base64, mediaType, prompt));
  if (!res.ok) return res;
  const transactions = parseBatchJSON(res.raw).map(sanitizeExtraction).filter(t => t.total_amount != null);
  return { ok: true, transactions, model: res.model };
}

/**
 * Pull a transaction out of free text.
 *
 * `detectNonPurchase` is opt-in and only the wallet webhook sets it: the phone
 * trigger fires on every bank notification, so it needs `is_purchase` /
 * `non_purchase_kind` to skip statements, declines, deposits and refunds. Other
 * callers (the bot's typed-expense path) neither send the extra rules nor see the
 * flag, so "coffee 5" can never come back as a non-purchase. When asked, a
 * missing or unparseable flag means purchase — never drop a real charge because
 * the model left a field out.
 */
export async function extractTransactionText(text, { detectNonPurchase = false } = {}) {
  const opts = { detectNonPurchase };
  // Text has no throughput objection — the rate-limit and latency problems that
  // keep Groq second for images do not apply to a short SMS string — so here it
  // leads and the heavier providers are the fallback.
  const res = await runChain('extractTransactionText', [
    { label: GROQ_TEXT_MODEL, retries: 1, run: () => callGroqText(text, opts) },
    { label: GEMINI_TEXT_MODEL, retries: TEXT_RETRIES, run: () => callGeminiText(GEMINI_TEXT_MODEL, text, opts) },
    ...CLAUDE_MODELS.map(model => ({ label: model, run: () => callClaudeText(model, text, opts) })),
  ]);
  if (!res.ok) return res;
  const data = sanitizeExtraction(res.raw);
  if (data && typeof data === 'object') {
    if (detectNonPurchase) {
      const notPurchase = data.is_purchase === false || data.is_purchase === 'false';
      data.is_purchase = !notPurchase;
      data.non_purchase_kind = notPurchase
        ? (NON_PURCHASE_KINDS.includes(data.non_purchase_kind) ? data.non_purchase_kind : 'other')
        : null;
    } else {
      delete data.is_purchase;
      delete data.non_purchase_kind;
    }
  }
  return { ok: true, data, model: res.model };
}

export { CATEGORIES };

/* Exported for scripts/eval-vision.mjs so an offline provider comparison runs the
 * EXACT prompts production uses. An eval against a lookalike prompt measures the
 * lookalike, not the bot. Not used by any deployed code path. */
export const __evalInternals = { SYSTEM_PROMPT, buildUserPrompt, buildTextPrompt, parseJSON };
