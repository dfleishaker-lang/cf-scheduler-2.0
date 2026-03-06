import { Hono } from 'hono';
import { authHeader } from '../googleAuth.js';

const users = new Hono();

// ── In-isolate cache for frequent attendees (reused within the same isolate) ──
let frequentCache = null;
let frequentCacheAt = 0;
const FREQUENT_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

/**
 * GET /api/users/search?q=alice
 * Strategy: Directory API → People API fallback (same as Express version)
 */
users.get('/search', async (c) => {
  const q = (c.req.query('q') || '').trim();
  if (!q || q.length < 2) return c.json({ users: [] });

  const headers = await authHeader(c.get('userEmail'), c.env);

  // ── Attempt 1: Admin Directory API ────────────────────────────────────────
  try {
    const url = `https://admin.googleapis.com/admin/directory/v1/users?customer=my_customer&query=email:${encodeURIComponent(q)}*+name:${encodeURIComponent(q)}*&maxResults=10&orderBy=email&projection=basic`;
    const res = await fetch(url, { headers });
    if (res.ok) {
      const data = await res.json();
      const result = (data.users || []).map((u) => ({
        email: u.primaryEmail,
        name:  u.name?.fullName || u.primaryEmail,
      }));
      if (result.length > 0) return c.json({ users: result });
    }
  } catch (_) { /* fall through */ }

  // ── Attempt 2: People API directory search ─────────────────────────────────
  try {
    const url = `https://people.googleapis.com/v1/people:searchDirectoryPeople?query=${encodeURIComponent(q)}&readMask=names,emailAddresses&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_CONTACT&pageSize=10`;
    const res = await fetch(url, { headers });
    if (res.ok) {
      const data = await res.json();
      const result = (data.people || [])
        .map((p) => ({
          email: p.emailAddresses?.[0]?.value,
          name:  p.names?.[0]?.displayName || p.emailAddresses?.[0]?.value,
        }))
        .filter((u) => u.email?.includes('@'));
      if (result.length > 0) return c.json({ users: result });
    }
  } catch (_) { /* fall through */ }

  // ── Attempt 3: Other contacts search ──────────────────────────────────────
  try {
    const url = `https://people.googleapis.com/v1/otherContacts:search?query=${encodeURIComponent(q)}&readMask=names,emailAddresses&pageSize=10`;
    const res = await fetch(url, { headers });
    if (res.ok) {
      const data = await res.json();
      const result = (data.results || [])
        .map((r) => ({
          email: r.person?.emailAddresses?.[0]?.value,
          name:  r.person?.names?.[0]?.displayName || r.person?.emailAddresses?.[0]?.value,
        }))
        .filter((u) => u.email?.includes('@'));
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
  if (frequentCache && Date.now() - frequentCacheAt < FREQUENT_CACHE_TTL) {
    return c.json({ users: frequentCache });
  }

  try {
    const headers = await authHeader(c.get('userEmail'), c.env);
    const tMin = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const tMax = new Date().toISOString();

    const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(tMin)}&timeMax=${encodeURIComponent(tMax)}&maxResults=250&singleEvents=true&orderBy=startTime&fields=items(attendees,organizer,summary)`;
    const evRes = await fetch(url, { headers });

    if (!evRes.ok) {
      return c.json({ error: 'Failed to fetch calendar events' }, 500);
    }

    const evData = await evRes.json();

    // Tally attendee frequency (skip self and room resources)
    const freq = {};
    for (const ev of evData.items || []) {
      for (const a of ev.attendees || []) {
        if (!a.self && a.email?.includes('@') && !a.resource) {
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
            const name = data.people?.[0]?.names?.[0]?.displayName || email;
            return { email, name, meetingCount: freq[email] };
          }
        } catch (_) { /* fall through */ }
        return { email, name: email, meetingCount: freq[email] };
      })
    );

    frequentCache = resolved;
    frequentCacheAt = Date.now();
    return c.json({ users: resolved });
  } catch (err) {
    console.error('[Frequent] Error:', err.message);
    return c.json({ error: err.message }, 500);
  }
});

export default users;
