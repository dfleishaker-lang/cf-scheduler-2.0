import React from 'react';

export default function TypingIndicator() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
      <div
        style={{
          width: 32,
          height: 32,
          borderRadius: '50%',
          background: '#ea580c',
          color: '#fff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 14,
          fontWeight: 700,
          flexShrink: 0,
        }}
      >
        M
      </div>
      <div
        style={{
          background: '#fff',
          borderRadius: '2px 16px 16px 16px',
          padding: '12px 16px',
          display: 'flex',
          gap: 4,
          alignItems: 'center',
          boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
        }}
      >
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: '#ea580c',
              animation: 'bounce 1.2s infinite',
              animationDelay: `${i * 0.2}s`,
              display: 'inline-block',
            }}
          />
        ))}
        <style>{`
          @keyframes bounce {
            0%, 80%, 100% { transform: translateY(0); opacity: 0.4; }
            40% { transform: translateY(-6px); opacity: 1; }
          }
        `}</style>
      </div>
    </div>
  );
}
