import React from 'react';

/**
 * Renders markdown-lite: **bold**, newlines as <br>
 */
function renderText(text) {
  return text
    .split('\n')
    .map((line, i, arr) => {
      const parts = line.split(/(\*\*[^*]+\*\*)/g).map((part, j) => {
        if (part.startsWith('**') && part.endsWith('**')) {
          return <strong key={j}>{part.slice(2, -2)}</strong>;
        }
        return part;
      });
      return (
        <React.Fragment key={i}>
          {parts}
          {i < arr.length - 1 && <br />}
        </React.Fragment>
      );
    });
}

export default function ChatBubble({ message }) {
  const isBot = message.from === 'bot';

  return (
    <div
      style={{
        display: 'flex',
        justifyContent: isBot ? 'flex-start' : 'flex-end',
        marginBottom: '12px',
      }}
    >
      {isBot && (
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
            marginRight: 8,
            flexShrink: 0,
            alignSelf: 'flex-end',
          }}
        >
          M
        </div>
      )}
      <div
        style={{
          maxWidth: '78%',
          background: isBot ? '#fff' : '#ea580c',
          color: isBot ? '#1a202c' : '#fff',
          borderRadius: isBot ? '2px 16px 16px 16px' : '16px 16px 2px 16px',
          padding: '12px 16px',
          fontSize: 14,
          lineHeight: 1.6,
          boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {renderText(message.text)}
      </div>
    </div>
  );
}
