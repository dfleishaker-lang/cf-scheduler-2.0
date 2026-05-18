const BASE = '/api/calendar';

// (L9): wrap fetch with an AbortController timeout to prevent hung requests
function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(id));
}

export async function fetchCurrentUser() {
  const res = await fetchWithTimeout('/api/me');
  if (!res.ok) return null;
  return res.json(); // { email, name, picture }
}

export async function createBooking({ slots, participants, durationMins, timeZone, recipientEmail }) {
  // Note: organizer is derived server-side from the authenticated session (H1 fix)
  // recipientEmail is the intended external recipient — stored server-side and
  // checked at confirm time so only that person can confirm the slot (GAP-4).
  const res = await fetchWithTimeout('/api/booking', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slots, participants, durationMins, timeZone, recipientEmail: recipientEmail || undefined }),
  });
  if (!res.ok) {
    // (F8): log server error detail to console only — never propagate
    // it into the thrown Error, which a caller could surface in the UI via
    // err.message. All callers that render errors use generic strings, but
    // keeping server text out of Error objects removes the latent risk entirely.
    const err = await res.json().catch(() => ({}));
    console.error('[createBooking] server error:', err.error);
    throw new Error(`Failed to create booking (${res.status})`);
  }
  return res.json(); // { token }
}

export async function getBooking(token) {
  const res = await fetchWithTimeout(`/api/booking/${token}`);
  if (!res.ok) return null;
  return res.json();
}

export async function confirmBooking(token, { slotIndex, recipientName, recipientEmail }) {
  const res = await fetchWithTimeout(`/api/booking/${token}/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slotIndex, recipientName, recipientEmail }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    console.error('[confirmBooking] server error:', err.error);
    throw new Error(`Failed to confirm booking (${res.status})`);
  }
  return res.json(); // { success, slot, htmlLink, meetLink }
}

export async function searchUsers(q) {
  if (!q || q.length < 2) return [];
  const res = await fetchWithTimeout(`/api/users/search?q=${encodeURIComponent(q)}`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.users || [];
}

export async function fetchFrequentAttendees() {
  const res = await fetchWithTimeout('/api/users/frequent');
  if (!res.ok) return [];
  const data = await res.json();
  return data.users || []; // { email, name, meetingCount }[]
}

export async function fetchAvailableSlots({ participants, durationStr, searchStart, searchEnd, timeZone }) {
  const res = await fetchWithTimeout(`${BASE}/available-slots`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participants, durationStr, searchStart, searchEnd, timeZone }),
  }, 60000); // 60s timeout — slot search involves multiple Google API calls
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    console.error('[fetchAvailableSlots] server error:', err.error);
    const e = new Error(`Failed to fetch available slots (${res.status})`);
    e.status = res.status;
    e.serverMessage = err.error || null;
    throw e;
  }
  return res.json(); // { slots, durationMins, participants, timeZone }
}

export async function createCalendarEvent({ participants, start, end, title, description, attachments, timeZone }) {
  const res = await fetchWithTimeout(`${BASE}/create-event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participants, start, end, title, description, attachments, timeZone }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    console.error('[createCalendarEvent] server error:', err.error);
    throw new Error(`Failed to create calendar event (${res.status})`);
  }
  return res.json(); // { eventId, htmlLink, meetLink, summary, start, end }
}
