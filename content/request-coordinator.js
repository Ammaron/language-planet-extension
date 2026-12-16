/* global globalThis */

globalThis.LangslyRequestCoordinator = (() => {
  function createRequestCoordinator({ keyOf, send, maxConcurrent = 1, maxUnique = Infinity }) {
    const entries = new Map();
    const queue = [];
    let active = 0;
    let generation = 0;

    function pump() {
      while (active < maxConcurrent && queue.length > 0) {
        const entry = queue.shift();
        if (entry.generation !== generation) {
          entry.resolve({ success: false, error: 'cancelled' });
          continue;
        }

        active += 1;
        Promise.resolve()
          .then(() => send(entry.payload))
          .then(
            (result) => entry.resolve(entry.generation === generation ? result : { success: false, error: 'cancelled' }),
            () => entry.resolve({ success: false, error: entry.generation === generation ? 'request_failed' : 'cancelled' })
          )
          .finally(() => {
            active -= 1;
            pump();
          });
      }
    }

    function request(payload) {
      const key = String(keyOf(payload));
      const existing = entries.get(key);
      if (existing) return existing.promise;
      if (entries.size >= maxUnique) return Promise.resolve({ success: false, error: 'quota_exceeded' });

      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      const entry = { key, payload, promise, resolve, generation };
      entries.set(key, entry);
      queue.push(entry);
      pump();
      return promise;
    }

    function cancel() {
      generation += 1;
      while (queue.length > 0) queue.shift().resolve({ success: false, error: 'cancelled' });
      entries.clear();
    }

    function snapshot() {
      return { active, queued: queue.length, unique: entries.size, generation };
    }

    return { request, cancel, snapshot };
  }

  function createBatchCoordinator({ send, keyOf = null, maxBatch = 20, maxPerWindow = 60, windowMs = 60_000, minGapMs = 0 }) {
    const queue = [];
    let lastSentAt = -Infinity;
    let gapTimer = null;
    const pending = new Map();
    let inFlight = false;
    let generation = 0;
    let acceptedAt = [];

    function prune(now) {
      acceptedAt = acceptedAt.filter((timestamp) => now - timestamp < windowMs);
    }

    // minGapMs: the least time between two sends. What arrives meanwhile shares the next batch.
    function pump() {
      if (inFlight || gapTimer || queue.length === 0) return;
      const wait = lastSentAt + minGapMs - Date.now();
      if (wait > 0) {
        gapTimer = setTimeout(() => { gapTimer = null; lastSentAt = -Infinity; pump(); }, wait);
        return;
      }
      if (minGapMs > 0) lastSentAt = Date.now();
      const batch = queue.splice(0, maxBatch);
      const batchGeneration = generation;
      inFlight = true;
      Promise.resolve()
        .then(() => send(batch.map((entry) => entry.payload)))
        .then(
          (results) => {
            const values = Array.isArray(results) ? results : [];
            batch.forEach((entry, index) => {
              if (entry.key !== null && pending.get(entry.key) === entry.promise) pending.delete(entry.key);
              entry.resolve(batchGeneration === generation ? (values[index] || null) : null);
            });
          },
          () => batch.forEach((entry) => {
            if (entry.key !== null && pending.get(entry.key) === entry.promise) pending.delete(entry.key);
            entry.resolve(null);
          })
        )
        .finally(() => {
          inFlight = false;
          pump();
        });
    }

    function request(payload) {
      const key = keyOf ? String(keyOf(payload)) : null;
      if (key !== null && pending.has(key)) return pending.get(key);
      const now = Date.now();
      prune(now);
      if (acceptedAt.length >= maxPerWindow) return Promise.resolve(null);
      acceptedAt.push(now);

      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      queue.push({ payload, resolve, generation, key, promise });
      if (key !== null) pending.set(key, promise);
      queueMicrotask(pump);
      return promise;
    }

    function cancel() {
      generation += 1;
      while (queue.length > 0) queue.shift().resolve(null);
      pending.clear();
      acceptedAt = [];
    }

    function snapshot() {
      prune(Date.now());
      return { inFlight, queued: queue.length, acceptedInWindow: acceptedAt.length, generation };
    }

    // Milliseconds until request() will accept another payload (0 = now).
    function msUntilCapacity() {
      const now = Date.now();
      prune(now);
      return acceptedAt.length < maxPerWindow ? 0 : Math.max(0, acceptedAt[0] + windowMs - now);
    }

    return { request, cancel, snapshot, msUntilCapacity };
  }

  return { createRequestCoordinator, createBatchCoordinator };
})();
