import { Hono } from 'hono';
import { authHeader } from '../googleAuth.js';

const booking = new Hono();

// KV TTL: unconfirmed bookings expire after 7 days
const KV_TTL = 7 * 24 * 60 * 60;
// After confirmation the record is only needed long enough to show the success page
const KV_TTL_CONFIRMED = 60 * 60; // 1 hour

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// (N1): only forward https:// URLs from Google API responses to clients.
// Mirrors the identical helper in calendar.js — defined locally to avoid a
// cross-route import and keep the two route files independently deployable.
function safeUrl(url) {
  if (typeof url !== 'string') return null;
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}

function randomToken() {
  // 256-bit token — booking links are shared externally so extra entropy matters (H10)
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** POST /api/booking — create a booking record in KV */
booking.post('/', async (c) => {
  // (R1-C10): rate limit booking creation per IP — prevents an authenticated
  // user from flooding KV with booking records or triggering excessive calendar lookups.
  // Note: cf.connectingIp is absent on service-binding requests; fall back to the
  // x-cf-connecting-ip header injected by the Pages proxy (_worker.js) after
  // stripping all client-supplied forwarding headers — so this value is trusted.
  const ip = c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip');
  if (!ip) {
    return c.json({ error: 'Service unavailable' }, 503);
  }
  const { success: rlCreate } = await c.env.RL_BOOKING_CREATE.limit({ key: ip });
  if (!rlCreate) {
    return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
  }

  // (M3): wrap JSON parse in try/catch — malformed body would otherwise
  // throw an unhandled exception that Hono surfaces as a 500 with a stack trace.
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const { slots, participants, durationMins, timeZone, recipientEmail: rawRecipientEmail } = body;

  // (H1): organizer is always derived from the authenticated session —
  // never accepted from the request body, which an attacker could forge to
  // create calendar events on an arbitrary victim's behalf.
  const organizer = c.get('userEmail');
  if (!organizer || organizer.length > 254 || !EMAIL_RE.test(organizer)) {
    return c.json({ error: 'Could not determine organizer from session' }, 401);
  }

  if (!Array.isArray(slots) || !slots.length || !Array.isArray(participants) || !participants.length) {
    return c.json({ error: 'slots and participants are required' }, 400);
  }

  // (NEW-4): cap array sizes to prevent KV payload bloat and Google
  // Calendar API fan-out. Mirrors the caps in calendar.js and create-event.
  const MAX_SLOTS        = 20;
  const MAX_PARTICIPANTS = 20;
  if (slots.length > MAX_SLOTS) {
    return c.json({ error: `Maximum ${MAX_SLOTS} slots allowed` }, 400);
  }
  if (participants.length > MAX_PARTICIPANTS) {
    return c.json({ error: `Maximum ${MAX_PARTICIPANTS} participants allowed` }, 400);
  }

  // (NEW-4): validate durationMins type and range.
  if (durationMins !== undefined) {
    if (typeof durationMins !== 'number' || !Number.isInteger(durationMins) ||
        durationMins < 5 || durationMins > 480) {
      return c.json({ error: 'durationMins must be an integer between 5 and 480' }, 400);
    }
  }

  // (M4): validate all participant email addresses at creation time
  const participantEmails = participants.map((p) => (typeof p === 'string' ? p : p?.email));
  const invalidParticipant = participantEmails.find((e) => !e || e.length > 254 || !EMAIL_RE.test(e));
  if (invalidParticipant !== undefined) {
    // (F6): sanitize before reflecting — the value is attacker-controlled
    // and may contain newlines (log injection) or very long strings.
    const display = String(invalidParticipant).slice(0, 100).replace(/[\r\n\0]/g, '');
    return c.json({ error: `Invalid participant email: ${display}` }, 400);
  }

  // (GAP-4): validate and store the intended recipient email if provided.
  // This is set by the organizer at booking creation time and checked at
  // confirm time — ensures only the intended recipient can confirm the slot.
  let intendedRecipientEmail = null;
  if (rawRecipientEmail !== undefined) {
    if (typeof rawRecipientEmail !== 'string' || rawRecipientEmail.length > 254 || !EMAIL_RE.test(rawRecipientEmail)) {
      return c.json({ error: 'Invalid recipient email address' }, 400);
    }
    intendedRecipientEmail = rawRecipientEmail.toLowerCase().trim();
  }

  // (NEW-4): validate IANA timezone.
  const resolvedTimeZone = timeZone || 'America/Los_Angeles';
  try {
    Intl.DateTimeFormat(undefined, { timeZone: resolvedTimeZone });
  } catch (_) {
    return c.json({ error: 'Invalid timeZone value' }, 400);
  }

  // (M6): validate slot shape — start/end must be parseable ISO strings
  // (P6): also reject slots where end <= start at creation time. Without
  // this check, a malformed slot would pass creation and fail only at confirm time,
  // enabling a partial DoS (every confirm attempt returns 400 while the lock is
  // never released). Mirrors the identical guard in calendar.js:475-477.
  for (const slot of slots) {
    if (!slot?.start || !slot?.end || isNaN(Date.parse(slot.start)) || isNaN(Date.parse(slot.end))) {
      return c.json({ error: 'Each slot must have valid ISO start and end timestamps' }, 400);
    }
    if (Date.parse(slot.end) <= Date.parse(slot.start)) {
      return c.json({ error: 'Each slot end must be after its start' }, 400);
    }
  }

  // (G2): whitelist slot fields and cap label length to prevent KV
  // payload bloat. Only store the fields the confirm endpoint actually uses:
  // start, end (validated above), label (display string, ≤200 chars), index.
  // Arbitrary extra fields supplied by the client are silently dropped.
  // (H7): normalize timestamps to ISO 8601 at storage time so the
  // stored value is always RFC 3339 — the format Google Calendar requires for
  // dateTime fields. Date.parse() accepts many non-ISO formats; storing the
  // raw client string would cause a Google Calendar 400 at confirm time for
  // any non-standard format that V8 happens to accept.
  const sanitizedSlots = slots.map((slot, i) => ({
    start: new Date(slot.start).toISOString(),
    end:   new Date(slot.end).toISOString(),
    // (H10): strip control chars from label — mirrors title sanitization
    // in calendar.js. React escapes strings so no XSS today, but defense-in-depth.
    label: typeof slot.label === 'string'
      ? slot.label.slice(0, 200).replace(/[\r\n\0]/g, '')
      : '',
    // (R1-C5): require a non-negative integer in range — slot.index is stored
    // in KV and later used to look up slots[index]; a NaN, Infinity, or
    // negative value would silently produce undefined at confirm time.
    index: (Number.isInteger(slot.index) && slot.index >= 0 && slot.index < 10000)
      ? slot.index
      : i,
  }));

  // (H5): whitelist participant fields before KV storage to prevent
  // prototype pollution vectors and extra-field bloat. The raw participants
  // array may contain arbitrary extra fields (e.g. __proto__, displayName,
  // injected markup) that would be stored verbatim and later spread into the
  // Google Calendar attendee object. Only email and optional are used downstream.
  const sanitizedParticipants = participants.map((p) => {
    const email    = typeof p === 'string' ? p : p?.email;
    const optional = (typeof p === 'object' && p !== null) ? !!p.optional : false;
    return { email, optional };
  });

  const token = randomToken();
  const record = {
    slots: sanitizedSlots,
    participants: sanitizedParticipants,
    durationMins,
    timeZone: resolvedTimeZone,
    organizer,
    // (GAP-4): store the intended recipient email so confirm can validate it.
    // Null means the organizer did not restrict who can confirm.
    intendedRecipientEmail,
    createdAt: Date.now(),
    confirmed: false,
  };

  await c.env.BOOKINGS_KV.put(token, JSON.stringify(record), { expirationTtl: KV_TTL });
  // Log only a prefix — never write the full token to logs
  console.log(`[Booking] Created token ${token.slice(0, 8)}…`);
  return c.json({ token });
});

// Note: token must be exactly 64 lowercase hex chars (256-bit, from randomToken()).
// Reject anything else before touching KV — prevents log injection and path traversal.
const TOKEN_RE = /^[a-f0-9]{64}$/;

/** GET /api/booking/:token — retrieve booking details */
booking.get('/:token', async (c) => {
  // M1 fix: native Workers Rate Limiting binding — sliding window, no KV, not spoofable
  // Note: cf.connectingIp is absent on service-binding requests; fall back to the
  // x-cf-connecting-ip header injected by the trusted Pages proxy after stripping
  // all client-supplied forwarding headers. Reject if neither is available.
  const ip = c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip');
  if (!ip) {
    return c.json({ error: 'Service unavailable' }, 503);
  }
  const { success } = await c.env.RL_BOOKING_GET.limit({ key: ip });
  if (!success) {
    return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
  }

  // (L4): validate token format before touching KV — reject garbage early.
  const token = c.req.param('token');
  if (!TOKEN_RE.test(token)) {
    return c.json({ error: 'Booking not found or expired' }, 404);
  }

  const record = await c.env.BOOKINGS_KV.get(token, 'json');
  if (!record) return c.json({ error: 'Booking not found or expired' }, 404);

  // (H4): organizer email is PII — omit from the public response.
  // (R1-C1): whitelist-project all returned fields with typeof guards so unexpected
  // types stored in KV (e.g. by an external writer) are coerced to safe defaults
  // rather than forwarded verbatim to external recipients.
  return c.json({
    slots:         Array.isArray(record.slots) ? record.slots : [],
    durationMins:  typeof record.durationMins === 'number' ? record.durationMins : null,
    timeZone:      typeof record.timeZone === 'string' ? record.timeZone : 'America/Los_Angeles',
    confirmed:     typeof record.confirmed === 'boolean' ? record.confirmed : false,
    confirmedSlot: (record.confirmedSlot && typeof record.confirmedSlot === 'object')
      ? record.confirmedSlot
      : null,
    // (GAP-2/GAP-4): tell the client whether this booking requires the recipient
    // to provide a specific email before slots are revealed. We expose only a
    // boolean — not the actual expected email — so the client can gate the UI
    // without leaking the organizer's intended recipient to anyone who loads the link.
    requiresRecipientEmail: typeof record.intendedRecipientEmail === 'string',
  });
});

/** POST /api/booking/:token/confirm — recipient picks a slot */
booking.post('/:token/confirm', async (c) => {
  // M1 fix: native Workers Rate Limiting binding — sliding window, no KV
  // Note: cf.connectingIp is absent on service-binding requests; fall back to the
  // x-cf-connecting-ip header injected by the trusted Pages proxy.
  const ip = c.req.raw.cf?.connectingIp || c.req.header('x-cf-connecting-ip');
  if (!ip) {
    return c.json({ error: 'Service unavailable' }, 503);
  }
  const { success: rlSuccess } = await c.env.RL_BOOKING_CONFIRM.limit({ key: ip });
  if (!rlSuccess) {
    return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
  }

  // (L4): validate token format before any KV access.
  const token = c.req.param('token');
  if (!TOKEN_RE.test(token)) {
    return c.json({ error: 'Booking not found or expired' }, 404);
  }

  // (M1): parse and validate the request body BEFORE writing the TOCTOU
  // lock. A malformed body written after the lock would leave the lock hot for
  // 30 s with no way to release it, allowing an attacker to DoS a booking by
  // sending a single request with a bad body.
  let slotIndex, recipientName, recipientEmail;
  try {
    ({ slotIndex, recipientName, recipientEmail } = await c.req.json());
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  // (H3): explicit type guards before any use of these fields.
  // Without them, non-string values (arrays, objects, numbers) pass through
  // coercion in EMAIL_RE.test() and .slice()/.replace() in unexpected ways —
  // e.g. recipientEmail=["a@b.com"] has .length===1 (array length), passes the
  // 254-char check, and EMAIL_RE coerces it to "a@b.com" which passes the regex.
  if (recipientName !== undefined && typeof recipientName !== 'string') {
    return c.json({ error: 'recipientName must be a string' }, 400);
  }
  if (recipientEmail !== undefined && typeof recipientEmail !== 'string') {
    return c.json({ error: 'recipientEmail must be a string' }, 400);
  }

  // Reuse preAuthRecord (fetched above for GAP-4 check) for pre-lock validation.
  const preLockRecord = preAuthRecord;
  if (preLockRecord.confirmed) return c.json({ error: 'This slot has already been confirmed' }, 409);

  // (P11): validate that the stored record has the expected array fields
  // before accessing them. A malformed KV record (e.g. written externally or
  // corrupted) would cause an unhandled TypeError at record.slots.length otherwise.
  if (!Array.isArray(preLockRecord.slots) || !Array.isArray(preLockRecord.participants)) {
    return c.json({ error: 'Booking record is malformed' }, 500);
  }

  // ── Input validation (before lock) ──────────────────────────────────────────
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= preLockRecord.slots.length) {
    return c.json({ error: 'Invalid slot index' }, 400);
  }
  if (recipientEmail && (recipientEmail.length > 254 || !EMAIL_RE.test(recipientEmail))) {
    return c.json({ error: 'Invalid recipient email address' }, 400);
  }

  // (GAP-4): if the organizer pre-specified a recipient email at creation time,
  // the submitted recipientEmail must match it (case-insensitive) before we
  // touch KV or acquire the lock. This check is intentionally done pre-lock
  // to avoid wasting a lock acquisition on an unauthorized caller.
  // We read the record here only for this pre-lock check; the authoritative
  // read happens post-lock via freshRecord.
  const preAuthRecord = await c.env.BOOKINGS_KV.get(token, 'json');
  if (!preAuthRecord) return c.json({ error: 'Booking not found or expired' }, 404);
  if (typeof preAuthRecord.intendedRecipientEmail === 'string') {
    if (!recipientEmail || recipientEmail.toLowerCase() !== preAuthRecord.intendedRecipientEmail) {
      // Return the same 404 used for missing tokens — don't leak that the token
      // exists but the email didn't match, which would allow enumeration.
      return c.json({ error: 'Booking not found or expired' }, 404);
    }
  }
  // Sanitise name: trim to 100 chars, strip HTML-sensitive characters,
  // (Q8): strip Unicode bidi override / direction control chars,
  // (R1-C13): and strip lone Unicode surrogates (U+D800–U+DFFF) which are
  // not valid in well-formed UTF-8 strings and cause JSON serialization
  // issues in some environments.
  const safeName = (recipientName || '')
    .slice(0, 100)
    .replace(/[<>"'&\r\n\0\u200B-\u200F\u202A-\u202E\uFEFF\uD800-\uDFFF]/g, '')
    .trim();

  // ── Atomic lock via Durable Object (F3 fix) ─────────────────────────────────
  // The previous KV read-modify-write (get lockKey → check → put lockKey) was
  // non-atomic: two concurrent requests could both read "no lock" and both
  // proceed, creating duplicate calendar events. A Durable Object serialises
  // all requests for the same token through a single JS event loop — the
  // /acquire handler is truly atomic with respect to concurrent callers.
  const doId   = c.env.BOOKING_LOCK.idFromName(token);
  const doStub = c.env.BOOKING_LOCK.get(doId);
  let lockAcquired = false;
  try {
    const lockRes = await doStub.fetch('https://lock/acquire');
    const lockData = await lockRes.json();
    if (!lockData.acquired) {
      return c.json({ error: 'This slot has already been confirmed' }, 409);
    }
    lockAcquired = true;
  } catch (err) {
    console.error('[Booking] Failed to acquire lock:', err.message);
    return c.json({ error: 'An unexpected error occurred. Please try again.' }, 500);
  }

  // (G5): re-read KV after acquiring the lock to eliminate the TOCTOU
  // window between the pre-lock read and lock acquisition. A concurrent confirm
  // that completed between those two points would have set confirmed=true in KV
  // but the original `record` variable would still show confirmed=false.
  // Using the fresh record ensures we never create a duplicate calendar event.
  const freshRecord = await c.env.BOOKINGS_KV.get(token, 'json');
  if (!freshRecord) {
    await doStub.fetch('https://lock/release').catch(() => {});
    return c.json({ error: 'Booking not found or expired' }, 404);
  }
  if (freshRecord.confirmed) {
    await doStub.fetch('https://lock/release').catch(() => {});
    return c.json({ error: 'This slot has already been confirmed' }, 409);
  }
  // (Q1): use the fresh record directly — do NOT merge freshRecord into
  // preLockRecord with Object.assign. A shallow merge preserves stale top-level
  // keys that freshRecord might not include (e.g. organizer, participants), which
  // could cause calendar events to be created with the wrong attendee list or
  // authenticated as the wrong user if KV was externally modified between reads.
  const record = freshRecord;

  // (F5): re-validate slotIndex against the fresh record's slot array.
  // The pre-lock validation used the old record.slots.length; freshRecord may
  // theoretically have a different slot count (e.g. if a future admin tool
  // modifies the booking between the two reads). Without this check, a stale
  // index could silently access undefined and reach the isNaN guard below
  // rather than returning a clean 400.
  if (slotIndex >= record.slots.length) {
    await doStub.fetch('https://lock/release').catch(() => {});
    return c.json({ error: 'Invalid slot index' }, 400);
  }

  const slot = record.slots[slotIndex];

  // Note: re-validate the slot timestamps at confirm time — the stored
  // record was written at booking creation and could theoretically be stale or
  // contain malformed data if KV was written externally. Also ensures the slot
  // is still in the future (a booking link used after the slot time is invalid).
  const slotStart = Date.parse(slot?.start);
  const slotEnd   = Date.parse(slot?.end);
  if (isNaN(slotStart) || isNaN(slotEnd) || slotEnd <= slotStart) {
    // (A): release DO lock — every post-lock early-return must release
    // or the lock leaks and prevents future confirms for this booking token.
    await doStub.fetch('https://lock/release').catch(() => {});
    return c.json({ error: 'Slot has invalid timestamps' }, 400);
  }
  // (Q10): allow a 5-minute grace period so a recipient who clicks
  // "confirm" right as the slot start time arrives is not incorrectly rejected
  // due to clock skew between their browser, the network, and the worker.
  // Without a grace period an attacker who knows the exact slot start time can
  // also time a request to arrive just after it, permanently blocking confirmation
  // (the lock is released, but the slot is now in the past).
  const SLOT_GRACE_MS = 5 * 60 * 1000; // 5 minutes
  if (slotStart <= Date.now() - SLOT_GRACE_MS) {
    await doStub.fetch('https://lock/release').catch(() => {});
    return c.json({ error: 'This time slot has already passed' }, 400);
  }

  // Build attendee list — participants may be string[] or { email, optional }[]
  // (R1-C2): re-validate each participant email from the fresh KV record before
  // building the attendee list. The record was written at creation time but could
  // have been modified externally or contain a malformed entry; forwarding an
  // invalid email to the Google Calendar API surfaces as a confusing 500.
  const attendees = [];
  for (const p of record.participants) {
    const email = typeof p === 'string' ? p : p?.email;
    if (!email || typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email)) {
      await doStub.fetch('https://lock/release').catch(() => {});
      return c.json({ error: 'Booking record contains invalid participant email' }, 500);
    }
    attendees.push({ email, optional: (typeof p === 'object' && p !== null) ? !!p.optional : false });
  }
  const participantEmails = attendees.map((a) => a.email);
  // (P12): normalize both sides to lowercase before dedup — a recipient
  // email of "Alice@example.com" vs "alice@example.com" would bypass the
  // case-sensitive includes() check and add a duplicate attendee.
  if (recipientEmail && !participantEmails.some((e) => e.toLowerCase() === recipientEmail.toLowerCase())) {
    // (G8): sanitize recipientEmail before using as displayName fallback.
    // recipientEmail is attacker-supplied and could contain HTML-sensitive chars
    // (<, >, ", ', &) that, if passed to Google Calendar as displayName, could
    // surface in email notifications or calendar UI as injected markup.
    const safeEmailDisplay = recipientEmail.replace(/[<>"'&]/g, '');
    attendees.push({ email: recipientEmail, displayName: safeName || safeEmailDisplay });
  }

  const event = {
    summary: `Meeting${safeName ? ` with ${safeName}` : ''}`,
    start: { dateTime: slot.start, timeZone: record.timeZone },
    end:   { dateTime: slot.end,   timeZone: record.timeZone },
    attendees,
    conferenceData: {
      createRequest: {
        // Note: include a random suffix so retries after a transient failure
        // generate a fresh requestId rather than reusing the previous one.
        // Reusing the same requestId would cause Google to return the cached
        // (potentially stale) conference data from the failed prior attempt.
        // (Q3): embed only the first 16 hex chars of the token (64 bits
        // of entropy) instead of the full 64-char secret. The requestId is stored
        // by Google's Calendar API and may appear in API audit logs or Workspace
        // admin reports — exposing the full token there would unnecessarily reduce
        // the brute-force space for anyone who can read those logs. A 16-char prefix
        // plus a random suffix is still globally unique for idempotency purposes.
        requestId: `booking-${token.slice(0, 16)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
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
    // (R1-C3): re-validate record.organizer before using it for authHeader().
    // The organizer field was written at creation time but we must confirm its
    // type and format after the lock to guard against externally modified KV records.
    if (typeof record.organizer !== 'string' || !EMAIL_RE.test(record.organizer) || record.organizer.length > 254) {
      await doStub.fetch('https://lock/release').catch(() => {});
      return c.json({ error: 'Booking record organizer is invalid' }, 500);
    }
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
      // Log full details internally; return a generic message to the caller.
      // Release the lock so the organizer can retry.
      const errText = await res.text();
      console.error(`[Booking] Calendar API error for token ${token.slice(0, 8)}…:`, errText);
      await doStub.fetch('https://lock/release').catch(() => {});
      return c.json({ error: 'Failed to create calendar event. Please contact the organizer.' }, 500);
    }

    const data = await res.json();

    // Mark confirmed in KV with short TTL — only needed to show the success page.
    // (P13): strip participants and organizer from the confirmed record —
    // they are no longer needed (event already created) and the confirmed record is
    // accessible to anyone with the token for KV_TTL_CONFIRMED (1 hour), which
    // includes external recipients. Removing PII limits exposure.
    // (Q12): omit the full slots array from the confirmed record.
    // The confirmed record is accessible to anyone with the booking token for
    // KV_TTL_CONFIRMED (1 hour), including external recipients. The unconfirmed
    // slots reveal the organizer's availability windows — data the external
    // recipient has no need to see post-confirmation. The GET endpoint returns
    // confirmedSlot which is sufficient to render the success page.
    const confirmedRecord = {
      confirmed: true,
      confirmedSlot: slot,
      confirmedAt: Date.now(),
      durationMins: record.durationMins,
      timeZone: record.timeZone,
      // slots, participants, and organizer intentionally omitted post-confirmation
    };
    await c.env.BOOKINGS_KV.put(token, JSON.stringify(confirmedRecord), { expirationTtl: KV_TTL_CONFIRMED });

    // (GAP-6): write an audit record server-side so there is a persistent log
    // of who confirmed the booking and when. Stored in BOOKINGS_KV with a 90-day
    // TTL — enough for incident investigation without accumulating indefinitely.
    // Only the first 8 chars of the token are stored in the key (same truncation
    // used in console.log throughout this file) to avoid logging the full secret.
    // The full token is not needed to look up the audit record by approximate date.
    const auditRecord = {
      tokenPrefix:    token.slice(0, 8),
      confirmedAt:    Date.now(),
      recipientEmail: recipientEmail || null,
      slotLabel:      typeof slot.label === 'string' ? slot.label : null,
      organizer:      record.organizer,
    };
    // Audit key: audit:<tokenPrefix>:<confirmedAt> — unique per confirmation
    await c.env.BOOKINGS_KV.put(
      `audit:${token.slice(0, 8)}:${auditRecord.confirmedAt}`,
      JSON.stringify(auditRecord),
      { expirationTtl: 90 * 24 * 60 * 60 }
    ).catch((err) => {
      // Non-fatal — log but do not fail the confirm response over an audit write error.
      console.error('[Booking] Failed to write audit record:', err.message);
    });

    // (GAP-5): send the organizer a notification email via Gmail so they know
    // the booking was confirmed, separate from the Google Calendar invite.
    // Non-fatal — a notification failure must not roll back a successful booking.
    try {
      const notifyHeaders = await authHeader(record.organizer, c.env);
      const slotLabel = typeof slot.label === 'string' ? slot.label : `${slot.start} – ${slot.end}`;
      const recipientDisplay = safeName
        ? `${safeName}${recipientEmail ? ` (${recipientEmail})` : ''}`
        : (recipientEmail || 'your external recipient');
      const emailBody = [
        `Your booking link has been confirmed.`,
        ``,
        `Confirmed by: ${recipientDisplay}`,
        `Time: ${slotLabel}`,
        ``,
        `A Google Calendar invite has been sent to all attendees.`,
      ].join('\n');
      // RFC 2822 email format required by Gmail API raw send
      const rawEmail = [
        `To: ${record.organizer}`,
        `Subject: Meeting confirmed: ${slotLabel}`,
        `Content-Type: text/plain; charset=utf-8`,
        ``,
        emailBody,
      ].join('\r\n');
      // Base64url-encode per Gmail API spec
      const encoded = btoa(rawEmail).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: { ...notifyHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw: encoded }),
      });
      console.log(`[Booking] Organizer notification sent for token ${token.slice(0, 8)}…`);
    } catch (notifyErr) {
      console.error('[Booking] Failed to send organizer notification:', notifyErr.message);
    }

    // (F1): explicitly release the DO lock on the success path so the
    // alarm is cancelled immediately. Without this, the alarm fires 60 s after
    // acquisition, resets this.locked=false, and removes the DO's protection —
    // leaving the KV confirmed=true flag as the only guard for the remaining
    // KV_TTL_CONFIRMED window. Releasing here cancels the alarm cleanly and
    // is consistent with the explicit release on all failure paths.
    await doStub.fetch('https://lock/release').catch((err) => {
      // Non-fatal: KV confirmed=true still prevents re-confirmation, but log it.
      console.warn('[Booking] Failed to release lock after success:', err.message);
    });

    // (R1-C4): project slot to a safe subset — only start, end, label needed
    // by the client. The full slot object may contain extra fields from a future
    // KV schema change that should not be forwarded to external recipients.
    const safeSlot = {
      start: typeof slot.start === 'string' ? slot.start : null,
      end:   typeof slot.end   === 'string' ? slot.end   : null,
      label: typeof slot.label === 'string' ? slot.label : null,
    };
    return c.json({
      success:  true,
      slot:     safeSlot,
      // (N1): apply safeUrl() — these fields come from Google but are
      // returned on a public (unauthenticated) endpoint; a non-https or
      // javascript: URI could be rendered as a clickable link in the browser.
      htmlLink: safeUrl(data.htmlLink),
      meetLink: safeUrl(data.conferenceData?.entryPoints?.[0]?.uri),
    });
  } catch (err) {
    console.error('[Booking] Error:', err.message);
    // Release lock on unexpected error so the booking isn't permanently stuck.
    if (lockAcquired) await doStub.fetch('https://lock/release').catch(() => {});
    return c.json({ error: 'An unexpected error occurred. Please try again.' }, 500);
  }
});

export default booking;
