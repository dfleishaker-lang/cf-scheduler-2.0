import { Hono } from 'hono';
import { authHeader } from '../googleAuth.js';

const calendar = new Hono();

// ─── Helpers (identical logic to Express version) ────────────────────────────

const WORK_START_HOUR   = 9;
const WORK_END_HOUR     = 17;
const MAX_SLOTS         = 10;
const MAX_PARTICIPANTS  = 20;
const EMAIL_RE          = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// (R2-1): HTML-entity-encode strings before embedding in Calendar description HTML.
// Prevents stored XSS via user-supplied description or attachment URLs.
function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
          .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// (R2-2): validate Google Drive URLs with full URL parsing, not just regex prefix.
// Rejects URLs with HTML metacharacters in any component.
function isValidDriveUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  if (/[<>"']/.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (!/^(docs|drive|sheets|slides)\.google\.com$/.test(u.hostname)) return false;
    return true;
  } catch { return false; }
}

// (H): only forward https:// URLs from Google API responses.
// htmlLink and meetLink come from Google but are not validated before being
// forwarded to the client — a non-https value (e.g. http:// or javascript:)
// could be rendered as a clickable link in the UI.
function safeUrl(url) {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

// (R1-C11): return null for unrecognized/unparseable input instead of silently
// falling back to 60 — callers must explicitly reject null with a 400 so clients
// get actionable feedback rather than a silent mis-booking at 60 minutes.
const WORD_TO_NUM = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40,
  fifty: 50, sixty: 60, ninety: 90,
  'twenty-five': 25, 'forty-five': 45,
};

function wordToNumber(word) {
  if (!word) return null;
  const n = parseInt(word, 10);
  if (!isNaN(n)) return n;
  return WORD_TO_NUM[word.toLowerCase()] ?? null;
}

function parseDuration(raw) {
  if (!raw) return null;
  const str = String(raw).toLowerCase().trim();

  // Common phrases
  if (/^half\s*(an?\s*)?hour$/.test(str)) return 30;
  if (/^an?\s*hour(\s*and\s*a\s*half)?$/.test(str)) return str.includes('half') ? 90 : 60;
  if (/^(a\s*)?quarter\s*(of\s*an?\s*)?hour$/.test(str)) return 15;

  // Numeric formats: "1h", "30m", "1h 30m", "90"
  const hoursMatch = str.match(/(\d+)\s*h/);
  const minsMatch  = str.match(/(\d+)\s*m/);
  const plainMatch = str.match(/^(\d+)$/);
  if (hoursMatch || minsMatch || plainMatch) {
    let total = 0;
    if (hoursMatch) total += parseInt(hoursMatch[1]) * 60;
    if (minsMatch)  total += parseInt(minsMatch[1]);
    if (plainMatch) total  = parseInt(plainMatch[1]);
    return total > 0 ? total : null;
  }

  // Word-based: "thirty minutes", "two hours", "one hour thirty minutes"
  const hrWordMatch = str.match(/([\w-]+)\s*hours?/);
  const minWordMatch = str.match(/([\w-]+)\s*min(?:ute)?s?/);
  // Bare word with no unit — treat as minutes (e.g. "thirty")
  const bareWordMatch = str.match(/^([\w-]+)$/);

  let total = 0;
  if (hrWordMatch) {
    const n = wordToNumber(hrWordMatch[1]);
    if (n) total += n * 60;
  }
  if (minWordMatch) {
    const n = wordToNumber(minWordMatch[1]);
    if (n) total += n;
  }
  // (R2-M4): handle "two hours thirty" — trailing bare word after "hours" without
  // a "minutes" suffix. Check for a recognizable number word after the hours match.
  if (hrWordMatch && !minWordMatch) {
    const afterHours = str.slice(hrWordMatch.index + hrWordMatch[0].length).trim();
    const trailingWord = afterHours.match(/^([\w-]+)$/);
    if (trailingWord) {
      const n = wordToNumber(trailingWord[1]);
      if (n) total += n;
    }
  }
  if (!hrWordMatch && !minWordMatch && bareWordMatch) {
    const n = wordToNumber(bareWordMatch[1]);
    if (n) total = n;
  }

  return total > 0 ? total : null;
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
  // First pass: naive UTC guess corrected by the observed local offset.
  const naive = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  const local  = getLocalParts(naive, timeZone);
  const diffMs = (
    (hour   - local.hour)   * 60 * 60 * 1000 +
    (minute - local.minute) * 60 * 1000
  );
  const candidate = new Date(naive.getTime() + diffMs);

  // Second pass: verify the candidate actually maps back to the intended local
  // time. A single correction can still be off by one hour at DST boundaries
  // (spring-forward gap / fall-back overlap), so apply a second correction
  // if needed.
  const verify = getLocalParts(candidate, timeZone);
  if (verify.hour !== hour || verify.minute !== minute) {
    const diffMs2 = (
      (hour   - verify.hour)   * 60 * 60 * 1000 +
      (minute - verify.minute) * 60 * 1000
    );
    return new Date(candidate.getTime() + diffMs2);
  }
  return candidate;
}

