import { Hono } from 'hono';
import { authHeader } from '../googleAuth.js';

const booking = new Hono();

// KV TTL: unconfirmed bookings expire after 7 days
const KV_TTL = 7 * 24 * 60 * 60;
// After confirmation the record is only needed long enough to show the success page
const KV_TTL_CONFIRMED = 60 * 60; // 1 hour

// Rate limiting: max requests per IP per minute window (keyed in BOOKINGS_KV)
const RATE_LIMIT_GET     = 30;  // token lookups
const RATE_LIMIT_CONFIRM = 5;   // confirm attempts (low — each fires a Calendar API write)
const RATE_LIMIT_TTL     = 120; // KV entry lives 2 min so it covers the full sliding window

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function randomToken() {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * IP-keyed rate limiter backed by BOOKINGS_KV with time-bucketed keys.
 * KV does not support atomic increment — for strict enforcement use Durable Objects.
 */
async function checkRateLimit(env, ip, action, maxPerMinute) {
  const bucket = Math.floor(Date.now() / 60000);
  const kvKey  = `rl:${action}:${ip}:${bucket}`;
  const count  = parseInt(await env.BOOKINGS_KV.get(kvKey) || '0', 10);
  if (count >= maxPerMinute) return false;
  await env.BOOKINGS_KV.put(kvKey, String(count + 1), { expirationTtl: RATE_LIMIT_TTL });
  return true;
}

/** POST /api/booking — create a booking record in KV */
booking.post('/', async (c) => {
  const { slots, participants, durationMins, timeZone, organizer } = await c.req.json();

  if (!slots?.length || !participants?.length) {
    return c.json({ error: 'slots and participants are required' }, 400);
  }

  const token = randomToken();
  const record = {
    slots,
    participants,
    durationMins,
    timeZone: timeZone || 'America/Los_Angeles',
    organizer: organizer || '',
    createdAt: Date.now(),
    confirmed: false,
  };

  await c.env.BOOKINGS_KV.put(token, JSON.stringify(record), { expirationTtl: KV_TTL });
  // Log only a prefix — never write the full token to logs
  console.log(`[Booking] Created token ${token.slice(0, 8)}…`);
  return c.json({ token });
});

/** GET /api/booking/:token — retrieve booking details */
booking.get('/:token', async (c) => {
  const ip = c.req.header('cf-connecting-ip') || 'unknown';
  const allowed = await checkRateLimit(c.env, ip, 'get', RATE_LIMIT_GET);
  if (!allowed) {
    return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
  }

  const record = await c.env.BOOKINGS_KV.get(c.req.param('token'), 'json');
  if (!record) return c.json({ error: 'Booking not found or expired' }, 404);

  return c.json({
    slots:         record.slots,
    durationMins:  record.durationMins,
    timeZone:      record.timeZone,
    organizer:     record.organizer,
    confirmed:     record.confirmed,
    confirmedSlot: record.confirmedSlot || null,
  });
});

/** POST /api/booking/:token/confirm �� recipient picks a slot */
booking.post('/:token/confirm', async (c) => {
  const ip = c.req.header('cf-connecting-ip') || 'unknown';
  const allowed = await checkRateLimit(c.env, ip, 'confirm', RATE_LIMIT_CONFIRM);
  if (!allowed) {
    return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
  }

  const token = c.req.param('token');
  const record = await c.env.BOOKINGS_KV.get(token, 'json');
  if (!record) return c.json({ error: 'Booking not found or expired' }, 404);
  if (record.confirmed) return c.json({ error: 'This slot has already been confirmed' }, 409);

  const { slotIndex, recipientName, recipientEmail } = await c.req.json();

  // ── Input validation ────────────────────────────────────────────────────────
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= record.slots.length) {
    return c.json({ error: 'Invalid slot index' }, 400);
  }
  if (recipientEmail && !EMAIL_RE.test(recipientEmail)) {
    return c.json({ error: 'Invalid recipient email address' }, 400);
  }
  // Sanitise name: trim to 100 chars and strip HTML-sensitive characters
  const safeName = (recipientName || '').slice(0, 100).replace(/[<>"'&]/g, '');

  const slot = record.slots[slotIndex];

  // Build attendee list — participants may be string[] or { email, optional }[]
  const attendees = record.participants.map((p) =>
    typeof p === 'string'
      ? { email: p }
      : { email: p.email, optional: p.optional || false }
  );
  const participantEmails = attendees.map((a) => a.email);
  if (recipientEmail && !participantEmails.includes(recipientEmail)) {
    attendees.push({ email: recipientEmail, displayName: safeName || recipientEmail });
  }

  const event = {
    summary: `Meeting${safeName ? ` with ${safeName}` : ''}`,
    start: { dateTime: slot.start, timeZone: record.timeZone },
    end:   { dateTime: slot.end,   timeZone: record.timeZone },
    attendees,
    conferenceData: {
      createRequest: {
        requestId: `booking-${token}`,
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    },
    reminders: {
      useDefault: false,
      overrides: [
        { method: 'email', minutes: 24 * 60 },
        { method: 'popup', minutes: 10 },
      ],
    },
  };

  try {
    const headers = await authHeader(record.organizer, c.env);
    const res = await fetch(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all',
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }
    );

    if (!res.ok) {
      // Log full details internally; return a generic message to the caller
      const errText = await res.text();
      console.error(`[Booking] Calendar API error for token ${token.slice(0, 8)}…:`, errText);
      return c.json({ error: 'Failed to create calendar event. Please contact the organizer.' }, 500);
    }

    const data = await res.json();

    // Mark confirmed in KV with short TTL — only needed to show the success page
    record.confirmed = true;
    record.confirmedSlot = slot;
    record.confirmedAt = Date.now();
    await c.env.BOOKINGS_KV.put(token, JSON.stringify(record), { expirationTtl: KV_TTL_CONFIRMED });

    return c.json({
      success:  true,
      slot,
      htmlLink: data.htmlLink,
      meetLink: data.conferenceData?.entryPoints?.[0]?.uri || null,
    });
  } catch (err) {
    console.error('[Booking] Error:', err.message);
    return c.json({ error: 'An unexpected error occurred. Please try again.' }, 500);
  }
});

export default booking;
