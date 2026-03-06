const BASE = '/api/calendar';

export async function fetchCurrentUser() {
  const res = await fetch('/api/me');
  if (!res.ok) return null;
  return res.json(); // { email, name, picture }
}

export async function createBooking({ slots, participants, durationMins, timeZone, organizer }) {
  const res = await fetch('/api/booking', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slots, participants, durationMins, timeZone, organizer }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to create booking (${res.status})`);
  }
  return res.json(); // { token }
}

export async function getBooking(token) {
  const res = await fetch(`/api/booking/${token}`);
  if (!res.ok) return null;
  return res.json();
}

export async function confirmBooking(token, { slotIndex, recipientName, recipientEmail }) {
  const res = await fetch(`/api/booking/${token}/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slotIndex, recipientName, recipientEmail }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to confirm booking (${res.status})`);
  }
  return res.json(); // { success, slot, htmlLink, meetLink }
}

export async function searchUsers(q) {
  if (!q || q.length < 2) return [];
  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.users || [];
}

export async function fetchFrequentAttendees() {
  const res = await fetch('/api/users/frequent');
  if (!res.ok) return [];
  const data = await res.json();
  return data.users || []; // { email, name, meetingCount }[]
}

export async function fetchAvailableSlots({ participants, durationStr, searchStart, searchEnd, timeZone }) {
  const res = await fetch(`${BASE}/available-slots`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participants, durationStr, searchStart, searchEnd, timeZone }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to fetch available slots (${res.status})`);
  }
  return res.json(); // { slots, durationMins, participants, timeZone }
}

export async function createCalendarEvent({ participants, start, end, title, description, timeZone }) {
  const res = await fetch(`${BASE}/create-event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participants, start, end, title, description, timeZone }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to create calendar event (${res.status})`);
  }
  return res.json(); // { eventId, htmlLink, meetLink, summary, start, end }
}
