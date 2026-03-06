import { Hono } from 'hono';
import { authHeader } from '../googleAuth.js';

const calendar = new Hono();

// ─── Helpers (identical logic to Express version) ────────────────────────────

const WORK_START_HOUR = 9;
const WORK_END_HOUR   = 17;
const MAX_SLOTS       = 10;

function parseDuration(raw) {
  if (!raw) return 60;
  const str = String(raw).toLowerCase().trim();
  const hoursMatch = str.match(/(\d+)\s*h/);
  const minsMatch  = str.match(/(\d+)\s*m/);
  const plainMatch = str.match(/^(\d+)$/);
  let total = 0;
  if (hoursMatch) total += parseInt(hoursMatch[1]) * 60;
  if (minsMatch)  total += parseInt(minsMatch[1]);
  if (plainMatch) total  = parseInt(plainMatch[1]);
  return total || 60;
}

/**
 * Return the local date/time parts for a UTC Date in the given timezone.
 * e.g. { year, month, day, hour, minute, weekday }
 */
function getLocalParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hour12: false,
    weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map(({ type, value }) => [type, value]));
  return {
    year:    parseInt(parts.year),
    month:   parseInt(parts.month),
    day:     parseInt(parts.day),
    // hour12:false returns '24' for midnight — normalise to 0
    hour:    parseInt(parts.hour) % 24,
    minute:  parseInt(parts.minute),
    weekday: parts.weekday, // 'Sun','Mon',...
  };
}

/**
 * Build a UTC Date representing the given local date + time in the given timezone.
 * Uses a binary-search-free approach: format a candidate UTC time and adjust.
 */
function localToUtc(year, month, day, hour, minute, timeZone) {
  // Start with a naive UTC guess and iterate once to correct the offset.
  // This is accurate for all standard timezones.
  const naive = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  const local  = getLocalParts(naive, timeZone);
  const diffMs = (
    (hour   - local.hour)   * 60 * 60 * 1000 +
    (minute - local.minute) * 60 * 1000
  );
  return new Date(naive.getTime() + diffMs);
}

/**
 * Check that a slot (start/end UTC) falls within 9 AM – 5 PM Mon–Fri
 * in ALL of the given timezones. This ensures every participant's working
 * hours are respected regardless of their local timezone.
 */
function isWithinWorkingHours(slotStart, slotEnd, timeZones) {
  for (const tz of timeZones) {
    const sp = getLocalParts(slotStart, tz);
    const ep = getLocalParts(slotEnd,   tz);

    // Reject weekends in this timezone
    if (sp.weekday === 'Sun' || sp.weekday === 'Sat') return false;

    // Reject if slot starts before 9 AM or ends after 5 PM in this timezone
    const startHour = sp.hour + sp.minute / 60;
    const endHour   = ep.hour + ep.minute / 60;
    if (startHour < WORK_START_HOUR) return false;
    if (endHour   > WORK_END_HOUR)   return false;
  }
  return true;
}

/**
 * Generate 30-minute-aligned candidate slots between startDate and endDate,
 * restricted to 9 AM – 5 PM Mon–Fri in ALL participant timezones.
 * Uses the organizer's timezone as the iteration anchor.
 */
