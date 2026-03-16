/**
 * BookingLock — Durable Object for atomic booking confirmation locks.
 *
 * Problem: Cloudflare KV has no compare-and-swap primitive. The previous
 * read-modify-write pattern (read lock key → check → write lock key) had a
 * race window where two concurrent confirm requests could both read "no lock"
 * and both proceed, potentially creating duplicate calendar events.
 *
 * Solution: A Durable Object instance is created per booking token. Because
 * the DO's JavaScript event loop is single-threaded and all fetch() calls to
 * the same DO instance are serialized by the Cloudflare runtime, the lock
 * check-and-set is truly atomic — no two requests can be inside the critical
 * section simultaneously.
 *
 * Usage:
 *   const id  = env.BOOKING_LOCK.idFromName(token);
 *   const stub = env.BOOKING_LOCK.get(id);
 *   const res  = await stub.fetch('https://lock/acquire');
 *   const { acquired } = await res.json();
 *   if (!acquired) return c.json({ error: 'Already confirmed' }, 409);
 *   // ... do calendar work ...
 *   await stub.fetch('https://lock/release');   // explicit release on failure
 *
 * The DO is named by the booking token (64-char hex), so one DO instance
 * exists per booking. DOs are automatically garbage-collected after their
 * alarm fires or after a period of inactivity.
 *
 * Lock auto-expires: a Durable Object alarm is set for 60 seconds after
 * acquisition. If the worker crashes or times out before calling /release,
 * the alarm fires and resets the lock so the booking is not permanently stuck.
 */
export class BookingLock {
  constructor(state) {
    this.state = state;
    // (N2): do NOT store lock state in this.locked (in-memory only).
    // Durable Objects can be evicted and cold-started by the Cloudflare runtime
    // at any time (deployment, inactivity, crash).  On a cold start the
    // constructor runs again and this.locked would reset to false, silently
    // dropping a live lock and allowing two concurrent confirm requests that
    // straddle an eviction to both acquire the lock.
    //
    // Fix: all lock state is persisted to DO storage, which survives eviction.
    // DO storage operations within a single fetch() handler are transactional
    // (the runtime serialises concurrent fetch() calls to the same instance),
    // so the check-and-set remains atomic.
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/acquire') {
      // Single-threaded: no two requests can reach here concurrently for the
      // same DO instance. The check-and-set is therefore atomic.
      const locked = await this.state.storage.get('locked');
      if (locked) {
        return Response.json({ acquired: false });
      }
      // Persist lock state so it survives a cold start / eviction.
      await this.state.storage.put('locked', true);
      // Set an alarm to auto-release after 60 s in case the worker crashes.
      await this.state.storage.setAlarm(Date.now() + 60_000);
      return Response.json({ acquired: true });
    }

    if (url.pathname === '/release') {
      await this.state.storage.delete('locked');
      // Cancel the auto-release alarm — we're done cleanly.
      await this.state.storage.deleteAlarm();
      return Response.json({ released: true });
    }

    return new Response('Not found', { status: 404 });
  }

  // Alarm fires if the worker holding the lock crashed without releasing it.
  async alarm() {
    // (Q14): wrap the storage delete in try/catch so that a transient
    // storage failure is logged for observability rather than silently swallowed.
    // Re-throwing causes the Cloudflare runtime to retry the alarm — which is the
    // correct behavior for a transient error (idempotent delete). Without this
    // handler, a persistent storage failure would cause the alarm to retry
    // indefinitely with no log evidence; with it, operators can see the failures.
    try {
      await this.state.storage.delete('locked');
    } catch (err) {
      console.error('[BookingLock] alarm: failed to release lock:', err.message);
      throw err; // allow runtime retry on transient failures
    }
  }
}
