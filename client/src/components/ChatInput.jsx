import React, { useState, useRef, useEffect } from 'react';

export default function ChatInput({ onSubmit, onSkip, placeholder, disabled, showSkip }) {
  const [value, setValue] = useState('');
  const inputRef = useRef(null);

  useEffect(() => {
    if (!disabled) inputRef.current?.focus();
  }, [disabled, placeholder]);

  const handleSubmit = (e) => {
    e.preventDefault();
    if (disabled) return;
    onSubmit(value);
    setValue('');
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder || 'Type a message...'}
          disabled={disabled}
          style={{
            flex: 1,
            padding: '12px 16px',
            fontSize: 14,
            border: '1.5px solid #e2e8f0',
            borderRadius: 10,
            outline: 'none',
            background: disabled ? '#f9fafb' : '#fff',
            color: '#1a202c',
            transition: 'border-color 0.2s',
          }}
          onFocus={(e) => (e.target.style.borderColor = '#ea580c')}
          onBlur={(e) => (e.target.style.borderColor = '#e2e8f0')}
        />
        <button
          type="submit"
          disabled={disabled}
          style={{
            padding: '12px 20px',
            background: disabled ? '#fed7aa' : '#ea580c',
            color: '#fff',
            border: 'none',
            borderRadius: 10,
            fontWeight: 600,
            fontSize: 14,
            cursor: disabled ? 'not-allowed' : 'pointer',
          }}
        >
          Send
        </button>
      </div>
      {showSkip && (
        <button
          type="button"
          onClick={onSkip}
          style={{
            alignSelf: 'flex-start',
            background: 'none',
            border: 'none',
            color: '#f97316',
            fontSize: 13,
            cursor: 'pointer',
            padding: '2px 0',
            textDecoration: 'underline',
          }}
        >
          Skip — use next 2 weeks
        </button>
      )}
    </form>
  );
}