function buildCandidates(startDate, endDate, durationMins, timeZone, allTimeZones) {
  const slots = [];

  // Use organizer timezone as anchor for iteration
  const sp = getLocalParts(startDate, timeZone);

  // Round up to next 30-min boundary
  let minute = sp.minute <= 30 ? 30 : 0;
  let hour   = sp.minute <= 30 ? sp.hour : sp.hour + 1;
  if (hour >= WORK_END_HOUR || hour < WORK_START_HOUR) {
    hour   = WORK_START_HOUR;
    minute = 0;
  }

  let cur = localToUtc(sp.year, sp.month, sp.day, hour, minute, timeZone);

  const maxIterations = 60 * 16 * 2; // safety cap: 60 days
  let iterations = 0;

  while (cur < endDate && iterations++ < maxIterations) {
    const lp = getLocalParts(cur, timeZone);

    // Skip weekends in organizer timezone (advance to Mon 9 AM)
    if (lp.weekday === 'Sun' || lp.weekday === 'Sat') {
      const daysToAdd = lp.weekday === 'Sat' ? 2 : 1;
      cur = localToUtc(lp.year, lp.month, lp.day + daysToAdd, WORK_START_HOUR, 0, timeZone);
      continue;
    }

    // Skip outside organizer working hours
    const localHour = lp.hour + lp.minute / 60;
    if (localHour < WORK_START_HOUR) {
      cur = localToUtc(lp.year, lp.month, lp.day, WORK_START_HOUR, 0, timeZone);
      continue;
    }
    if (localHour >= WORK_END_HOUR) {
      cur = localToUtc(lp.year, lp.month, lp.day + 1, WORK_START_HOUR, 0, timeZone);
      continue;
    }

    const slotEnd = new Date(cur.getTime() + durationMins * 60 * 1000);

    // Only include slot if it fits within working hours for ALL participants
    if (slotEnd <= endDate && isWithinWorkingHours(cur, slotEnd, allTimeZones)) {
      slots.push({ start: new Date(cur), end: new Date(slotEnd) });
    }

    cur = new Date(cur.getTime() + 30 * 60 * 1000);
  }

  return slots;
}

function isSlotFree(slot, busyIntervals) {
  return !busyIntervals.some(({ start, end }) => {
    const busyStart = new Date(start);
    const busyEnd   = new Date(end);
    return slot.start < busyEnd && slot.end > busyStart;
  });
}

function formatSlot(slot, timeZone = 'America/Los_Angeles') {
  const opts     = { timeZone, weekday: 'short', month: 'short', day: 'numeric' };
  const timeOpts = { timeZone, hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' };
  const datePart  = slot.start.toLocaleDateString('en-US', opts);
  const startPart = slot.start.toLocaleTimeString('en-US', timeOpts);
  const endPart   = slot.end.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true });
  return `${datePart} · ${startPart} – ${endPart}`;
}

// ─── Routes ──────────────────────────────────────────────────────────────────

