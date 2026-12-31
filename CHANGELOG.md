# Changelog

## [Unreleased] — Wallet store names, duplicates and cancelling

- **The card issuer is no longer used as the store.** When the parser answers "American Express" for an Amex Wallet notification, the webhook reads the store line itself (`_store-name.mjs`). If there is none, the charge waits as "Unknown store" with an **Add store name** button, and the notification text is kept with it and in the function log.
- **Tapping a category checks the sheet first.** If the charge looks already logged, the bot shows the match and asks before logging it again.
- **Cancelling one charge or all of them.** "Don't log this" drops one waiting charge. `CANCEL ALL` lists every waiting charge and asks first. Plain `CANCEL` only stops what you are in the middle of; it used to drop every waiting charge, as did the "Done" button after fixing a split.
- Reminders no longer print the year twice ("Dec 2026 2026").

## [Unreleased] — Costco price drops

### New feature: price-drop alerts for Costco receipts

- **Items are saved when a Costco receipt is logged** (`_costco-bot.mjs`, `_costco-store.mjs`) — item number, quantity, unit price after instant savings, date and warehouse go to a new Firestore collection, `costco_receipts`, one document per receipt. The id is a hash of the receipt, so a double YES or a second photo can't save it twice. UNDO and "Fix a category" keep it in step. When the photo cuts off the date, it assumes the day it was logged and says so; `COSTCO DATE` corrects it.
- **Scheduled check** (`costco-watch.mjs`, Monday and Thursday 08:00 Pacific) — compares receipts from the last 30 days with Costco's US savings page and with the household's later receipts, and sends one Telegram message with the money back, the claim-by date, and "I claimed it" / "Not a match" buttons. Silent when there is nothing to claim, with one last call within 3 days of a deadline.
- **No commands needed.** Every Costco receipt approved in the bot is watched, however it is logged: split by category, as one expense, several receipts in one photo, or a photo attached later to a typed expense. Editing the expense keeps the watch; UNDO ends it.
- **Alerts are on by default**; `COSTCO ALERTS OFF` stops them. After deploying, send `COSTCO CHECK` once to confirm Costco's page can be read from Cloud Functions.
- **Each saved receipt says how long it is watched**: the last day to claim, the next check and the last check.
- **New commands** — `COSTCO`, `COSTCO ADD` (save past receipts without logging them), `COSTCO FIX`, `REMOVE`, `DATE`, `CHECK`, `ALERTS ON/OFF`, `HELP`.
- **Receipt extraction** also returns `sold_by_weight` per item, `warehouse`, and the receipt's "2 @ 13.99" lines as `multi_buys`. Code, not the AI, matches those to items by price: on 15 real receipts the AI credited 14 of 132 quantities to the wrong item.
- **New error codes** CST-001 to CST-003.

### Changed: receipt-reading models

