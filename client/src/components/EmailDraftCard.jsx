import React, { useState } from 'react';

// Note: only permit https:// URLs as hrefs — rejects javascript:, data:, etc.
function safeHref(url) {
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : null;
}

export default function EmailDraftCard({ draft, gmailUrl, bookingUrl }) {
  const safeBookingUrl = safeHref(bookingUrl);
  const safeGmailUrl   = safeHref(gmailUrl);
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(draft).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleCopyLink = () => {
    // (L8): only copy the URL if it passed the safeHref check.
    // Falling back to raw bookingUrl would copy an unvalidated string
    // (potentially a javascript: or data: URI) into the user's clipboard.
    if (!safeBookingUrl) return;
    navigator.clipboard.writeText(safeBookingUrl).then(() => {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    });
  };

  return (
    <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 12, padding: '16px', marginTop: 12, fontSize: 13 }}>

      {/* Booking link callout */}
      {safeBookingUrl && (
        <div style={{
          background: '#fff7ed',
          border: '1.5px solid #fed7aa',
          borderRadius: 10,
          padding: '12px 14px',
          marginBottom: 14,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#ea580c', marginBottom: 3 }}>Booking Link</div>
            <div style={{ fontSize: 12, color: '#374151', wordBreak: 'break-all', lineHeight: 1.5 }}>{safeBookingUrl}</div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button
              onClick={handleCopyLink}
              style={{ padding: '5px 10px', fontSize: 12, background: linkCopied ? '#d1fae5' : '#fff', color: linkCopied ? '#065f46' : '#ea580c', border: '1px solid #fed7aa', borderRadius: 6, cursor: 'pointer', fontWeight: 500 }}
            >
              {linkCopied ? 'Copied!' : 'Copy Link'}
            </button>
            <a
              href={safeBookingUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ padding: '5px 10px', fontSize: 12, background: '#ea580c', color: '#fff', borderRadius: 6, fontWeight: 500, textDecoration: 'none' }}
            >
              Preview
            </a>
          </div>
        </div>
      )}

      {/* Email draft header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <span style={{ fontWeight: 600, color: '#374151' }}>Email Draft</span>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            onClick={handleCopy}
            style={{ padding: '6px 12px', fontSize: 12, background: copied ? '#d1fae5' : '#e2e8f0', color: copied ? '#065f46' : '#374151', border: 'none', borderRadius: 6, cursor: 'pointer', fontWeight: 500, transition: 'all 0.2s' }}
          >
            {copied ? 'Copied!' : 'Copy'}
          </button>
          {safeGmailUrl && (
            <a
              href={safeGmailUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ padding: '6px 12px', fontSize: 12, background: '#ea580c', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontWeight: 500, textDecoration: 'none', display: 'inline-block' }}
            >
              Open in Gmail
            </a>
          )}
        </div>
      </div>

      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit', fontSize: 13, color: '#374151', lineHeight: 1.7, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '12px', maxHeight: 280, overflowY: 'auto' }}>
        {safeBookingUrl
          ? draft.split(safeBookingUrl).map((part, i, arr) => (
              <React.Fragment key={i}>
                {part}
                {i < arr.length - 1 && (
                  <a href={safeBookingUrl} target="_blank" rel="noopener noreferrer"
                    style={{ color: '#ea580c', fontWeight: 600, wordBreak: 'break-all' }}>
                    {safeBookingUrl}
                  </a>
                )}
              </React.Fragment>
            ))
          : draft}
      </div>
      <p style={{ fontSize: 12, color: '#6b7280', marginTop: 8 }}>
        Add the customer name and email address before sending.
      </p>
    </div>
  );
}
