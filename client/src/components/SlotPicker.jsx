import React, { useState, useEffect } from 'react';
import { getBooking, confirmBooking } from '../utils/api';

// Note: only permit https:// URLs as hrefs — rejects javascript:, data:, etc.
function safeHref(url) {
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function SlotPicker({ token }) {
  const [booking, setBooking] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [recipientName, setRecipientName] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [confirmed, setConfirmed] = useState(null); // { slot, htmlLink, meetLink }

  // (GAP-2): when the booking requires a specific recipient email, gate the
  // slot display behind an email entry form. The recipient must enter their
  // email and submit before slots are revealed. This is a UI-layer guard —
  // the real enforcement happens server-side at confirm time (GAP-4 in worker).
  const [emailVerified, setEmailVerified] = useState(false);
  const [emailGateInput, setEmailGateInput] = useState('');
  const [emailGateError, setEmailGateError] = useState('');

  useEffect(() => {
    // (L7): add .catch() so a network failure doesn't leave the
    // component permanently in the loading state with no user-visible feedback.
    getBooking(token)
      .then((data) => {
        if (!data) setError('This booking link is invalid or has expired.');
        else setBooking(data);
      })
      .catch(() => {
        setError('Could not load booking details. Please check your connection and try again.');
      })
      .finally(() => setLoading(false));
  }, [token]);

  const [inputError, setInputError] = useState('');

  // (GAP-2): handle the email gate form submission. We validate format client-side
  // for UX, then pre-fill recipientEmail so the confirm call uses the same value
  // that will be checked server-side (GAP-4). We do NOT reveal whether the email
  // matches server-side at this point — that check only happens on confirm.
  const handleEmailGate = () => {
    const trimmed = emailGateInput.trim().toLowerCase();
    if (!trimmed || !EMAIL_RE.test(trimmed) || trimmed.length > 254) {
      setEmailGateError('Please enter a valid email address.');
      return;
    }
    setEmailGateError('');
    setRecipientEmail(trimmed); // pre-fill so confirm uses the same value
    setEmailVerified(true);
  };

  const handleConfirm = async (slotIndex) => {
    if (!recipientName.trim() || !recipientEmail.trim()) {
      setInputError('Please enter your name and email before selecting a time slot.');
      return;
    }
    if (!EMAIL_RE.test(recipientEmail.trim())) {
      setInputError('Please enter a valid email address.');
      return;
    }
    setInputError('');
    setConfirming(true);
    try {
      const result = await confirmBooking(token, { slotIndex, recipientName, recipientEmail });
      setConfirmed(result);
    } catch (err) {
      // (L6): never show raw err.message to unauthenticated users — it
      // may contain internal API error details or server stack fragments.
      // Log the real error for debugging; show a generic message in the UI.
      console.error('[SlotPicker] confirmBooking error:', err.message);
      // (GAP-4): a 404 at confirm time means the email didn't match — show
      // a clear message rather than the generic "something went wrong".
      const status = err.message?.match(/\((\d+)\)/)?.[1];
      if (status === '404') {
        setError('This booking link is not valid for your email address. Please contact the organizer.');
      } else {
        setError('Something went wrong while confirming your slot. Please try again or contact the organizer.');
      }
    }
    setConfirming(false);
  };

  // ── Loading ──────────────────────────────────────────────────────────────────
  if (loading) {
    return (
      <Page>
        <p style={{ color: '#6b7280', textAlign: 'center' }}>Loading available times...</p>
      </Page>
    );
  }

  // ── Error ────────────────────────────────────────────────────────────────────
  if (error) {
    return (
      <Page>
        <div style={{ textAlign: 'center', color: '#dc2626' }}>
          <div style={{ fontSize: 48, marginBottom: 12 }}>⚠️</div>
          <h2 style={{ marginBottom: 8 }}>Something went wrong</h2>
          <p style={{ color: '#6b7280' }}>{error}</p>
        </div>
      </Page>
    );
  }

  // ── Already confirmed ────────────────────────────────────────────────────────
  if (booking.confirmed || confirmed) {
    const slot = confirmed?.slot || booking.confirmedSlot;
    const htmlLink = safeHref(confirmed?.htmlLink);
    const meetLink = safeHref(confirmed?.meetLink);
    return (
      <Page>
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 56, marginBottom: 16 }}>🎉</div>
          <h2 style={{ color: '#15803d', marginBottom: 8 }}>Meeting Confirmed!</h2>
          <p style={{ color: '#374151', fontSize: 15, marginBottom: 20 }}>
            Your meeting has been scheduled and calendar invites have been sent to all participants.
          </p>
          {slot && (
            <div style={{
              background: '#f0fdf4',
              border: '1px solid #bbf7d0',
              borderRadius: 12,
              padding: '16px 20px',
              marginBottom: 20,
              textAlign: 'left',
            }}>
              <div style={{ fontSize: 13, color: '#166534', fontWeight: 600, marginBottom: 4 }}>Scheduled time</div>
              <div style={{ fontSize: 16, fontWeight: 700, color: '#15803d' }}>{slot.label}</div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            {htmlLink && (
              <a href={htmlLink} target="_blank" rel="noopener noreferrer" style={linkBtn('#ea580c')}>
                View in Google Calendar
              </a>
            )}
            {meetLink && (
              <a href={meetLink} target="_blank" rel="noopener noreferrer" style={linkBtn('#1d4ed8')}>
                Join Google Meet
              </a>
            )}
          </div>
        </div>
      </Page>
    );
  }

  // ── Email gate (GAP-2): show before slots if booking requires recipient email ──
  if (booking && booking.requiresRecipientEmail && !emailVerified) {
    return (
      <Page>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          <div style={{ fontSize: 40, marginBottom: 8 }}>🔒</div>
          <h1 style={{ fontSize: 20, fontWeight: 700, color: '#1a202c', marginBottom: 6 }}>
            Confirm Your Identity
          </h1>
          <p style={{ color: '#6b7280', fontSize: 14 }}>
            This booking link was sent to a specific person. Please enter your email address to continue.
          </p>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input
            type="email"
            placeholder="Your email address"
            value={emailGateInput}
            onChange={(e) => setEmailGateInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleEmailGate()}
            maxLength={254}
            style={{ ...inputStyle, width: '100%' }}
            autoFocus
          />
          {emailGateError && (
            <p style={{ color: '#dc2626', fontSize: 12, margin: 0 }}>{emailGateError}</p>
          )}
          <button
            onClick={handleEmailGate}
            style={{
              padding: '10px 20px',
              background: '#ea580c',
              color: '#fff',
              border: 'none',
              borderRadius: 8,
              fontWeight: 600,
              fontSize: 14,
              cursor: 'pointer',
              width: '100%',
            }}
          >
            Continue
          </button>
        </div>
        <p style={{ fontSize: 11, color: '#94a3b8', textAlign: 'center', marginTop: 16 }}>
          Your email will only be used to send your calendar invite.
        </p>
      </Page>
    );
  }

  // ── Slot picker ──────────────────────────────────────────────────────────────
  return (
    <Page>
      {/* Header */}
      <div style={{ textAlign: 'center', marginBottom: 28 }}>
        <div style={{ fontSize: 40, marginBottom: 8 }}>📅</div>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: '#1a202c', marginBottom: 6 }}>
          Select a Meeting Time
        </h1>
        <p style={{ color: '#6b7280', fontSize: 14 }}>
          Choose a time that works for you. A calendar invite will be sent automatically.
        </p>
        {booking.durationMins && (
          <span style={{
            display: 'inline-block',
            marginTop: 8,
            padding: '4px 12px',
            background: '#fff7ed',
            color: '#ea580c',
            borderRadius: 20,
            fontSize: 13,
            fontWeight: 600,
            border: '1px solid #fed7aa',
          }}>
            {booking.durationMins} min meeting
          </span>
        )}
      </div>

      {/* Recipient info */}
      <div style={{
        background: '#f8fafc',
        border: '1px solid #e2e8f0',
        borderRadius: 12,
        padding: '16px',
        marginBottom: 24,
      }}>
        <p style={{ fontSize: 13, fontWeight: 600, color: '#374151', marginBottom: 10 }}>
          Your details (so we can send you the invite)
        </p>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <input
            placeholder="Your name"
            value={recipientName}
            onChange={(e) => setRecipientName(e.target.value)}
            maxLength={100}
            style={inputStyle}
          />
          <input
            placeholder="Your email"
            type="email"
            value={recipientEmail}
            onChange={(e) => setRecipientEmail(e.target.value)}
            maxLength={254}
            // (GAP-2): if email was pre-filled from the gate screen, make it
            // read-only so the recipient can't swap to a different email at confirm time.
            readOnly={booking?.requiresRecipientEmail && emailVerified}
            style={{
              ...inputStyle,
              ...(booking?.requiresRecipientEmail && emailVerified
                ? { background: '#f1f5f9', color: '#64748b', cursor: 'default' }
                : {}),
            }}
          />
        </div>
        {inputError && (
          <p style={{ color: '#dc2626', fontSize: 12, marginTop: 6, marginBottom: 0 }}>
            {inputError}
          </p>
        )}
      </div>

      {/* Slot list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {booking.slots.map((slot, i) => (
          <div
            key={i}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '16px 20px',
              background: '#fff',
              border: '1.5px solid #e2e8f0',
              borderRadius: 12,
              boxShadow: '0 1px 4px rgba(0,0,0,0.05)',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{
                width: 36,
                height: 36,
                borderRadius: '50%',
                background: '#fff7ed',
                border: '2px solid #fed7aa',
                color: '#ea580c',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 700,
                fontSize: 14,
                flexShrink: 0,
              }}>
                {i + 1}
              </div>
              <span style={{ fontSize: 15, fontWeight: 500, color: '#1a202c' }}>{slot.label}</span>
            </div>
            <button
              onClick={() => handleConfirm(i)}
              disabled={confirming}
              style={{
                padding: '9px 20px',
                background: confirming ? '#fed7aa' : '#ea580c',
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                fontWeight: 600,
                fontSize: 14,
                cursor: confirming ? 'not-allowed' : 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {confirming ? 'Confirming...' : 'Select this time'}
            </button>
          </div>
        ))}
      </div>

      <p style={{ fontSize: 12, color: '#94a3b8', textAlign: 'center', marginTop: 20 }}>
        Powered by IT Customer Zero Team
      </p>
    </Page>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function Page({ children }) {
  return (
    <div style={{
      minHeight: '100vh',
      background: '#fff7ed',
      display: 'flex',
      alignItems: 'flex-start',
      justifyContent: 'center',
      padding: '40px 16px',
    }}>
      <div style={{
        width: '100%',
        maxWidth: 560,
        background: '#fff',
        borderRadius: 20,
        boxShadow: '0 4px 32px rgba(0,0,0,0.10)',
        padding: '32px 28px',
      }}>
        {/* Brand bar */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          marginBottom: 28,
          paddingBottom: 16,
          borderBottom: '1px solid #f1f5f9',
        }}>
          <div style={{
            width: 32,
            height: 32,
            borderRadius: 8,
            background: 'linear-gradient(135deg, #ea580c, #f97316)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 16,
          }}>📅</div>
          <span style={{ fontWeight: 700, fontSize: 15, color: '#1a202c' }}>Smart Meeting Scheduler</span>
          <span style={{ fontSize: 12, color: '#94a3b8', marginLeft: 'auto' }}>IT Customer Zero Team</span>
        </div>
        {children}
      </div>
    </div>
  );
}

const inputStyle = {
  flex: 1,
  minWidth: 180,
  padding: '9px 12px',
  fontSize: 14,
  border: '1.5px solid #e2e8f0',
  borderRadius: 8,
  outline: 'none',
  color: '#1a202c',
};

function linkBtn(bg) {
  return {
    display: 'inline-block',
    padding: '10px 20px',
    background: bg,
    color: '#fff',
    borderRadius: 8,
    fontWeight: 600,
    fontSize: 14,
    textDecoration: 'none',
  };
}
