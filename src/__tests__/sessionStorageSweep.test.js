import { describe, it, expect, beforeEach, vi } from 'vitest';

// Real Storage exposes key(i)/length, which the sweep walks.
let store = {};
vi.stubGlobal('localStorage', {
  getItem: (k) => store[k] ?? null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
  key: (i) => Object.keys(store)[i] ?? null,
  get length() { return Object.keys(store).length; },
});
const deletedCaches = [];
vi.stubGlobal('caches', {
  keys: async () => ['workbox-precache-v2', 'sheets-api', 'lazy-chunks'],
  delete: async (k) => { deletedCaches.push(k); return true; },
});

const { sweepOnSignOut, sweepOnExpiry } = await import('../sessionStorageSweep.js');
const { confirmDiscardQueue } = await import('../offlineQueue.js');

const QUEUED = JSON.stringify([{ id: '1', type: 'add_expense', payload: {} }]);

beforeEach(() => {
  deletedCaches.length = 0;
  store = {
    budget_offline_queue: QUEUED,
    budget_pin_hash: 'h', budget_pin_salt: 's', budget_biometric_id: 'b',
    budget_biometric_login_id: 'l', budget_session_token: 't', budget_auth_cache: '{}',
    budget_data_cache_abc: '[]', budget_ledger_cache_abc: '[]', budget_invest_cache_abc: '[]',
    theme: 'dark', unrelated: 'x',
  };
});

describe('sweepOnExpiry', () => {
  it('keeps unsynced expenses, the PIN, biometrics and the refresh session', async () => {
    await sweepOnExpiry();
    expect(store.budget_offline_queue).toBe(QUEUED);
    for (const k of ['budget_pin_hash', 'budget_pin_salt', 'budget_biometric_id',
      'budget_biometric_login_id', 'budget_session_token', 'budget_auth_cache', 'theme']) {
      expect(store).toHaveProperty(k);
    }
  });

  it('still drops cached sheet data, but not the offline app shell', async () => {
    await sweepOnExpiry();
    expect(Object.keys(store).filter(k => k.includes('_cache_'))).toEqual([]);
    expect(deletedCaches).toEqual(['sheets-api']);
  });
});

describe('sweepOnSignOut', () => {
  it('wipes everything the app stored, including the queue', async () => {
    await sweepOnSignOut();
    expect(Object.keys(store)).toEqual(['unrelated']);
    expect(deletedCaches).toHaveLength(3);
  });
});

describe('confirmDiscardQueue', () => {
  it('asks before a sign-out that would discard unsynced expenses', () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm });
    expect(confirmDiscardQueue()).toBe(false);
    expect(confirm.mock.calls[0][0]).toMatch(/1 expense /);
  });

  it('does not ask when there is nothing to lose', () => {
    const confirm = vi.fn();
    vi.stubGlobal('window', { confirm });
    delete store.budget_offline_queue;
    expect(confirmDiscardQueue()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
