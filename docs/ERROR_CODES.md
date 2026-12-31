# Error codes

> **Generated file — do not edit by hand.**
> Source of truth: `functions/lib/_error-codes.mjs`. Regenerate with `npm run errdoc`.

72 codes across 15 domains.

Codes appear wherever the failure surfaces: in the bot's reply, on the
dashboard crash screen, in the wallet webhook response body, in Cloud Logging,
and in the daily Telegram digest.

**You can also just ask the bot.** Send it a code — `SHT-009`, or
"what does SHT-009 mean" — and it replies with the entry below.

## Severity

- 🔴 fatal — the action did not happen; the user must retry
- 🟡 degraded — the action happened but something was lost or skipped
- ⚙️ config — nothing will work until a setting or secret is changed

## Index

| Code | Severity | What it means |
|---|---|---|
| [`CFG-001`](#cfg-001) | config | VITE_TEMPLATE_SHEET_ID not configured |
| [`CFG-002`](#cfg-002) | config | Google Drive credentials missing |
| [`CFG-003`](#cfg-003) | config | GEMINI_API_KEY not configured |
| [`CFG-004`](#cfg-004) | config | ANTHROPIC_API_KEY not configured |
| [`CFG-005`](#cfg-005) | config | GROQ_API_KEY not configured |
| [`CFG-006`](#cfg-006) | config | Telegram bot not configured |
| [`CFG-007`](#cfg-007) | degraded | No Telegram chat mapping for this user |
| [`CFG-008`](#cfg-008) | config | ALLOWED_EMAILS not configured |
| [`CFG-009`](#cfg-009) | config | WALLET_WEBHOOK_SECRET not configured |
| [`AUTH-001`](#auth-001) | config | Google token refresh failed — token revoked or expired |
| [`AUTH-002`](#auth-002) | fatal | Wallet webhook rejected an unauthorized request |
| [`AUTH-003`](#auth-003) | fatal | Telegram webhook signature rejected |
| [`AUTH-004`](#auth-004) | fatal | Telegram user not on the allow list |
| [`AUTH-005`](#auth-005) | fatal | Sheets access denied |
| [`SHT-001`](#sht-001) | fatal | Sheets API returned an error |
| [`SHT-002`](#sht-002) | fatal | No sheet found for month |
| [`SHT-003`](#sht-003) | fatal | Unknown category |
| [`SHT-004`](#sht-004) | fatal | Row with UUID not found |
| [`SHT-005`](#sht-005) | fatal | Sheet tab not found |
| [`SHT-006`](#sht-006) | fatal | Salary row not found in Totals |
| [`SHT-007`](#sht-007) | fatal | Totals sheet is full |
| [`SHT-008`](#sht-008) | fatal | Category already exists |
| [`SHT-009`](#sht-009) | fatal | Expense write failed |
| [`SHT-010`](#sht-010) | degraded | History append failed |
| [`DRV-001`](#drv-001) | degraded | Drive API error |
| [`DRV-002`](#drv-002) | degraded | Receipt upload failed |
| [`DRV-003`](#drv-003) | degraded | Receipt file move failed |
| [`EXTR-001`](#extr-001) | fatal | Vision model API error |
| [`EXTR-002`](#extr-002) | fatal | Model returned no usable JSON |
| [`EXTR-003`](#extr-003) | fatal | Extraction produced no transactions |
| [`EXTR-004`](#extr-004) | degraded | Implausible purchase year corrected |
| [`EXTR-005`](#extr-005) | fatal | All extraction models exhausted |
| [`LLM-001`](#llm-001) | degraded | Groq API error |
| [`LLM-002`](#llm-002) | fatal | Agent API error |
| [`LLM-003`](#llm-003) | degraded | Category suggestion unusable |
| [`LLM-004`](#llm-004) | degraded | Groq model unavailable |
| [`PUSH-001`](#push-001) | degraded | Push subscription change failed |
| [`PUSH-002`](#push-002) | degraded | Push notification send failed |
| [`MCP-001`](#mcp-001) | fatal | MCP tool call failed |
| [`TG-001`](#tg-001) | degraded | Telegram sendMessage failed |
| [`TG-002`](#tg-002) | fatal | Telegram file download failed |
| [`BOT-001`](#bot-001) | fatal | Receipt could not be logged |
| [`BOT-002`](#bot-002) | fatal | Undo failed |
| [`BOT-003`](#bot-003) | fatal | Delete failed |
| [`BOT-004`](#bot-004) | fatal | Entry has no tracking id |
| [`BOT-005`](#bot-005) | fatal | Split could not be logged |
| [`BOT-006`](#bot-006) | fatal | Daily receipt limit reached |
| [`BOT-007`](#bot-007) | fatal | Parked charge could not be logged |
| [`BOT-009`](#bot-009) | fatal | Batch undo removed only some rows |
| [`BOT-010`](#bot-010) | degraded | Learned category rule could not be saved |
| [`BOT-011`](#bot-011) | degraded | Recent-expense lookup failed |
| [`BOT-008`](#bot-008) | fatal | Move or edit left a duplicate |
| [`BOT-012`](#bot-012) | fatal | Split item correction failed |
| [`WAL-001`](#wal-001) | fatal | Wallet request rejected as invalid |
| [`WAL-002`](#wal-002) | fatal | Wallet transaction write failed |
| [`WAL-003`](#wal-003) | degraded | Wallet text parse failed |
| [`WAL-004`](#wal-004) | degraded | Vendor skipped by user rule |
| [`WAL-005`](#wal-005) | degraded | Duplicate guard unavailable |
| [`WAL-006`](#wal-006) | degraded | Wallet heartbeat write failed |
| [`WAL-007`](#wal-007) | degraded | Daily digest step failed |
| [`WAL-008`](#wal-008) | degraded | Foreign-currency charge not converted |
| [`WAL-009`](#wal-009) | degraded | Wallet charge held for retry |
| [`FX-001`](#fx-001) | degraded | Currency conversion failed |
| [`FX-002`](#fx-002) | degraded | Unknown currency |
| [`WEB-001`](#web-001) | fatal | Dashboard render crashed |
| [`WEB-002`](#web-002) | degraded | Unhandled promise rejection in the dashboard |
| [`WEB-003`](#web-003) | degraded | Offline — write refused |
| [`WEB-004`](#web-004) | fatal | Receipt file rejected |
| [`CST-001`](#cst-001) | degraded | Costco price check could not read the savings page |
| [`CST-002`](#cst-002) | degraded | Costco receipt not saved for price checks |
| [`CST-003`](#cst-003) | degraded | Costco price alert not delivered |
| [`INV-001`](#inv-001) | degraded | Rate-watch scan failed |

## CFG — Configuration & secrets

### CFG-001

**VITE_TEMPLATE_SHEET_ID not configured** · `config`

**Why it happens.** The functions runtime has no template spreadsheet id, so no month sheet can ever be resolved.

**What to do.** Set VITE_TEMPLATE_SHEET_ID in the Firebase functions config and redeploy. Everything sheet-related stays broken until this exists.

### CFG-002

**Google Drive credentials missing** · `config`

**Why it happens.** One of GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_DRIVE_REFRESH_TOKEN is unset.

**What to do.** Set all three as Firebase secrets. Note the OAuth client lives in the "Budget Tracker" GCP project, not fundient-dashboard.

### CFG-003

**GEMINI_API_KEY not configured** · `config`

**Why it happens.** Receipt extraction has no primary vision model available.

**What to do.** Set GEMINI_API_KEY. Extraction falls back to Claude, so receipts may still work but slower and at cost.

### CFG-004

**ANTHROPIC_API_KEY not configured** · `config`

**Why it happens.** The Claude fallback for extraction and the conversational agent are unavailable.

**What to do.** Set ANTHROPIC_API_KEY. If GEMINI_API_KEY is also missing, receipt scanning cannot work at all.

### CFG-005

**GROQ_API_KEY not configured** · `config`

**Why it happens.** Natural-language queries and LLM category correction fall back or no-op.

**What to do.** Set GROQ_API_KEY. Not fatal: categorization degrades to the extractor and queries fall back to Claude.

### CFG-006

**Telegram bot not configured** · `config`

**Why it happens.** TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET is unset, so the bot cannot receive or reply.

**What to do.** Set both, then re-register the webhook with Telegram so the secret token matches.

### CFG-007

**No Telegram chat mapping for this user** · `degraded`

**Why it happens.** TELEGRAM_EMAIL_MAP has no entry for the email, so nothing can be sent to them.

**What to do.** Add "email:chatId" to TELEGRAM_EMAIL_MAP. Affects wallet confirmations, duplicate warnings, and all digests.

### CFG-008

**ALLOWED_EMAILS not configured** · `config`

**Why it happens.** Scheduled jobs have no user to act for and skip entirely.

**What to do.** Set ALLOWED_EMAILS. The first entry is treated as the primary household account.

### CFG-009

**WALLET_WEBHOOK_SECRET not configured** · `config`

**Why it happens.** The wallet webhook rejects every request because it has nothing to compare the key against.

**What to do.** Set WALLET_WEBHOOK_SECRET and use the same value in the phone automation.

## AUTH — Authentication & access

### AUTH-001

**Google token refresh failed — token revoked or expired** · `config`

**Why it happens.** The Drive/Sheets refresh token is no longer valid. Most often the OAuth consent screen is in Testing mode, which expires refresh tokens after 7 days.

**What to do.** Regenerate GOOGLE_DRIVE_REFRESH_TOKEN and publish the OAuth consent screen to Production so it stops expiring.

### AUTH-002

**Wallet webhook rejected an unauthorized request** · `fatal`

**Why it happens.** Missing or wrong API key on the wallet webhook.

**What to do.** Only requests carrying an account email are reported, so this is almost always your own phone: an automation (often an old duplicate Shortcut firing on every tap) holds a key that no longer matches WALLET_WEBHOOK_SECRET. Point it at the core Shortcut or turn it off. The charge it sent was not logged.

### AUTH-003

**Telegram webhook signature rejected** · `fatal`

**Why it happens.** The request did not carry the expected secret token header.

**What to do.** Expected for random internet traffic. If your own bot stopped working, re-register the webhook so its secret matches TELEGRAM_WEBHOOK_SECRET.

### AUTH-004

**Telegram user not on the allow list** · `fatal`

**Why it happens.** A Telegram account not in TELEGRAM_ALLOWED_USERS messaged the bot.

**What to do.** Expected for strangers. Add the numeric user id to TELEGRAM_ALLOWED_USERS if it should be you.

### AUTH-005

**Sheets access denied** · `fatal`

**Why it happens.** The credentials are valid but not permitted on that spreadsheet.

**What to do.** Share the sheet with the service account / OAuth user, or check ALLOWED_EMAILS.

## SHT — Google Sheets

### SHT-001

**Sheets API returned an error** · `fatal`

**Why it happens.** Generic non-2xx from the Sheets API. Status is in the message: 429 is rate limiting, 5xx is Google-side.

**What to do.** Retry. If 429 repeats, something is polling too aggressively. If 403, see AUTH-005.

### SHT-002

**No sheet found for month** · `fatal`

**Why it happens.** The Months tab has no row for the month a transaction belongs to. Common on the 1st, and for back-dated transactions.

**What to do.** Create the month in the dashboard, or via the bot. Wallet charges for it are held and saved once the month exists (a date more than a month ahead is refused instead).

### SHT-003

**Unknown category** · `fatal`

**Why it happens.** A category name was used that has no tab in the sheet map — usually a custom category that was renamed or deleted.

**What to do.** Check the category exists in Totals and in the sheet map. Re-add it, or correct the transaction.

### SHT-004

**Row with UUID not found** · `fatal`

**Why it happens.** A delete or edit targeted a transaction that is no longer where it was — already deleted, or moved between tabs.

**What to do.** Usually benign: the row is already gone. If it persists, the UUID column may be in an unexpected position for that tab.

### SHT-005

**Sheet tab not found** · `fatal`

**Why it happens.** A tab named in the sheet map does not exist in this month, typically an older sheet created before a category was added.

**What to do.** Add the missing tab to that month, or recreate the month from the current template.

### SHT-006

**Salary row not found in Totals** · `fatal`

**Why it happens.** The Totals tab does not have the expected salary row.

**What to do.** The sheet was edited by hand or created from an old template. Restore the Totals layout.

### SHT-007

**Totals sheet is full** · `fatal`

**Why it happens.** All 20 category rows (2–21) are used, so no new category can be added.

**What to do.** Delete an unused category first.

### SHT-008

**Category already exists** · `fatal`

**Why it happens.** Tried to create a category whose name is already taken.

**What to do.** Expected user error. Pick a different name.

### SHT-009

**Expense write failed** · `fatal`

**Why it happens.** appendExpense could not write the row. The transaction was NOT recorded.

**What to do.** Retry from the dashboard. Check SHT-001/SHT-002 in the same window for the underlying cause.

### SHT-010

**History append failed** · `degraded`

**Why it happens.** The expense was written but the History log entry was not. Deliberately non-fatal.

**What to do.** The money is correct; History and anything reading it (Split, Duplicates) will be missing that row.

## DRV — Google Drive

### DRV-001

**Drive API error** · `degraded`

**Why it happens.** Non-2xx from Drive while creating a folder or reading metadata.

**What to do.** The expense still logs; only the receipt image is affected. Check AUTH-001 for an expired token.

### DRV-002

**Receipt upload failed** · `degraded`

**Why it happens.** The receipt image could not be stored. The expense itself is unaffected.

**What to do.** Re-attach the receipt from the bot with ATTACH if you want the image kept.

### DRV-003

**Receipt file move failed** · `degraded`

**Why it happens.** The image uploaded but could not be filed into its category folder.

**What to do.** The file exists in Drive, just in the wrong folder. Cosmetic.

## EXTR — Receipt & text extraction

### EXTR-001

**Vision model API error** · `fatal`

**Why it happens.** Gemini or Claude returned a non-2xx while reading a receipt. 429 means rate limited.

**What to do.** Retry. The chain falls back Gemini → Groq → Claude, so seeing this repeatedly means several providers failed.

### EXTR-002

**Model returned no usable JSON** · `fatal`

**Why it happens.** The response could not be parsed into a transaction, usually a blurry or non-receipt image.

**What to do.** Retake the photo. The bot falls back to asking for the details by text.

### EXTR-003

**Extraction produced no transactions** · `fatal`

**Why it happens.** The model parsed the image but found nothing that looks like a purchase.

**What to do.** Expected for non-receipts. If it is a real receipt, retake it with the total visible.

### EXTR-004

**Implausible purchase year corrected** · `degraded`

**Why it happens.** The model returned a date far in the past or future — typically an Amex statement showing MM/DD with no year.

**What to do.** Informational. repairPurchaseYear already remapped it. Frequent hits mean the date prompt is not landing.

### EXTR-005

**All extraction models exhausted** · `fatal`

**Why it happens.** Every model in the fallback chain failed — Gemini, then Groq, then Claude. The receipt was not read at all.

**What to do.** Almost always a key or quota problem across providers at once, or a total outage. Check CFG-003 and CFG-004, then provider status.

## LLM — AI (Groq, agent, categorization)

### LLM-001

**Groq API error** · `degraded`

**Why it happens.** Non-2xx from Groq during a query or category check.

**What to do.** Queries fall back to Claude; categorization falls back to the extractor. No data is lost.

### LLM-002

**Agent API error** · `fatal`

**Why it happens.** The conversational agent or an NL query got no answer from any provider (Groq, then Claude). Usually Claude is out of credit AND Groq failed, so check for an LLM-004 alongside.

**What to do.** The bot cannot answer free-form questions until this clears. Structured commands still work.

### LLM-003

**Category suggestion unusable** · `degraded`

**Why it happens.** The model returned a category that is not one of the sheet tabs, so it was discarded.

**What to do.** Informational. Repeated hits mean the category list sent in the prompt is out of sync with the sheet.

### LLM-004

**Groq model unavailable** · `degraded`

**Why it happens.** Groq rejected the request as an unknown or inaccessible model (model_not_found, 404, or a 400), so the hardcoded model id has been retired, is not on this account, or the request uses a parameter the model rejects.

**What to do.** List models with GET https://api.groq.com/openai/v1/models, then update the model constants in functions/lib/_groq.mjs. Until then categorization silently uses the extractor (no confirm prompts), text extraction falls back to Gemini, and the bot agent and NL queries fall back to Claude.

## PUSH — Web push notifications

### PUSH-001

**Push subscription change failed** · `degraded`

**Why it happens.** A browser could not register or remove its push subscription.

**What to do.** The dashboard still works; only background alerts are affected. Re-enable notifications in Settings.

### PUSH-002

**Push notification send failed** · `degraded`

**Why it happens.** A notification could not be delivered, usually an expired browser subscription.

**What to do.** Expected after a browser clears site data. The subscription is pruned automatically; re-enable in Settings.

## MCP — MCP server

### MCP-001

**MCP tool call failed** · `fatal`

**Why it happens.** A tool invoked through the MCP server threw.

**What to do.** Affects external assistants talking to the budget, not the dashboard or bot. The tool name is in the message.

## TG — Telegram transport

### TG-001

**Telegram sendMessage failed** · `degraded`

**Why it happens.** The reply could not be delivered. The underlying action usually already happened.

**What to do.** Check the bot token and that the chat still exists. The expense is likely logged despite the silence.

### TG-002

**Telegram file download failed** · `fatal`

**Why it happens.** The receipt photo could not be fetched from Telegram.

**What to do.** Ask the user to resend the photo. Files expire on Telegram after a while.

## BOT — Bot conversation flows

### BOT-001

**Receipt could not be logged** · `fatal`

**Why it happens.** The confirm step failed to write the expense to the sheet.

**What to do.** See the SHT-* code logged alongside. The receipt stays pending, so confirming again may work.

### BOT-002

**Undo failed** · `fatal`

**Why it happens.** The entry to undo could not be found or removed — often already edited or deleted.

**What to do.** Remove it from the dashboard instead.

### BOT-003

**Delete failed** · `fatal`

**Why it happens.** The delete passed its three confirmations but the sheet write failed.

**What to do.** See SHT-004 if the row had already moved. Retry, or delete from the dashboard.

### BOT-004

**Entry has no tracking id** · `fatal`

**Why it happens.** A pre-UUID legacy row cannot be targeted safely, so the bot refuses to delete it.

**What to do.** Delete it from the dashboard, which can address rows by position.

### BOT-005

**Split could not be logged** · `fatal`

**Why it happens.** A category-split receipt failed partway through writing its parts.

**What to do.** Check the sheet — some categories may have been written already. Reconcile before retrying.

### BOT-006

**Daily receipt limit reached** · `fatal`

**Why it happens.** More than 50 receipts in one day from one user.

**What to do.** Expected guard against a runaway loop. Resets at midnight.

### BOT-007

**Parked charge could not be logged** · `fatal`

**Why it happens.** A wallet charge held for category confirmation failed to write when the user tapped.

**What to do.** The pending record is kept deliberately so tapping again retries. Do not clear it.

### BOT-009

**Batch undo removed only some rows** · `fatal`

**Why it happens.** Undo all N on a multi-expense message failed partway, so some rows are gone and others remain. The reply reports the real count, but the survivors are still counted in the budget.

**What to do.** Delete the leftovers from the dashboard. The uuids are in the log line next to this code.

### BOT-010

**Learned category rule could not be saved** · `degraded`

**Why it happens.** The user accepted "always file this vendor here" but the smart rule could not be written to UserSettings.

**What to do.** Add the rule by hand in Settings → Smart Rules. Nothing else is affected — the expense itself was already logged and corrected.

### BOT-011

**Recent-expense lookup failed** · `degraded`

**Why it happens.** The one read that backs duplicate detection, card inference and the amount-sanity check returned nothing. The expense is still written, but silently without those checks.

**What to do.** Usually a transient Sheets read failure. Repeated occurrences mean duplicates are going undetected — check SHT-001 alongside.

### BOT-008

**Move or edit left a duplicate** · `fatal`

**Why it happens.** A weekly-audit recategorization or a bot edit saved the new row but could not remove the old one. The expense is now counted twice.

**What to do.** Delete the old entry in the dashboard. The move deliberately appends before deleting, so a half-failure duplicates rather than destroys.

### BOT-012

**Split item correction failed** · `fatal`

**Why it happens.** Moving one line item between a split's category rows failed partway — the source or target aggregated row could not be adjusted on the sheet.

**What to do.** Check the sheet: the two category totals may no longer reconcile to the receipt. Fix the amounts by hand, or redo the move from the dashboard.

## WAL — Wallet webhook

### WAL-001

**Wallet request rejected as invalid** · `fatal`

**Why it happens.** Missing or unparseable merchant, amount, or email in the webhook body.

**What to do.** The phone automation is sending the wrong shape — check the field mapping after any OS or app update.

### WAL-002

**Wallet transaction write failed** · `fatal`

**Why it happens.** The charge arrived but could not be written to the sheet, and could not be held for a retry either. It is LOST unless re-entered.

**What to do.** Add it manually. This is the most important error in the system to act on.

### WAL-003

**Wallet text parse failed** · `degraded`

**Why it happens.** The raw notification text could not be parsed, so fields fall back to whatever the automation sent directly.

**What to do.** Often still logs correctly. Repeated hits mean the bank changed its notification wording.

### WAL-004

**Vendor skipped by user rule** · `degraded`

**Why it happens.** The vendor matches a disabled-wallet-vendor rule and was intentionally not logged.

**What to do.** Working as configured. Remove the rule in Settings if this vendor should be logged.

### WAL-005

**Duplicate guard unavailable** · `degraded`

**Why it happens.** The wallet duplicate guard could not read or update its claim in Firestore. The charge was logged anyway (the guard fails open), so a duplicate source for it may also have been logged.

**What to do.** Usually a transient Firestore blip. Check History → Duplicates for a doubled charge around the reported time.

### WAL-006

**Wallet heartbeat write failed** · `degraded`

**Why it happens.** The webhook could not record that a phone was active in Firestore (wallet_activity). The charge itself was handled normally.

**What to do.** Usually a transient Firestore blip. If it repeats, the "no wallet activity" alert may fire for a phone that is actually working.

### WAL-007

**Daily digest step failed** · `degraded`

**Why it happens.** One of the 08:00 job's steps (error digest, parked-charge nudge or wallet heartbeat) threw. The other steps still ran.

**What to do.** The context names the step. Check the function logs for errorDigest around 08:00 Pacific.

### WAL-008

**Foreign-currency charge not converted** · `degraded`

**Why it happens.** A wallet notification in a non-USD currency (for example €16.00) arrived, but the exchange rate could not be looked up or the currency code is unknown. The charge was NOT logged and no duplicate-guard claim was taken; the phone banner and the household primary's Telegram both say so.

**What to do.** Add the charge by hand (the card issuer's app notification, in USD, is the exact amount). If it repeats for a normal currency, check that open.er-api.com is reachable.

### WAL-009

**Wallet charge held for retry** · `degraded`

**Why it happens.** Google Sheets refused to save the charge, or its month or category tab does not exist yet, so it is held in Firestore (write_pending) and retried after the next wallet charge that saves and at 08:00 daily.

**What to do.** Nothing to re-enter. If it keeps happening, the usual cause of a 403 is full Google storage on the sheet owner's account: one.google.com/storage.

## FX — Currency conversion

### FX-001

**Currency conversion failed** · `degraded`

**Why it happens.** The exchange-rate API was unreachable or returned an unusable response.

**What to do.** The amount is logged in its original currency without conversion. Correct it by hand if it matters.

### FX-002

**Unknown currency** · `degraded`

**Why it happens.** The extracted currency code is not one the converter knows.

**What to do.** Usually a misread symbol on the receipt. Check the logged amount.

## WEB — Dashboard (frontend)

### WEB-001

**Dashboard render crashed** · `fatal`

**Why it happens.** A React render threw and the error boundary caught it. The user saw a fallback screen.

**What to do.** Reproduce in the browser console. This is the only class of error the user sees as a blank/fallback page.

### WEB-002

**Unhandled promise rejection in the dashboard** · `degraded`

**Why it happens.** An async operation failed with nobody catching it.

**What to do.** Often a failed fetch during navigation. Harmless individually; a pattern means a missing catch.

### WEB-003

**Offline — write refused** · `degraded`

**Why it happens.** A change needing the network was attempted with no connection.

**What to do.** Expected. Retry when back online; simple expense adds queue offline, category moves do not.

### WEB-004

**Receipt file rejected** · `fatal`

**Why it happens.** Unsupported file type, or a PDF over the size limit.

**What to do.** Expected user error. Send an image, or a screenshot instead of a large PDF.

## CST — Costco price checks

### CST-001

**Costco price check could not read the savings page** · `degraded`

**Why it happens.** Costco's US savings page did not load, was blocked, or changed so that sale dates or most prices could not be found. Saved receipts were still compared with each other, but advertised sales were not.

**What to do.** Send COSTCO CHECK to the bot to try again. If it keeps failing, open https://www.costco.com/warehouse-savings.html: if the page looks normal, parseSavingsPage in functions/lib/_costco.mjs needs updating.

### CST-002

**Costco receipt not saved for price checks** · `degraded`

**Why it happens.** Firestore refused a read or write to costco_receipts. The expense itself was logged normally.

**What to do.** Usually transient. To watch a receipt that was missed, send COSTCO ADD and then its photo.

### CST-003

**Costco price alert not delivered** · `degraded`

**Why it happens.** Telegram refused the alert, or it was sent but could not be recorded.

**What to do.** The next check (Monday or Thursday) tries again. If it repeats, check TELEGRAM_BOT_TOKEN and that the person has not blocked the bot.

## INV — Investments & rate-watch

### INV-001

**Rate-watch scan failed** · `degraded`

**Why it happens.** The bi-weekly HYSA rate-watch could not reach Gemini, parse its result, or write the RateWatch tab, so no rate digest went out this cycle.

**What to do.** Usually transient — the next run (1st or 15th) retries. If it persists, check GEMINI_API_KEY and that the Invest sheet is reachable by the functions service account.

---

## Adding a code

1. Add an entry to `ERROR_CODES` in `functions/lib/_error-codes.mjs`.
2. Use the next free number in that domain. **Never reuse a retired number** —
   an old log line should still resolve to what it meant when it was written.
3. Call it: `await reportError('SHT-011', err, { sheetId, category })`.
4. Run `npm run errdoc` and commit the regenerated doc.

