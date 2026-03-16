import React from 'react';
import EmailDraftCard from './EmailDraftCard';

const btnBase = {
  padding: '10px 20px',
  fontSize: 14,
  fontWeight: 600,
  border: 'none',
  borderRadius: 8,
  cursor: 'pointer',
  transition: 'background 0.2s, transform 0.1s',
};

export default function MessageActions({
  message,
  onConfirmTimeSlot,
  onDraftEmail,
  onExternalYes,
  onExternalNo,
  onYearConfirmYes,
  onYearConfirmNo,
  onSkipDateRange,
  onRestart,
}) {
  return (
    <div style={{ marginLeft: 40, marginBottom: 16 }}>
      {/* No slots found — retry with a different date range */}
      {message.showRetryDateRange && (
        <div style={{ marginTop: 8 }}>
          <button
            onClick={onSkipDateRange}
            style={{ ...btnBase, background: '#fff', color: '#ea580c', border: '2px solid #ea580c' }}
          >
            Skip — use next 2 weeks
          </button>
        </div>
      )}

      {/* Year confirmation buttons — shown when parsed date is in the past */}
      {message.showYearConfirmButtons && (
        <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
          <button
            onClick={onYearConfirmYes}
            style={{ ...btnBase, background: '#ea580c', color: '#fff' }}
          >
            Yes, that's correct
          </button>
          <button
            onClick={onYearConfirmNo}
            style={{ ...btnBase, background: '#fff', color: '#ea580c', border: '2px solid #ea580c' }}
          >
            No, let me re-enter
          </button>
        </div>
      )}

      {/* External participant Y/N buttons */}
      {message.showExternalButtons && (
        <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
          <button
            onClick={onExternalNo}
            style={{
              ...btnBase,
              background: '#ea580c',
              color: '#fff',
            }}
          >
            Internal Only
          </button>
          <button
            onClick={onExternalYes}
            style={{
              ...btnBase,
              background: '#fff',
              color: '#ea580c',
              border: '2px solid #ea580c',
            }}
          >
            Yes — External Participants
          </button>
        </div>
      )}

      {/* Confirm / Draft buttons shown after slots */}
      {message.showSlotActions && (
        <div style={{ display: 'flex', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
          {!message.isExternal && (
            <button
              onClick={onConfirmTimeSlot}
              style={{
                ...btnBase,
                background: '#ea580c',
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              Confirm Time Slot
            </button>
          )}
          {message.isExternal && (
            <button
              onClick={onDraftEmail}
              style={{
                ...btnBase,
                background: '#ea580c',
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              Draft External Email
            </button>
          )}
        </div>
      )}

      {/* Calendar link after event created */}
      {/* (L8): only render link if href is a safe https:// URL */}
      {message.showCalendarLink && /^https:\/\//.test(message.showCalendarLink) && (
        <a
          href={message.showCalendarLink}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            display: 'inline-block',
            marginTop: 10,
            padding: '8px 16px',
            background: '#f0fdf4',
            color: '#166534',
            border: '1px solid #bbf7d0',
            borderRadius: 8,
            fontSize: 13,
            fontWeight: 500,
            textDecoration: 'none',
          }}
        >
          View in Google Calendar
        </a>
      )}

      {/* Email draft card */}
      {message.emailDraft && (
        <EmailDraftCard draft={message.emailDraft} gmailUrl={message.gmailUrl} bookingUrl={message.bookingUrl} />
      )}

      {/* Restart button */}
      {message.showRestart && (
        <button
          onClick={onRestart}
          style={{
            ...btnBase,
            marginTop: 12,
            background: 'transparent',
            color: '#6b7280',
            fontSize: 13,
            fontWeight: 500,
            padding: '6px 0',
          }}
        >
          + Schedule another meeting
        </button>
      )}
    </div>
  );
}
