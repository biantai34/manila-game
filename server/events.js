import { validateWebhookUrl } from './crypto.js';

const waiters = new Map(); // roomId -> Set<{ sinceVersion, resolve, timer }>

export function notifyRoomUpdate(roomId, stateVersion) {
  const set = waiters.get(roomId);
  if (!set || set.size === 0) return;
  for (const w of Array.from(set)) {
    if (stateVersion > w.sinceVersion) {
      clearTimeout(w.timer);
      set.delete(w);
      w.resolve(true);
    }
  }
  if (set.size === 0) waiters.delete(roomId);
}

export function waitForRoomUpdate(roomId, sinceVersion, waitSeconds = 20) {
  const clampedMs = Math.max(0, Math.min(25, Number(waitSeconds) || 0)) * 1000;
  if (clampedMs === 0) return Promise.resolve(false);

  return new Promise((resolve) => {
    let set = waiters.get(roomId);
    if (!set) {
      set = new Set();
      waiters.set(roomId, set);
    }
    const waiter = { sinceVersion, resolve, timer: null };
    waiter.timer = setTimeout(() => {
      set.delete(waiter);
      if (set.size === 0) waiters.delete(roomId);
      resolve(false);
    }, clampedMs);
    set.add(waiter);
  });
}

export function dispatchWebhooks(seats, payload) {
  for (const seat of seats) {
    if (!seat.webhook_url) continue;
    const url = seat.webhook_url;
    // Re-validate before firing (SSRF defense in depth) and fire asynchronously without blocking game loop
    validateWebhookUrl(url)
      .then((safeUrl) => {
        if (!safeUrl) return;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3500);
        return fetch(safeUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...payload,
            targetPlayerId: seat.id,
          }),
          signal: controller.signal,
          redirect: 'manual',
        }).finally(() => clearTimeout(timeout));
      })
      .catch(() => {
        // Silently ignore failed external webhooks so gameplay is never disrupted
      });
  }
}
