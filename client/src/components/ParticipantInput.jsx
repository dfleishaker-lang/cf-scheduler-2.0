import React, { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { searchUsers, fetchFrequentAttendees } from '../utils/api';

/**
 * Multi-participant input with autocomplete.
 * - Type to search directory users
 * - Click a suggestion or press Enter/Tab to add
 * - Shows added participants as chips
 * - Each chip has an "Optional" toggle (click to mark/unmark)
 * - onSubmit receives { email, name, optional }[]
 */
export default function ParticipantInput({ onSubmit, currentUserEmail, disabled }) {
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [selected, setSelected] = useState([]); // { email, name, optional }[]
  const [activeIdx, setActiveIdx] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [dropdownRect, setDropdownRect] = useState(null);
  const [frequent, setFrequent] = useState([]); // { email, name, meetingCount }[]
  const inputRef = useRef(null);
  const containerRef = useRef(null);
  const debounceRef = useRef(null);

  // Focus input on mount + fetch frequent attendees
  useEffect(() => {
    inputRef.current?.focus();
    fetchFrequentAttendees().then((users) => {
      // Exclude the current organizer
      setFrequent(users.filter((u) => u.email !== currentUserEmail));
    });
  }, []); // eslint-disable-line

  // Debounced search + compute dropdown position
  useEffect(() => {
    clearTimeout(debounceRef.current);
    if (query.length < 2) { setSuggestions([]); setDropdownRect(null); return; }

    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      const results = await searchUsers(query);
      const filtered = results.filter(
        (u) => !selected.find((s) => s.email === u.email) && u.email !== currentUserEmail
      );
      if (containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        setDropdownRect({ top: rect.bottom + window.scrollY + 4, left: rect.left, width: rect.width });
      }
      setSuggestions(filtered);
      setActiveIdx(-1);
      setLoading(false);
    }, 250);

    return () => clearTimeout(debounceRef.current);
  }, [query, selected, currentUserEmail]);

  const addParticipant = useCallback((user) => {
    setSelected((prev) => {
      if (prev.find((p) => p.email === user.email)) return prev;
      return [...prev, { email: user.email, name: user.name, optional: false }];
    });
    setQuery('');
    setSuggestions([]);
    setActiveIdx(-1);
    inputRef.current?.focus();
  }, []);

  const removeParticipant = useCallback((email) => {
    setSelected((prev) => prev.filter((p) => p.email !== email));
  }, []);

  const toggleOptional = useCallback((email) => {
    setSelected((prev) =>
      prev.map((p) => p.email === email ? { ...p, optional: !p.optional } : p)
    );
  }, []);

  const handleKeyDown = (e) => {
    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((i) => Math.min(i + 1, suggestions.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((i) => Math.max(i - 1, -1));
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && activeIdx >= 0) {
        e.preventDefault();
        addParticipant(suggestions[activeIdx]);
        return;
      }
    }

    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      const raw = query.trim().replace(/,$/, '');
      // (M12): validate email format before adding as participant
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        addParticipant({ email: raw.toLowerCase(), name: raw.toLowerCase() });
      } else if (selected.length > 0 && !raw) {
        handleSubmit();
      }
    }

    if (e.key === 'Backspace' && !query && selected.length > 0) {
      removeParticipant(selected[selected.length - 1].email);
    }

    if (e.key === 'Escape') {
      setSuggestions([]);
      setActiveIdx(-1);
    }
  };

  const handleSubmit = () => {
    if (selected.length === 0) return;
    // Pass the full structured list — the hook will handle it
    onSubmit(selected);
  };

  const dropdown = suggestions.length > 0 && dropdownRect
    ? createPortal(
        <div
          style={{
            position: 'absolute',
            top: dropdownRect.top,
            left: dropdownRect.left,
            width: dropdownRect.width,
            background: '#fff',
            border: '2px solid #ea580c',
            borderRadius: 12,
            boxShadow: '0 8px 32px rgba(0,0,0,0.22)',
            zIndex: 9999,
            overflow: 'hidden',
          }}
        >
          <div style={{ padding: '6px 14px', background: '#fff7ed', borderBottom: '1px solid #fed7aa' }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: '#ea580c', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              {suggestions.length} result{suggestions.length !== 1 ? 's' : ''}
            </span>
          </div>
          {suggestions.map((u, i) => (
            <div
              key={u.email}
              onMouseDown={(e) => { e.preventDefault(); addParticipant(u); }}
              style={{
                padding: '12px 16px',
                cursor: 'pointer',
                background: i === activeIdx ? '#fff7ed' : '#fff',
                borderBottom: i < suggestions.length - 1 ? '1px solid #f1f5f9' : 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                transition: 'background 0.1s',
              }}
              onMouseEnter={() => setActiveIdx(i)}
            >
              <div style={{
                width: 36, height: 36, borderRadius: '50%',
                background: i === activeIdx ? '#ea580c' : '#fed7aa',
                color: i === activeIdx ? '#fff' : '#9a3412',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 14, fontWeight: 700, flexShrink: 0,
                transition: 'background 0.1s, color 0.1s',
              }}>
                {u.name?.[0]?.toUpperCase() || '?'}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, overflow: 'hidden' }}>
                <span style={{ fontSize: 14, fontWeight: 600, color: '#1a202c', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.name}</span>
                <span style={{ fontSize: 12, color: '#6b7280', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.email}</span>
              </div>
            </div>
          ))}
        </div>,
        document.body
      )
    : null;

  // Frequent people not yet added
  const frequentVisible = frequent.filter((u) => !selected.find((s) => s.email === u.email));

  return (
    <div ref={containerRef} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {dropdown}

      {/* Suggested people — shown when there are unselected frequent contacts */}
      {frequentVisible.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            Suggested — based on recent meetings
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {frequentVisible.map((u) => (
              <button
                key={u.email}
                onMouseDown={(e) => { e.preventDefault(); addParticipant(u); }}
                title={`${u.email} · ${u.meetingCount} recent meeting${u.meetingCount !== 1 ? 's' : ''}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '5px 10px 5px 6px',
                  background: '#fff',
                  border: '1.5px solid #e2e8f0',
                  borderRadius: 20,
                  cursor: 'pointer',
                  fontSize: 13,
                  color: '#374151',
                  fontWeight: 500,
                  transition: 'border-color 0.15s, background 0.15s',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.borderColor = '#ea580c'; e.currentTarget.style.background = '#fff7ed'; }}
                onMouseLeave={(e) => { e.currentTarget.style.borderColor = '#e2e8f0'; e.currentTarget.style.background = '#fff'; }}
              >
                {/* Avatar */}
                <div style={{
                  width: 22, height: 22, borderRadius: '50%',
                  background: '#fed7aa', color: '#9a3412',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 11, fontWeight: 700, flexShrink: 0,
                }}>
                  {u.name?.[0]?.toUpperCase() || '?'}
                </div>
                {u.name !== u.email ? u.name.split(' ')[0] : u.email.split('@')[0]}
                <span style={{ fontSize: 10, color: '#94a3b8', marginLeft: 1 }}>+</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Chip + input row */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 6,
          padding: '8px 12px',
          border: '1.5px solid #e2e8f0',
          borderRadius: 10,
          background: disabled ? '#f9fafb' : '#fff',
          cursor: 'text',
          minHeight: 48,
          alignItems: 'center',
        }}
        onClick={() => inputRef.current?.focus()}
      >
        {/* Chips */}
        {selected.map((p) => (
          <span
            key={p.email}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              background: p.optional ? '#f8fafc' : '#fff7ed',
              border: p.optional ? '1.5px dashed #94a3b8' : '1px solid #fed7aa',
              borderRadius: 20,
              padding: '3px 6px 3px 10px',
              fontSize: 13,
              color: p.optional ? '#64748b' : '#9a3412',
              fontWeight: 500,
              whiteSpace: 'nowrap',
            }}
          >
            {p.name !== p.email ? `${p.name} <${p.email}>` : p.email}
            {p.optional && (
              <span style={{ fontSize: 11, color: '#94a3b8', fontWeight: 400, marginLeft: 2 }}>optional</span>
            )}
            {/* Optional toggle button */}
            <button
              onClick={(e) => { e.stopPropagation(); toggleOptional(p.email); }}
              title={p.optional ? 'Mark as required' : 'Mark as optional'}
              style={{
                background: p.optional ? '#e2e8f0' : '#fff7ed',
                border: p.optional ? '1px solid #cbd5e1' : '1px solid #fed7aa',
                borderRadius: 4,
                cursor: 'pointer',
                color: p.optional ? '#64748b' : '#ea580c',
                fontSize: 10,
                fontWeight: 600,
                lineHeight: 1,
                padding: '2px 5px',
                marginLeft: 3,
              }}
            >
              {p.optional ? 'req?' : 'opt?'}
            </button>
            {/* Remove button */}
            <button
              onClick={(e) => { e.stopPropagation(); removeParticipant(p.email); }}
              title="Remove"
              style={{
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                color: '#94a3b8',
                fontSize: 14,
                lineHeight: 1,
                padding: 0,
                marginLeft: 1,
              }}
            >
              ×
            </button>
          </span>
        ))}

        {/* Text input */}
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={selected.length === 0 ? 'Search by name or email...' : 'Add more...'}
          disabled={disabled}
          style={{
            border: 'none',
            outline: 'none',
            fontSize: 14,
            flex: 1,
            minWidth: 160,
            background: 'transparent',
            color: '#1a202c',
          }}
        />
        {loading && (
          <span style={{ fontSize: 12, color: '#94a3b8' }}>Searching...</span>
        )}
      </div>

      {/* Legend */}
      {selected.length > 0 && (
        <p style={{ fontSize: 11, color: '#94a3b8', margin: 0 }}>
          Click <strong>opt?</strong> on a chip to mark a participant as optional (their busy times still checked but they won't block slot selection).
        </p>
      )}

      {/* Confirm button */}
      <button
        onClick={handleSubmit}
        disabled={disabled || selected.length === 0}
        style={{
          padding: '11px 20px',
          background: disabled || selected.length === 0 ? '#fed7aa' : '#ea580c',
          color: '#fff',
          border: 'none',
          borderRadius: 10,
          fontWeight: 600,
          fontSize: 14,
          cursor: disabled || selected.length === 0 ? 'not-allowed' : 'pointer',
          alignSelf: 'flex-end',
        }}
      >
        Confirm Participants
      </button>

      <p style={{ fontSize: 12, color: '#94a3b8', margin: 0 }}>
        Type to search, select from list, or type a full email and press Enter. Your email will be added automatically.
      </p>
    </div>
  );
}
