// Retry bookkeeping for the slow rolodex scripts: a card that failed because the browsr bridge was
// disconnected is retried (after the wait) up to `max` times; cards still failing are listed at run end.
export const isBridgeDown = (e) => /not connected/i.test(String(e?.message ?? e));

export function makeBridgeRetry({ max = 2, log = () => {} } = {}) {
  const tries = new Map();
  const failed = [];
  return {
    /** Call after the wait. True: process the same card again. False: card is given up (listed in failed). */
    retry(key) {
      const t = tries.get(key) ?? 0;
      if (t < max) { tries.set(key, t + 1); log(`retry ${t + 1}/${max} after bridge error: ${key}`); return true; }
      if (!failed.includes(key)) failed.push(key);
      return false;
    },
    failed,
    report() { for (const k of failed) log(`bridge-failed: ${k}`); return failed; },
  };
}
