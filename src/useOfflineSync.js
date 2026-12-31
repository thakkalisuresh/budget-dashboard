import { useState, useEffect, useCallback } from 'react';
import { getQueue } from './offlineQueue.js';
import { replayQueue } from './offlineReplay.js';
import { addOrUpdateExpense } from './useExpense.js';

export function useOfflineSync({ user, months, refresh, setSessionExpired }) {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [syncedCount, setSyncedCount] = useState(0);

  useEffect(() => {
    const up = () => {
      setIsOnline(true);
      // Offline sessions upgrade via useAuth's online listener — don't expire them here
      if (!user.isOfflineSession && user.expiresAt && Date.now() > user.expiresAt - 60_000) {
        setSessionExpired(true);
      }
    };
    const down = () => setIsOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, [user]);

  const processQueue = useCallback(async () => {
    if (!user.accessToken) return;
    if (getQueue().length === 0) return;

    const drain = async () => {
      const successCount = await replayQueue({
        accessToken: user.accessToken, months, addExpense: addOrUpdateExpense,
      });
      if (successCount > 0) {
        setSyncedCount(successCount);
        refresh();
      }
    };

    if (navigator.locks) {
      navigator.locks.request('budget_offline_queue', { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        await drain();
      });
    } else {
      await drain();
    }
  }, [user, months, refresh]);

  // Run the queue whenever we are online with a real token. An offline session
  // gets its token some time AFTER the connection returns, and older queued items
  // need the month list, so all three can be the last to arrive.
  useEffect(() => {
    if (!isOnline || !user.accessToken) return;
    const queue = getQueue();
    if (queue.length === 0) return;
    processQueue();
  }, [isOnline, user.accessToken, months]);

  // Background sync message from service worker (fires even when app is in background)
  useEffect(() => {
    const handler = (event) => {
      if (event.data?.type === 'DRAIN_OFFLINE_QUEUE') processQueue();
    };
    navigator.serviceWorker?.addEventListener('message', handler);
    return () => navigator.serviceWorker?.removeEventListener('message', handler);
  }, [processQueue]);

  return { isOnline, syncedCount, clearSyncedCount: () => setSyncedCount(0) };
}
