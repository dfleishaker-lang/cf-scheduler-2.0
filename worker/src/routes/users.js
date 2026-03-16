import { Hono } from 'hono';
import { authHeader } from '../googleAuth.js';

const users = new Hono();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── In-isolate cache for frequent attendees, keyed by user email ─────────────
// Using a Map ensures each user's results are cached independently and never
// leaked to another user sharing the same isolate.
// (M6): bound the cache to prevent unbounded memory growth in
// long-lived isolates (mirrors TOKEN_CACHE_MAX pattern in googleAuth.js).
const frequentCacheMap = new Map(); // email → { users, cachedAt }
const FREQUENT_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
const FREQUENT_CACHE_MAX = 200;

/**
 * GET /api/users/search?q=alice
 * Strategy: Directory API → People API fallback (same as Express version)
 */
users.get('/search', async (c) => {
  // (Q5): rate limit per IP — /search triggers up to 3 outbound Google
  // API calls per request; a tight loop exhausts Google quota for all users.
  // Note: fall back to x-cf-connecting-ip injected by the trusted Pages proxy.
  const ip = c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip');
  if (!ip) return c.json({ error: 'Service unavailable' }, 503);
  const { success: rlOk } = await c.env.RL_USERS_SEARCH.limit({ key: ip });
  if (!rlOk) return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);

  const q = (c.req.query('q') || '').trim();
  if (!q || q.length < 2) return c.json({ users: [] });
  // (M5): cap query length — an unbounded string would be forwarded
  // directly into Google API URLs and could cause memory pressure or unexpected
  // API behaviour. 100 chars is well above any realistic name/email prefix.
  if (q.length > 100) return c.json({ error: 'Search query too long' }, 400);

  // (Q9): strip Directory API query-language metacharacters from the
  // search query before embedding it in the `query=` parameter. encodeURIComponent
  // handles URL encoding but not the Google Directory API's own query syntax where
  // characters like `*`, `(`, `)`, `:`, `=`, `\` have special meaning. A bare `*`
  // query becomes `query=email:**` — a wildcard dump of all users.
  const safeQ = q.replace(/[():=*\\]/g, '').trim();
  if (!safeQ) return c.json({ users: [] });
  // (R1-C12): a 1-char safeQ after metachar stripping produces a very broad
  // wildcard query (e.g. "a*") that dumps a large slice of the directory. Require
  // at least 2 meaningful characters, mirroring the pre-strip length check above.
  if (safeQ.length < 2) return c.json({ users: [] });

  const headers = await authHeader(c.get('userEmail'), c.env);

  // ── Attempt 1: Admin Directory API ────────────────────────────────────────
  // L5: run two separate queries (email prefix OR name prefix) and deduplicate —
  // using AND silently returned 0 results for most queries.
  try {
    const urlEmail = `https://admin.googleapis.com/admin/directory/v1/users?customer=my_customer&query=email:${encodeURIComponent(safeQ)}*&maxResults=10&orderBy=email&projection=basic`;
    const urlName  = `https://admin.googleapis.com/admin/directory/v1/users?customer=my_customer&query=name:${encodeURIComponent(safeQ)}*&maxResults=10&orderBy=email&projection=basic`;
    const [resEmail, resName] = await Promise.all([
      fetch(urlEmail, { headers }),
      fetch(urlName,  { headers }),
    ]);
    const dataEmail = resEmail.ok ? await resEmail.json() : {};
    const dataName  = resName.ok  ? await resName.json()  : {};
    const seen = new Set();
    // (Q4): apply the same EMAIL_RE validation and name sanitization to
    // Directory API results (Attempt 1) that Attempts 2 and 3 already apply. Without
    // this, unvalidated primaryEmail and fullName values flow directly to the client.
    const result = [...(dataEmail.users || []), ...(dataName.users || [])]
      .filter((u) => {
        if (!u.primaryEmail || typeof u.primaryEmail !== 'string') return false;
        if (u.primaryEmail.length > 254 || !EMAIL_RE.test(u.primaryEmail)) return false;
        if (seen.has(u.primaryEmail)) return false;
        seen.add(u.primaryEmail);
        return true;
      })
      .slice(0, 10)
      .map((u) => ({
        email: u.primaryEmail,
        name: typeof u.name?.fullName === 'string'
          ? u.name.fullName.slice(0, 200).replace(/[\r\n\0<>"'&]/g, '')
          : u.primaryEmail,
      }));
    if (result.length > 0) return c.json({ users: result });
  } catch (_) { /* fall through */ }

  // ── Attempt 2: People API directory search ─────────────────────────────────
  try {
    // (Q2): use safeQ (metacharacters stripped) instead of the raw q —
    // the People API's query= parameter also processes *, (, ), :, =, \ as
    // special characters. Attempt 1 already uses safeQ; Attempts 2 and 3 must too.
    const url = `https://people.googleapis.com/v1/people:searchDirectoryPeople?query=${encodeURIComponent(safeQ)}&readMask=names,emailAddresses&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_CONTACT&pageSize=10`;
    const res = await fetch(url, { headers });
    if (res.ok) {
      const data = await res.json();
      // (N11): validate email with EMAIL_RE (not just '@' inclusion) and
      // sanitize name — control chars, HTML-sensitive chars, and over-length values
      // from the Google API response must be stripped before forwarding to the client.
      const result = (data.people || [])
        .map((p) => ({
          email: p.emailAddresses?.[0]?.value,
          name:  p.names?.[0]?.displayName || p.emailAddresses?.[0]?.value,
        }))
        .filter((u) => typeof u.email === 'string' && u.email.length <= 254 && EMAIL_RE.test(u.email))
        .map((u) => ({
          email: u.email,
          name:  typeof u.name === 'string'
            ? u.name.slice(0, 200).replace(/[\r\n\0<>"'&]/g, '')
            : u.email,
        }));
      if (result.length > 0) return c.json({ users: result });
    }
  } catch (_) { /* fall through */ }

  // ── Attempt 3: Other contacts search ──────────────────────────────────────
  try {
    // (Q2): use safeQ (metacharacters stripped) — same fix as Attempt 2.
    const url = `https://people.googleapis.com/v1/otherContacts:search?query=${encodeURIComponent(safeQ)}&readMask=names,emailAddresses&pageSize=10`;
    const res = await fetch(url, { headers });
    if (res.ok) {
      const data = await res.json();
      // (N11): same EMAIL_RE + name sanitization as Attempt 2.
      const result = (data.results || [])
        .map((r) => ({
          email: r.person?.emailAddresses?.[0]?.value,
          name:  r.person?.names?.[0]?.displayName || r.person?.emailAddresses?.[0]?.value,
        }))
        .filter((u) => typeof u.email === 'string' && u.email.length <= 254 && EMAIL_RE.test(u.email))
        .map((u) => ({
          email: u.email,
          name:  typeof u.name === 'string'
            ? u.name.slice(0, 200).replace(/[\r\n\0<>"'&]/g, '')
            : u.email,
        }));
      return c.json({ users: result });
    }
  } catch (_) { /* fall through */ }

  return c.json({ users: [] });
});

/**
 * GET /api/users/frequent
 * Derives top 8 frequent meeting attendees from the past 90 days of calendar events.
 */
users.get('/frequent', async (c) => {
  // (Q5): rate limit per IP — /frequent triggers up to 9 outbound Google
  // API calls; the in-isolate cache limits real cost but a cache miss is expensive.
  // Note: fall back to x-cf-connecting-ip injected by the trusted Pages proxy.
  const ip = c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip');
  if (!ip) return c.json({ error: 'Service unavailable' }, 503);
  const { success: rlOk } = await c.env.RL_USERS_FREQUENT.limit({ key: ip });
  if (!rlOk) return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);

  const userEmail = c.get('userEmail');
  const cached = frequentCacheMap.get(userEmail);
  if (cached && Date.now() - cached.cachedAt < FREQUENT_CACHE_TTL) {
    return c.json({ users: cached.users });
  }

  try {
    const headers = await authHeader(userEmail, c.env);
    const tMin = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const tMax = new Date().toISOString();

    // (Q11): fetch only `attendees` — `summary` and `organizer` were
    // previously included but are never used in the response. Fetching unnecessary
    // fields from the Calendar API violates least-privilege and increases the blast
    // radius if the response is ever accidentally logged or returned to the client.
    const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(tMin)}&timeMax=${encodeURIComponent(tMax)}&maxResults=250&singleEvents=true&orderBy=startTime&fields=items(attendees)`;
    const evRes = await fetch(url, { headers });

    if (!evRes.ok) {
      return c.json({ error: 'Failed to fetch calendar events' }, 500);
    }

    const evData = await evRes.json();

    // Tally attendee frequency (skip self and room resources)
    // Note: validate each attendee email against EMAIL_RE before using it
    // as a map key or as a query parameter in subsequent API calls. Malformed
    // values from the Google Calendar API response could otherwise inject
    // unexpected characters into cache keys or search queries.
    // (R1-C9): wrap evData.items and ev.attendees with Array.isArray guards —
    // the Google API is documented to return arrays but a malformed or unexpected
    // response (e.g. items: null) causes a TypeError at the for-of without the guard.
    const freq = {};
    for (const ev of (Array.isArray(evData.items) ? evData.items : [])) {
      for (const a of (Array.isArray(ev.attendees) ? ev.attendees : [])) {
        if (!a.self && !a.resource && typeof a.email === 'string' && a.email.length <= 254 && EMAIL_RE.test(a.email)) {
          freq[a.email] = (freq[a.email] || 0) + 1;
        }
      }
    }

    const topEmails = Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([email]) => email);

    if (topEmails.length === 0) return c.json({ users: [] });

    // Resolve display names via People API directory search
    const resolved = await Promise.all(
      topEmails.map(async (email) => {
        try {
          const url = `https://people.googleapis.com/v1/people:searchDirectoryPeople?query=${encodeURIComponent(email)}&readMask=names,emailAddresses&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE&pageSize=1`;
          const r = await fetch(url, { headers });
          if (r.ok) {
            const data = await r.json();
            const rawName = data.people?.[0]?.names?.[0]?.displayName || email;
            // (P5): sanitize the display name from the People API —
            // strip control chars, HTML-sensitive chars, and cap length. Mirrors
            // the identical sanitization applied in the /search endpoint (N11).
            const name = typeof rawName === 'string'
              ? rawName.slice(0, 200).replace(/[\r\n\0<>"'&]/g, '')
              : email;
            // (M6): omit meetingCount — it leaks the organizer's internal
            // calendar frequency data (how often they meet each person) to the client.
            return { email, name };
          }
        } catch (_) { /* fall through */ }
        return { email, name: email };
      })
    );

    // Evict oldest entry if at capacity (FIFO — Map preserves insertion order)
    if (frequentCacheMap.size >= FREQUENT_CACHE_MAX) {
      frequentCacheMap.delete(frequentCacheMap.keys().next().value);
    }
    frequentCacheMap.set(userEmail, { users: resolved, cachedAt: Date.now() });
    return c.json({ users: resolved });
  } catch (err) {
    console.error('[Frequent] Error:', err.message);
    // (H6): never expose internal error details to clients
    return c.json({ error: 'Failed to fetch frequent attendees. Please try again.' }, 500);
  }
});

export default users;