- Google retired `gemini-2.5-flash` and `gemini-2.5-pro` on 2026-12-01 and was answering the bot's requests with `gemini-3.5-flash-lite`. **Receipt photos and PDFs sent to the bot now use `gemini-3.8-flash`**, then `gemini-3.6-flash` and `gemini-3.5-flash-lite` as fallbacks. On 9 real Costco photos read twice, 3.8 got 146 of 146 items right against 143 before. Reads take about 10 seconds instead of 2.
- Typed expenses and phone alerts (Gemini as Groq's backup) and the savings-rate check use `gemini-3.5-flash-lite` by name, which is what was already answering.

### Notes

- Not covered: products the page lists as "Item numbers vary", local markdowns, and receipts scanned in the web app.
- Adds a seventh Cloud Scheduler job. No new secrets.

## [2026-10-26] — Split a charge across months

### New feature: installment splits

- **Split across months** (`splitPlans.js`) — spread one fixed charge (e.g. a 6-month insurance premium paid in full) evenly over N months, each row written as `Vendor n/N`. A plan divides the total into integer-cent installments that sum to exactly the total (the odd cent lands on the last month) and stops after N — the bounded cousin of recurring expenses, reusing the same replay machinery.
- **Where plans live** — `settings.splitPlans` in the central `UserSettings` sheet (not any month sheet), so installments still owed exist before their months do, and sync across devices. `placed:[]` tracks which installments are written, keeping replays idempotent.
- **Two entry points** — a "Split across months" toggle in the Add Expense dialog (writes `1/N` now, schedules the rest) and a layers action in the transaction detail panel to split an existing charge retroactively (shrinks the row to `1/N` at total/N, preserving its date, card and UUID).
- **Auto-placement** — `NewMonthDialog` writes each active plan's next installment into a newly created month automatically; a failed write is swallowed so it can never abort month creation, and the installment simply retries next month. Settings → Installments lists active plans with progress, a manual "place next" into the open month, and cancel.
- **History** — split installments log under a new `Split` action (`historyActions.js`).

## [2026-09-03] — Security: bump pdfjs-dist to 6.x

### Dependencies

- **`pdfjs-dist` 5.7.284 → 6.3.289** — resolves the high-severity advisory GHSA-hq66-cqwq-w95j ("arbitrary JavaScript execution upon opening a malicious PDF"), which affected the whole `>=5.6.83 <6.2.108` range and was failing the CI `npm audit` gate. The advisory has no in-5.x fix, so the upgrade is a major version bump. The only integration point is `src/pdfParsers.js` (statement PDF text extraction); its API surface (`getDocument`, `getTextContent`, item `transform`/`str`, `PasswordException`, and the bundled `build/pdf.worker.min.mjs` worker path) is unchanged across the bump — build and the full test suite pass.
## [2026-07-19] — Invest tab (Phase 1): HYSAs, holdings, live-ish quotes

### New feature: Invest

- **Invest dashboard tab** (`InvestTab.jsx` + `InvestOrbit/Parts/Dialogs.jsx`) — the household's investments in one place: an orbital portfolio hero (net worth center, HYSAs inner ring, equities outer, planet size honest to dollar weight), a scrolling ticker tape, both HYSAs as liquid gauges against the **$250k FDIC goal** with growth projection and years-to-goal, an account card with ‹ › switcher and 3D tilt, Apple-Stocks-style equity rows with live price ticks and today-range sparklines, and an ETF/stock split donut with a Split ⇄ Holdings toggle. Replaces Split on the mobile bottom nav (Split stays on the desktop tab switcher and moves into the header user menu on mobile).
- **"Fundient Investments" spreadsheet** (`sheetInvest.js`) — a dedicated sheet (not the monthly template, which gets copied every month) auto-provisioned on first open, shared with the household, id persisted in `settings.investSheetId`. Tabs: `Accounts` (balance/APY/goal anchors), `Activities` (Ghostfolio-style append-only BUY/SELL/DIVIDEND/DEPOSIT/WITHDRAW/INTEREST/FEE log — holdings and FIFO lots derive from it, `investMath.deriveHoldings`), `Snapshots` (balance history), `RateWatch` (written by the Phase-2 scan; the card renders an empty state until then).
- **`/api/quotes` Cloud Function** (`functions/quotes.mjs`) — authenticated Finnhub proxy (key server-side only; origin + `sec-fetch-site` + bearer-allowlist gates like the other endpoints), ≤30 symbols/request, per-instance 60s quote cache, `maxInstances: 2` to respect the free 60/min tier. Client (`useQuotes.js`) polls only while the Invest tab is mounted **and** the app is visible — $0 recurring cost by construction. New secret: `FINNHUB_API_KEY` (set it before first deploy).
- **Fidelity CSV import** (`fidelityCsvParser.js`) — auto-detects positions exports (seeds one opening lot per symbol at average cost) and activity/history exports (true BUY/SELL/DIVIDEND/DEPOSIT rows), tolerant of Fidelity's disclaimer tails, `SPAXX**` cash rows, and pending-activity lines.
- **Contribution flow-through** (`investFlowThrough.js`) — expenses saved to the *Investment* budget category (Add-Expense dialog and statement reconcile) mirror into the Investments sheet as `DEPOSIT`s via vendor rules (`settings.investAccountRules`, smart-rules semantics) and bump HYSA balances so the FDIC gauges track without manual entry. Always non-fatal.
- **Settings → Investing** (`InvestSettings.jsx`) — flow-through rules editor, pre-buy flag thresholds (Phase 2), extra ETF symbols for the split donut, link to the sheet.

### Notes

- Chart palette is CVD-validated for the dark surface (`#6366f1 #d97706 #0d9488 #f43f5e #0284c7`, adjacent-pair ΔE ≥ 13.8, ≥3:1 contrast); all Invest motion is transform/opacity-only and fully disabled under `prefers-reduced-motion` (`index.css` invest block).
- Tests: `investMath`, `fidelityCsvParser`, `sheetInvest`, `quotes-fn` suites (+69 tests, 459 total).

## [2026-06-23] — Split spending by person + Chase Freedom Rise

### New feature: Split by person

- **Split dashboard tab** (`SplitTab.jsx`) — shows household spending separated by person (you vs. partner): each person's total + transaction count, a comparison bar, and a side-by-side per-category breakdown. Replaces History on the mobile bottom nav (History stays in the desktop header).
- **"By Person" Google Sheet tab** (`sheetSplit.ensurePersonSplitSheet`) — formula-driven, mirrors the Cards Summary pattern. Two `QUERY` blocks over `History!A:K` split by the owner's card set (left = you, right = partner) plus a totals comparison. Seeded at month creation (`useMonths.createMonth`) and refreshed on Split-tab open; covers existing months (incl. older ones) on first view — no backfill.
- **Owner is derived live from the card.** Each card belongs to one person, so "who spent this" comes from the transaction's payment method via `cardOwners.js` (`ownerForCard`, `cardsForOwner`). No per-transaction tagging, no schema change.
- **Settings → People & Card Owners** — assign each card to a person (Me / Partner / —) and set the two display names. Stored as `settings.cardOwners` (`{ [card]: 'me' | 'wife' }`) and `settings.people`.

### New card

- **Chase Freedom Rise** added to the household's card list and rewards engine: flat **1.5% cash back** on all purchases. Mirrored in `src/cardRewards.js` and `functions/lib/_card-rewards.mjs` (drift-guarded by `cardRewardsSync.test.js`) and seeded into `DEFAULT_SETTINGS.cards`, so it auto-appears for existing users via the settings card-merge.

### Tests

- **ci-test-fixes** — updated `extraction`, `telegram-webhook`, and `wallet-webhook` test mocks to match the current model chain (Gemini 2.5 → Claude fallback, 6 calls), batch Telegram extraction shape, and the now-optional wallet `sheetId`. Unblocks the CI test gate that was failing the Firebase/Netlify deploys.

## [2026-06-12] — Backend migration: Netlify → Firebase

### Infrastructure

- **Hosting + API moved from Netlify to Firebase.** The SPA now serves from Firebase Hosting and all server logic runs as Firebase Cloud Functions (2nd gen, Node 22, Express `onRequest`) under `functions/`. Motivation: Netlify Pro's build-minute metering cost ~$20/mo; Firebase builds run in GitHub Actions (no build-minute billing) and Cloud Functions/Hosting usage for a single household stays in the free tier.
- **Netlify Edge Functions (Deno) + Netlify Functions (Node) → unified Cloud Functions.** `verify-user`, `claude`, `push-subscribe/unsubscribe/alert`, `telegram-webhook`, and the `mcp` server were ported with their security controls intact (origin + `sec-fetch-site` gates, token caches, rate limits, model allowlist, body caps).
- **Netlify Blobs → Firestore.** Push subscriptions (`push_subscriptions`), bot state (`bot_state`, via a Blobs-compatible adapter), and MCP rate limits (`mcp_rate_limit`) now live in Firestore. Rules are default-deny — all access is via the Admin SDK.
- **Secrets → Firebase Secret Manager** (declared in `functions/lib/secrets.mjs`, injected at cold start). Client `VITE_*` vars come from GitHub repository variables in CI.
- **CI/CD**: `.github/workflows/ci.yml` gained `deploy-live` (push to `main`/`develop` → `firebase deploy`) and `deploy-preview` (PR hosting channels).
- WhatsApp/Twilio support was dropped (was never fully activated); the bot is Telegram-only.

### Security hardening (Part E review)

- Dropped the legacy Netlify origin from the API CORS allowlist post-cutover.
- Telegram webhook-secret now compared in constant time (`timingSafeEqual` over digests).
- Added the `sec-fetch-site` check to `verify-user`, matching the Claude proxy.

## [2026-06-02] — Post-launch fixes & Bilt Blue Card

### New card

- **Bilt Blue Card** added to the household's card list and rewards engine: 3× Bilt points on dining, 2× on travel, 1× everywhere else (1.25¢/pt). Included in best-card comparisons, Cards tab analytics, bot rewards line, and Settings → Reward Rates editor.

### Schema corrections

- **V2 schema final column order**: UUID is now always the last column. Booking Method (col G) only appears on Travel and Holiday sheets where it is meaningful — all other category sheets use a 7-column layout without it. Final layout: Travel/Holiday = `Month|Year|Date|Vendor|Amount|Payment Method|Booking Method|UUID`; all others = `Month|Year|Date|Vendor|Amount|Payment Method|UUID`.

### Bug fixes

- **New expenses written to wrong row**: the Sheets API `:append` endpoint was skipping past named table ranges (RentTable, GroceryTable, etc.) inherited from the template, causing new transactions to land at row 5 instead of row 2. Fixed by reading the current row count first and writing directly to `values.length + 1` (both web and bot paths). `:append` is no longer used for V2 expense rows.
- **New month template rows**: `createMonth` now writes V2 headers to every category sheet and clears rows 2–20 to remove stale template content that caused the row positioning issue.
- **Bilt Blue Card not visible**: new default cards added in code were not surfaced to existing users whose settings were already saved. `loadUserSettings` now automatically appends any `DEFAULT_SETTINGS.cards` entries missing from the user's saved list.

## [2026-06-01] — Rewards Engine Rewrite

### Functionality

- **MCC-based reward rates**: reward calculations now use Merchant Category Codes (MCC) instead of app category names, enabling accurate per-vendor rates. A vendor table (~80 entries, `src/vendorMCC.js`) maps known merchants to their MCC; unknown vendors fall back to a category-level default.
- **Corrected rates**: CSR travel is now 8× UR via the Chase Travel portal / 4× direct (was flat 3×). Amex Blue Cash Preferred gains streaming 6%, gas 3%, and transit & rideshare 3% (all were missing). Wholesale clubs (Costco, Walmart, Target) correctly earn Amex base 1%, not 6%.
- **Booking method per transaction**: CSR airline/hotel purchases record portal vs. direct booking (col H in V2 sheets). The Add Expense dialog and receipt-scanner confirm screen show an inline toggle ("📊 8× UR — Chase Travel portal · Booked direct instead? → 4×") when card = CSR and the vendor resolves to a travel MCC. The Detail panel shows an amber "✈️ Direct booking · 4× UR" badge. The Telegram bot accepts `booking: direct` as an edit field.
- **Monthly rate auto-check** (`rate-check.mjs`, scheduled 1st of month 09:00 UTC): calls Claude Sonnet + web search against issuer pages (Bankrate fallback for Amex), compares proposed rates against the current table, and on high-confidence changes sends a Telegram notification + in-app message with the proposed diff. Low/medium-confidence findings are silently discarded.
- **`APPLY RATES` / `IGNORE` bot commands**: replying `APPLY RATES` writes the proposed rates to both household accounts. `IGNORE` discards the proposal. Nothing auto-applies.
- **User-editable rates** (Settings → Cards & Payment Methods → Reward Rates): per-card accordion with human-readable rows (Dining, Airlines portal/direct, Streaming, Gas, Transit & rideshare, US Supermarkets, Everything else), inline editing, and "Reset to defaults" per card. Changes saved to `UserSettings` and applied immediately.
- **`getEffectiveRates(settings)`**: all reward calculations — `calculateRewards`, `getBestCard`, `bestCardTable`, `buildRewardsLine`, and the Cards tab — respect user-overridden rates. Default hardcoded rates are used when no override is set.

### Data / Schema

- **V2 category-sheet schema** updated: `Month | Year | Date(C) | Vendor(D) | Amount(E) | Payment Method(F) | UUID(G) | Booking Method(H)`. Col H stores `''` (portal default) or `'direct'` for CSR travel transactions.
- **History sheet** extended to col L (`Booking Method`). Existing rows without col L read as `''`.
- **`UserSettings.cardRewardRates`**: new field (`null` = hardcoded defaults; set by APPLY RATES or Settings UI). Rate proposals stored in Netlify Blobs (`rate-proposals/latest`) between auto-check and user approval.

## [2026-05-31] — Payment Method & Card Rewards Tracking

### Functionality

- **Payment method per transaction**: every expense can now record which card/account was used. Stored in a new column on each category sheet (V2 layout, col F) and in the History sheet (col K). Card tracking applies to transactions from June 2026 onward; older rows are left blank.
- **Cards list & rules** (Settings → Cards & Payment Methods): a pre-seeded, user-editable list of cards (4 credit cards, 2 debit cards, 2 bank accounts, Cash), plus *card rules* that auto-assign a card by vendor pattern and optional category (category-specific rules win over vendor-only).
- **Auto-resolution**: the Add Expense dialog, receipt scanner, statement import, reconciliation, and the Telegram/WhatsApp bot all resolve a card automatically — Vision-extracted card (Apple/Google/Samsung Pay wallet screenshots) → fuzzy match against the cards list → card rules → manual pick.
- **Cards dashboard tab**: per-card spend totals + a filterable transaction list, plus a **Cards Summary** Google Sheet tab (formula-driven, auto-updating) created on first visit.
- **Card badges**: payment method shown on Ledger rows, History entries, and category Detail-pane vendor rows.
- **Rewards analytics** (Cards tab): rewards earned to date (Chase UR points and cash back tracked separately), per-card cash-back breakdown, Amex 6% grocery-cap progress ($6k/yr), a monthly estimated-value trend, and a static "best card per category" recommendation table.
- **Bot rewards check**: the bot confirmation message flags whether the best card was used (`📊 6% cash back — best card for Grocery ✓`) or recommends a better one with estimated savings (`⚠️ … saves ~$4.50 on this transaction`). Confirmation also links the month's Google Sheet directly.

### Data / Schema

- **V2 category-sheet schema** (effective June 2026): `Month | Year | Date | Vendor | Amount | Payment Method (F) | UUID (G)`. UUID shifted from col F to col G to make room. The bot's `appendExpense` was realigned to match.
- **History sheet**: extended to col K (`Payment Method`); the bot's history append is padded so its card also lands in col K while preserving the legacy uuid@6 layout.
- Card reward rates are **pre-seeded in code** (`src/cardRewards.js` + `netlify/functions/_card-rewards.mjs`), not environment-configurable. The two files duplicate the rate table and must be kept in sync.

## [2026-05-27] — UI Overhaul + Offline Biometric Unlock

### Visual

- Budget bars replaced with CSS `@property`-animated gradient fills (green → amber → red based on % spent). No JS colour logic — the gradient is driven entirely by the registered `--bar-pct` custom property with a CSS transition.
- Donut chart slices morph between months via imperative D3 arc tweening (700ms ease-out-quart). Slices animate from their previous position rather than redrawing, with mid-tween resume if the month changes during animation.
- Sonar pulse animation on the live status dot in the header.
- Tab switcher uses a single sliding indicator div instead of toggling active classes.
- All buttons respond with `scale(0.97)` on press.
- Month switch triggers a crossfade on the main data container.
- Hero stat sits directly on the page background (no card chrome).
- Bar thickness increased from 6px to 10px. Legend text floor raised to 12px.
- Accent colour picker in the header — single `--primary-hue` OKLCH variable, persists to `localStorage`.

### Functionality

- **Offline biometric unlock**: when the PWA is reopened without an internet connection, WebAuthn (Face ID / fingerprint) gates access to the cached dashboard profile instead of blocking on Google Sign-In. The offline session is read-only with expenses queued; the session upgrades silently when connectivity returns.
- **Background Sync**: the offline expense queue registers a `budget-sync-expenses` sync tag. On Android, the browser drains the queue when connectivity returns even if the app is in the background. On iOS, drains on next app open.
- **Sync toast**: a green "N expenses synced" banner appears briefly after the offline queue drains.
- **Offline banner** shows pending expense count when the queue is non-empty.
- Empty month states: table placeholder, donut placeholder circle, bars at 0% with budget shown.
- Unbudgeted categories display `$50 / —` instead of `$50 / $1`.
- Long category names truncated with `title` attribute for hover tooltip.
- API errors distinguish rate limit (429), access denied (403), Sheets unavailable (5xx), and offline.
- Large numbers formatted with `toLocaleString()` (e.g. 12,346 not 12346).

### Copy

- Over-budget alert: removed "aggregate", added "adjust in your spreadsheet" (actionable).
- Page title personalised to "[First name]'s Budget".
- Banner icons replaced with Lucide SVGs (EyeOff, WifiOff, CalendarX).

### Mobile

- Header icon touch targets raised to 44px minimum.
- Expense table switches to card-per-row layout below `md:` breakpoint.
- Month labels abbreviate to `Jan 2026` at narrow widths.

### Performance

- D3 imports tree-shaken to named sub-packages (`d3-shape`, `d3-scale-chromatic`, `d3-interpolate`).
- Plus Jakarta Sans loads only weights 400/500/700/800 with `font-display: optional`.

### Bug Fixes

- Budget bars use `scaleX` instead of `width` to avoid layout thrash.
- `transition-all` replaced with explicit property lists in HeaderBar.
- `font-black` replaced with `font-extrabold` where Plus Jakarta Sans caps at weight 800.
- `item.budget || 1` fallback removed — unbudgeted state is now explicit.
- Add Expense button disabled during Sheets API write to prevent double-submit.
- `--ease-spring` removed from index.css (browser unsupported); replaced with `--ease-out`.
- ARIA added to tab switcher (`role="tablist"`, `role="tab"`, `aria-selected`).
- Focus ring opacity increased to full contrast.
- `aria-label` added to icon-only buttons in HeaderBar.
- RAF unmount guard removed from BudgetBarsChart and DonutChart — the previous `isMounted` ref pattern broke silently under React 19 Strict Mode double-invoke.

---

## [2026-04] — Initial Build

- Google OAuth login with server-side email allowlist (Netlify Edge Function).
- Google Sheets as data backend — reads budget rows, writes expense entries.
- Monthly budget view: category list with actual vs. budget, running totals.
- Expense table with inline editing and add/delete.
- Per-category detail panel with transaction history.
- Donut chart (spending distribution) and budget bars chart.
- History tab — month-over-month spending trends.
- Ledger tab — full transaction log with search and filter.
- Receipt scanning via Claude Haiku (camera capture + file upload, PDF statement import).
- Bank reconciliation — CSV and PDF import, category matching.
- AI chat agent — budget questions in plain language, Claude-backed.
- Dark mode with `prefers-color-scheme` and manual toggle.
- PIN lock with PBKDF2 hashing and AES-GCM token encryption.
- Biometric unlock (WebAuthn) registered alongside PIN.
- Offline queue: writes buffered in `localStorage` when offline, replayed on reconnect.
- Service worker (Workbox): precached app shell, NetworkFirst for Sheets API.
- Web Push notifications: daily digest, over-budget alerts.
- Multi-user support: owner and viewer roles via `VIEWER_EMAILS` env var.
- Non-monthly expense tracking.
- 50/30/20 rule analysis tab.
- Smart rules: auto-categorise known vendors without an AI call.
- Draggable category order.
- Keyboard shortcuts.
- Settings panel: currency, lock timeout, push hour, category icons, accent colour.
- PWA manifest + install prompt.