/** POST /api/calendar/available-slots */
calendar.post('/available-slots', async (c) => {
  const {
    participants,
    durationStr = '1h',
    searchStart,
    searchEnd,
    timeZone = 'America/Los_Angeles',
  } = await c.req.json();

  if (!participants || !Array.isArray(participants) || participants.length === 0) {
    return c.json({ error: 'participants array is required' }, 400);
  }

  const now    = new Date();
  const tMin   = searchStart ? new Date(searchStart) : now;
  const tMax   = searchEnd   ? new Date(searchEnd)   : new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  const durMin = parseDuration(durationStr);

  try {
    const headers = await authHeader(c.get('userEmail'), c.env);

    const fbRes = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timeMin:  tMin.toISOString(),
        timeMax:  tMax.toISOString(),
        timeZone,
        // calendarExpansionMax causes Google to expand group calendars and
        // include all calendars (primary + OOO + other subscribed calendars)
        // for each participant, so Out of Office blocks are included.
        calendarExpansionMax: 50,
        items: participants.map((email) => ({ id: email })),
      }),
    });

    if (!fbRes.ok) {
      const err = await fbRes.text();
      return c.json({ error: `FreeBusy API error: ${err}` }, 500);
    }

    const fbData = await fbRes.json();
    const calendarData = fbData.calendars || {};
    const groupData    = fbData.groups    || {};

    // Collect busy intervals from all calendars returned for each participant.
    // Google may return results keyed by email (primary) or by expanded calendar IDs.
    const allBusy = [];
    for (const email of participants) {
      // Primary calendar busy intervals
      allBusy.push(...(calendarData[email]?.busy || []));
    }
    // Also collect from any additional expanded calendars (OOO, etc.)
    for (const [calId, calInfo] of Object.entries(calendarData)) {
      if (!participants.includes(calId)) {
        // This is an expanded sub-calendar — include its busy intervals too
        allBusy.push(...(calInfo?.busy || []));
      }
    }
    // Include group expansions if any
    for (const groupInfo of Object.values(groupData)) {
      allBusy.push(...(groupInfo?.busy || []));
    }

    // Additionally fetch OOO events explicitly from each participant's primary
    // calendar using the Events API with eventTypes=outOfOffice.
    // This catches Google Workspace OOO blocks that freebusy may miss.
    const oooFetches = participants.map((email) =>
      fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(email)}/events?` +
        new URLSearchParams({
          timeMin:    tMin.toISOString(),
          timeMax:    tMax.toISOString(),
          eventTypes: 'outOfOffice',
          singleEvents: 'true',
          fields: 'items(start,end,eventType)',
        }),
        { headers }
      )
      .then((r) => r.ok ? r.json() : { items: [] })
      .then((data) => (data.items || []).map((e) => ({
        start: e.start?.dateTime || e.start?.date,
        end:   e.end?.dateTime   || e.end?.date,
      })))
      .catch(() => [])
    );

    const oooResults = await Promise.all(oooFetches);
    for (const oooBlocks of oooResults) {
      allBusy.push(...oooBlocks);
    }

    // Fetch each participant's calendar timezone so we can enforce 9–5 in their local time.
    // Falls back to the organizer's timezone if the calendar settings are inaccessible.
    const tzFetches = participants.map((email) =>
      fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(email)}`,
        { headers }
      )
      .then((r) => r.ok ? r.json() : {})
      .then((data) => data.timeZone || timeZone)
      .catch(() => timeZone)
    );
    const participantTimeZones = await Promise.all(tzFetches);

    // Always include the organizer's timezone; deduplicate
    const allTimeZones = [...new Set([timeZone, ...participantTimeZones])];

    const candidates = buildCandidates(tMin, tMax, durMin, timeZone, allTimeZones);
    const freeSlots = [];
    for (const slot of candidates) {
      if (isSlotFree(slot, allBusy)) {
        freeSlots.push(slot);
        if (freeSlots.length >= MAX_SLOTS) break;
      }
    }

    const slots = freeSlots.map((s, i) => ({
      index: i + 1,
      label: formatSlot(s, timeZone),
      start: s.start.toISOString(),
      end:   s.end.toISOString(),
    }));

    return c.json({ slots, durationMins: durMin, participants, timeZone });
  } catch (err) {
    console.error('[Slots] Error:', err.message);
    // SECURITY: never expose internal error details to clients
    return c.json({ error: 'Failed to fetch available slots. Please try again.' }, 500);
  }
});

/** POST /api/calendar/create-event */
calendar.post('/create-event', async (c) => {
  const {
    participants,
    start,
    end,
    title       = 'Meeting',
    description = '',
    timeZone    = 'America/Los_Angeles',
  } = await c.req.json();

  if (!participants || !start || !end) {
    return c.json({ error: 'participants, start, and end are required' }, 400);
  }

  // participants may be string[] or { email, optional }[]
  const attendees = participants.map((p) =>
    typeof p === 'string'
      ? { email: p }
      : { email: p.email, optional: p.optional || false }
  );

  const event = {
    summary: title,
    description,
    start: { dateTime: start, timeZone },
    end:   { dateTime: end,   timeZone },
    attendees,
    conferenceData: {
      createRequest: {
        requestId: `meeting-scheduler-${Date.now()}`,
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
    const headers = await authHeader(c.get('userEmail'), c.env);

    const res = await fetch(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all',
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }
    );

    if (!res.ok) {
      const err = await res.text();
      return c.json({ error: `Calendar API error: ${err}` }, 500);
    }

    const data = await res.json();
    return c.json({
      eventId:  data.id,
      htmlLink: data.htmlLink,
      meetLink: data.conferenceData?.entryPoints?.[0]?.uri || null,
      summary:  data.summary,
      start:    data.start,
      end:      data.end,
    });
  } catch (err) {
    console.error('[CreateEvent] Error:', err.message);
    // SECURITY: never expose internal error details to clients
    return c.json({ error: 'Failed to create calendar event. Please try again.' }, 500);
  }
});

export default calendar;
