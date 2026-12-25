/**
 * Costco price check (scheduled). Monday and Thursday mornings, looks for
 * lower prices on anything bought in the last 30 days. See docs/ARCHITECTURE.md.
 */
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { TELEGRAM_BOT_TOKEN, TELEGRAM_EMAIL_MAP, SHEETS_DRIVE_SECRETS } from './lib/secrets.mjs';
import { runCostcoCheck } from './lib/_costco-check.mjs';
import { reportError } from './lib/_error-log.mjs';

export const costcoPriceWatch = onSchedule(
  {
    schedule: '0 8 * * 1,4',
    timeZone: 'America/Los_Angeles',
    region: 'us-central1',
    // SHEETS_DRIVE_SECRETS already includes ALLOWED_EMAILS; binding it twice
    // fails the deploy.
    secrets: [TELEGRAM_BOT_TOKEN, TELEGRAM_EMAIL_MAP, ...SHEETS_DRIVE_SECRETS],
    maxInstances: 1,
    timeoutSeconds: 180,
    // The savings page is about 4 MB of HTML before parsing.
    memory: '512MiB',
  },
  async () => {
    try {
      const { sale, ...r } = await runCostcoCheck();
      console.log('costco-watch:', JSON.stringify({ ...r, priced: sale?.items.size ?? 0 }));
    } catch (e) {
      await reportError('CST-001', e, { step: 'run' });
    }
  }
);