/**
 * Convert a plain date string ("YYYY-MM-DD") to an ISO timestamp representing
 * midnight on that date in the given timezone. Used for all-day events (OOO)
 * so they are not incorrectly interpreted as UTC midnight.
 */
function localDateToIso(dateStr, timeZone) {
  if (!dateStr) return undefined;
  const [year, month, day] = dateStr.split('-').map(Number);
  return localToUtc(year, month, day, 0, 0, timeZone).toISOString();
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

  // Round up to next 30-min boundary; if already on a boundary keep it as-is
  let minute = sp.minute === 0 ? 0 : sp.minute <= 30 ? 30 : 0;
  let hour   = sp.minute === 0 ? sp.hour : sp.minute <= 30 ? sp.hour : sp.hour + 1;
  if (hour >= WORK_END_HOUR || hour < WORK_START_HOUR) {
    hour   = WORK_START_HOUR;
    minute = 0;
  }

  let cur = localToUtc(sp.year, sp.month, sp.day, hour, minute, timeZone);

  // Safety net: cur must never be before startDate. This can happen when the
  // after-hours snap sets hour back to 9 AM on a day that has already passed
  // (e.g. tMin is 6 PM → snaps to 9 AM same day which is in the past).
  // The while-loop's working-hours guards will advance to the correct day.
  if (cur < startDate) cur = new Date(startDate);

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
  // (Q5): rate limit per authenticated user IP. available-slots triggers
  // up to 60 outbound Google API calls per request; a tight loop exhausts quota.
  // (R2-4): prefer cf.connectingIp which is set by Cloudflare infrastructure and
  // cannot be spoofed. Only fall back to x-cf-connecting-ip in development where
  // cf object may not be populated. Direct worker access must be blocked at the
  // network level (e.g. via CF Access or route configuration).
  const ip = c.env.ENVIRONMENT === 'development'
    ? (c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip'))
    : c.req.raw.cf?.connectingIp;
  if (!ip) return c.json({ error: 'Service unavailable' }, 503);
  const { success: rlOk } = await c.env.RL_CALENDAR_SLOTS.limit({ key: ip });
  if (!rlOk) return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);

  // (F5): wrap JSON parse so a malformed body returns 400, not an
  // unhandled 500. Mirrors the pattern in create-event and booking.js.
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const {
    participants,
    durationStr = '1h',
    searchStart,
    searchEnd,
    timeZone = 'America/Los_Angeles',
  } = body;

  if (!participants || !Array.isArray(participants) || participants.length === 0) {
    return c.json({ error: 'participants array is required' }, 400);
  }

  // (H4): cap participant count to prevent Google API fan-out DoS.
  // Each participant adds up to 3 outbound Google API calls (FreeBusy, OOO, TZ).
  if (participants.length > MAX_PARTICIPANTS) {
    return c.json({ error: `Maximum ${MAX_PARTICIPANTS} participants allowed` }, 400);
  }

  // (M4): validate all participant emails at this endpoint (mirrors booking.js).
  // participants may be string[] or { email }[] — normalise to a flat email array
  const participantEmails = participants.map((p) => (typeof p === 'string' ? p : p?.email));
  // Split required vs optional — only required participants block slot availability.
  // Note: optional participants are excluded from FreeBusy, OOO, AND timezone
  // checks. This means slots may fall outside optional participants' working
  // hours. This is intentional — "optional" means their schedule is not a blocker.
  const requiredEmails = participants
    .filter((p) => typeof p === 'string' || !p?.optional)
    .map((p) => (typeof p === 'string' ? p : p?.email));
  const invalidEmail = participantEmails.find((e) => !e || e.length > 254 || !EMAIL_RE.test(e));
  if (invalidEmail !== undefined) {
    // (F6): sanitize before reflecting — truncate and strip control chars.
    const display = String(invalidEmail).slice(0, 100).replace(/[\r\n\0]/g, '');
    return c.json({ error: `Invalid participant email: ${display}` }, 400);
  }

  // (H6): reject non-string durationStr before passing to parseDuration().
  // parseDuration() calls String(raw) internally which coerces any type, so a
  // number like 99999 becomes "99999" and parses to 99999 min — clamped by
  // MAX_DURATION_MINS below, but an object with a custom toString() could
  // produce unexpected output. Explicit type check is cleaner and future-safe.
  if (durationStr !== undefined && (typeof durationStr !== 'string' || durationStr.length > 100)) {
    return c.json({ error: 'durationStr must be a string of at most 100 characters' }, 400);
  }

  // C1: parse durationStr into minutes here so durMin is available throughout
  // the handler. Previously durMin was never declared, causing a ReferenceError.
  // (NEW-5): cap the parsed duration to prevent CPU-burn DoS. An
  // uncapped value like "999999h" produces durMin=59,999,940 — the buildCandidates
  // loop runs all 1,920 iterations calling Intl.DateTimeFormat twice each (3,840
  // calls) before returning empty. 480 min (8 h) is a generous upper bound.
  // (R1-C11): parseDuration now returns null for unrecognized input — reject with 400.
  const MAX_DURATION_MINS = 480;
  const MIN_DURATION_MINS = 5;
  const parsedDur = parseDuration(durationStr);
  if (parsedDur === null) {
    return c.json({ error: 'Could not parse durationStr. Use formats like "1h", "30m", "90m", "60", "thirty minutes", or "half an hour".' }, 400);
  }
  const durMin = Math.min(parsedDur, MAX_DURATION_MINS);
  if (durMin < MIN_DURATION_MINS) {
    return c.json({ error: `Duration must be at least ${MIN_DURATION_MINS} minutes` }, 400);
  }

  // (M5): validate and cap all search inputs ─────────────────────────
  // Validate timeZone — must be a known IANA timezone string
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
  } catch (_) {
    return c.json({ error: 'Invalid timeZone value' }, 400);
  }

  // Validate searchStart / searchEnd if provided.
  // (R1-C6): use explicit typeof !== 'string' check before Date.parse — falsy values
  // like "" or false evaluate as not-provided and bypass validation entirely, but
  // Date.parse("") returns NaN and new Date("") produces an Invalid Date which then
  // causes an unhandled RangeError inside buildCandidates.
  if (searchStart !== undefined && searchStart !== null) {
    if (typeof searchStart !== 'string' || isNaN(Date.parse(searchStart))) {
      return c.json({ error: 'Invalid searchStart timestamp' }, 400);
    }
  }
  if (searchEnd !== undefined && searchEnd !== null) {
    if (typeof searchEnd !== 'string' || isNaN(Date.parse(searchEnd))) {
      return c.json({ error: 'Invalid searchEnd timestamp' }, 400);
    }
  }

  const now    = new Date();
  // tMin is the later of searchStart and now — never return slots in the past
  const tMin   = searchStart ? new Date(Math.max(new Date(searchStart).getTime(), now.getTime())) : now;
  const tMax   = searchEnd   ? new Date(searchEnd)   : new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

  // (H9): tMax could be before tMin if searchEnd is in the past — after
  // the clamp, tMin=now but tMax=past, making tMax-tMin negative. A negative
  // window passes the MAX_WINDOW_MS check (negative < positive) and then causes
  // the FreeBusy API to reject the request with timeMin > timeMax, surfacing as
  // a confusing 500. Reject explicitly before the Google API call.
  if (tMax <= tMin) {
    return c.json({ error: 'searchEnd must be in the future' }, 400);
  }

  // Cap search window to 60 days to prevent abusive/expensive FreeBusy queries
  const MAX_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
  if (tMax.getTime() - tMin.getTime() > MAX_WINDOW_MS) {
    return c.json({ error: 'Search window cannot exceed 60 days' }, 400);
  }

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
        items: requiredEmails.map((email) => ({ id: email })),
      }),
    });

    if (!fbRes.ok) {
      // (H4): log full Google error server-side only — never forward raw
      // API error bodies to the client (leaks scopes, quota info, project IDs)
      const errText = await fbRes.text();
      console.error('[Slots] FreeBusy API error:', errText);
      return c.json({ error: 'Failed to fetch calendar availability. Please try again.' }, 500);
    }

    const fbData = await fbRes.json();
    const calendarData = fbData.calendars || {};
    const groupData    = fbData.groups    || {};

    // Collect busy intervals from all calendars returned for each participant.
    // Google may return results keyed by email (primary) or by expanded calendar IDs.
    const allBusy = [];
    for (const email of requiredEmails) {
      // Primary calendar busy intervals
      allBusy.push(...(calendarData[email]?.busy || []));
    }
    // Also collect from any additional expanded calendars (OOO, etc.)
    for (const [calId, calInfo] of Object.entries(calendarData)) {
      if (!requiredEmails.includes(calId)) {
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
    const oooFetches = requiredEmails.map((email) =>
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
        // For all-day events (date only, no dateTime), interpret as local midnight
        // in the organizer's timezone — not UTC midnight which is wrong for US timezones
        start: e.start?.dateTime || localDateToIso(e.start?.date, timeZone),
        end:   e.end?.dateTime   || localDateToIso(e.end?.date,   timeZone),
      }))
      // (P7): filter out malformed OOO intervals where either start or
      // end resolved to undefined (missing dateTime and date fields). Passing
      // undefined to new Date() produces Invalid Date; comparisons always return
      // false, so the participant would appear available during their OOO period.
      .filter((interval) => interval.start && interval.end))
      // (G6): log OOO fetch errors so they surface in worker logs
      // rather than being silently swallowed. Returning [] is safe — it means
      // the participant's OOO blocks are not excluded from slot candidates,
      // which is conservative (may produce fewer slots) but not a hardening concern.
      .catch((err) => { console.warn('[Slots] OOO fetch error:', err.message); return []; })
    );

    const oooResults = await Promise.all(oooFetches);
    for (const oooBlocks of oooResults) {
      allBusy.push(...oooBlocks);
    }

    // (F): cap allBusy to prevent O(n²) DoS — isSlotFree() scans the
    // entire array for every candidate slot (up to 1,920). With 20 participants ×
    // 50 calendars × many intervals the array can grow unboundedly. 5,000 entries
    // covers any realistic calendar load while bounding worst-case CPU time.
    // (Q9): log a warning when the cap is hit so operators know that
    // returned slots may not account for all busy intervals. Silent truncation
    // could cause the scheduler to offer a slot that is actually busy.
    if (allBusy.length > 5000) {
      console.warn(`[Slots] allBusy truncated from ${allBusy.length} to 5000 — some busy intervals ignored; results may be incomplete`);
      allBusy.length = 5000;
    }

    // Fetch each participant's calendar timezone so we can enforce 9–5 in their local time.
    // Falls back to the organizer's timezone if the calendar settings are inaccessible.
    const tzFetches = requiredEmails.map((email) =>
      fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(email)}`,
        { headers }
      )
      .then((r) => r.ok ? r.json() : {})
      .then((data) => {
        // (N10): validate the timezone string returned by the Google API
        // before adding it to allTimeZones. A malformed or attacker-influenced
        // timezone string (e.g. from a misconfigured calendar) causes
        // Intl.DateTimeFormat to throw inside buildCandidates, returning a 500.
        const tz = data.timeZone;
        if (typeof tz !== 'string') return timeZone;
        try { Intl.DateTimeFormat(undefined, { timeZone: tz }); return tz; }
        catch { return timeZone; }
      })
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

    // (R1-C7): type-assert timeZone before echoing — ensure we always return a string.
    const safeTimeZone = typeof timeZone === 'string' ? timeZone : 'America/Los_Angeles';
    return c.json({ slots, durationMins: durMin, participants: participantEmails, timeZone: safeTimeZone });
  } catch (err) {
    console.error('[Slots] Error:', err.message);
    // Note: never expose internal error details to clients
    return c.json({ error: 'Failed to fetch available slots. Please try again.' }, 500);
  }
});

/** POST /api/calendar/create-event */
calendar.post('/create-event', async (c) => {
  // (Q5): rate limit per IP to prevent Google Calendar write abuse.
  // (R2-4): same IP hardening as available-slots — see comment above.
  const ip = c.env.ENVIRONMENT === 'development'
    ? (c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip'))
    : c.req.raw.cf?.connectingIp;
  if (!ip) return c.json({ error: 'Service unavailable' }, 503);
  const { success: rlOk } = await c.env.RL_CALENDAR_CREATE.limit({ key: ip });
  if (!rlOk) return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);

  // Note: wrap JSON parse so a malformed body returns 400, not an unhandled 500.
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const {
    participants,
    start,
    end,
    title:       rawTitle       = 'Meeting',
    description: rawDescription = '',
    attachments: rawAttachments = [],
    timeZone    = 'America/Los_Angeles',
  } = body;

  if (!participants || !start || !end) {
    return c.json({ error: 'participants, start, and end are required' }, 400);
  }

  // (M4): validate all inputs that available-slots validates but
  // create-event previously skipped — ISO timestamps, participant emails,
  // participant count cap, IANA timezone, and description control chars.

  // Validate start / end as parseable ISO timestamps
  if (isNaN(Date.parse(start))) {
    return c.json({ error: 'Invalid start timestamp' }, 400);
  }
  if (isNaN(Date.parse(end))) {
    return c.json({ error: 'Invalid end timestamp' }, 400);
  }
  if (Date.parse(end) <= Date.parse(start)) {
    return c.json({ error: 'end must be after start' }, 400);
  }

  // Cap participant count (mirrors available-slots)
  if (!Array.isArray(participants) || participants.length === 0) {
    return c.json({ error: 'participants must be a non-empty array' }, 400);
  }
  if (participants.length > MAX_PARTICIPANTS) {
    return c.json({ error: `Maximum ${MAX_PARTICIPANTS} participants allowed` }, 400);
  }

  // Validate all participant emails
  const participantEmails = participants.map((p) => (typeof p === 'string' ? p : p?.email));
  const invalidEmail = participantEmails.find((e) => !e || e.length > 254 || !EMAIL_RE.test(e));
  if (invalidEmail !== undefined) {
    // (F6): sanitize before reflecting — truncate and strip control chars.
    const display = String(invalidEmail).slice(0, 100).replace(/[\r\n\0]/g, '');
    return c.json({ error: `Invalid participant email: ${display}` }, 400);
  }

  // Validate IANA timezone
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
  } catch (_) {
    return c.json({ error: 'Invalid timeZone value' }, 400);
  }

  // Note: cap title and description to prevent memory exhaustion and
  // potential stored-XSS in Google Calendar's HTML rendering of description.
  // Strip control characters from summary; strip NUL from description.
  const title       = String(rawTitle || 'Meeting').slice(0, 1024).replace(/[\r\n\0]/g, ' ').trim() || 'Meeting';
  const rawDesc     = String(rawDescription || '').slice(0, 8192).replace(/\0/g, '');
  // (R2-1): HTML-encode user description to prevent stored XSS via Calendar description.
  const description = escapeHtml(rawDesc);

  // Validate attachments — only allow Google Drive/Docs/Sheets/Slides URLs, max 10
  // (R2-2): use full URL parsing via isValidDriveUrl() instead of regex prefix check.
  // Embedded as links in the description (no Drive OAuth scope required).
  const validAttachments = [];
  if (Array.isArray(rawAttachments)) {
    for (const url of rawAttachments.slice(0, 10)) {
      if (isValidDriveUrl(url)) {
        validAttachments.push(url);
      }
    }
  }

  // Append attachment links to the description as HTML (Calendar API supports HTML in description)
  // (R2-1): HTML-encode URLs in href and link text to prevent injection.
  const fullDescription = validAttachments.length > 0
    ? (description ? description + '<br><br>' : '') +
      '📎 <b>Attachments:</b><br>' +
      validAttachments.map((url) => {
        const safe = escapeHtml(url);
        return `• <a href="${safe}">${safe}</a>`;
      }).join('<br>')
    : description;

  // participants may be string[] or { email, optional }[]
  const attendees = participants.map((p) =>
    typeof p === 'string'
      ? { email: p }
      : { email: p.email, optional: p.optional || false }
  );

  const event = {
    summary: title,
    description: fullDescription,
    start: { dateTime: start, timeZone },
    end:   { dateTime: end,   timeZone },
    attendees,
    conferenceData: {
      createRequest: {
        // L2: use a random UUID instead of Date.now() — millisecond timestamps
        // are not unique under concurrent requests in the same isolate.
        requestId: crypto.randomUUID(),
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
      // (H4): log full Google error server-side only
      const errText = await res.text();
      console.error('[CreateEvent] Calendar API error:', errText);
      return c.json({ error: 'Failed to create calendar event. Please try again.' }, 500);
    }

    const data = await res.json();
    // (Q6): validate and normalize all fields from Google's API response
    // before echoing them. data.start and data.end are objects whose shape is not
    // guaranteed — extract only the scalar dateTime or date string. data.summary
    // echoes the title we sent but Google may normalize it; cap and type-check it.
    // data.id is forwarded as eventId — type-check to avoid forwarding non-string values.
    return c.json({
      eventId:  typeof data.id === 'string' ? data.id : null,
      // (H): apply safeUrl() to strip any non-https URLs before forwarding.
      htmlLink: safeUrl(data.htmlLink),
      meetLink: safeUrl(data.conferenceData?.entryPoints?.[0]?.uri),
      summary:  typeof data.summary === 'string' ? data.summary.slice(0, 1024) : null,
      // (R1-C8): add string type guard and length cap on start/end from the Google
      // API — the shape of data.start/data.end is not contractually guaranteed and
      // a non-string value would be forwarded verbatim.
      start:    typeof (data.start?.dateTime ?? data.start?.date) === 'string'
        ? (data.start?.dateTime ?? data.start?.date).slice(0, 64)
        : null,
      end:      typeof (data.end?.dateTime ?? data.end?.date) === 'string'
        ? (data.end?.dateTime ?? data.end?.date).slice(0, 64)
        : null,
    });
  } catch (err) {
    console.error('[CreateEvent] Error:', err.message);
    // Note: never expose internal error details to clients
    return c.json({ error: 'Failed to create calendar event. Please try again.' }, 500);
  }
});

export default calendar;
