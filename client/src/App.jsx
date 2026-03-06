import React, { useEffect, useRef, useState } from 'react';
import ChatBubble from './components/ChatBubble';
import ChatInput from './components/ChatInput';
import ParticipantInput from './components/ParticipantInput';
import MessageActions from './components/MessageActions';
import TypingIndicator from './components/TypingIndicator';
import SlotPicker from './components/SlotPicker';
import { useChatFlow } from './hooks/useChatFlow';

// ── Simple hash-based router ──────────────────────────────────────────────────
// /book/<token>  → SlotPicker
// everything else → Chat
function useRoute() {
  const path = window.location.pathname;
  const match = path.match(/^\/book\/([a-f0-9]{32})$/);
  return match ? { page: 'book', token: match[1] } : { page: 'chat' };
}

// ── OAuth gate: check /api/me on mount ────────────────────────────────────────
function useAuthGate() {
  const [status, setStatus] = useState('loading'); // 'loading' | 'ok' | 'needs_oauth' | 'error'
  const [oauthError, setOauthError] = useState(null);
  const [errorDetail, setErrorDetail] = useState('');

  const checkMe = () =>
    fetch('/api/me')
      .then(async (res) => {
        if (res.ok) { setStatus('ok'); return; }
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 && data.error === 'oauth_required') {
          setStatus('needs_oauth');
        } else {
          setErrorDetail(`Authentication error (${res.status}): ${data.error || 'Unknown'}`);
          setStatus('error');
        }
      })
      .catch((err) => { setErrorDetail(`Network error: ${err.message}`); setStatus('error'); });

  useEffect(() => { checkMe(); }, []);

  // Open Google OAuth in a popup — keeps the parent page on pages.dev the whole
  // time so Cloudflare Access never sees a domain switch (no device ID mismatch).
  const startOAuth = () => {
    const popup = window.open('/api/oauth/google', 'google-oauth',
      'width=520,height=620,left=200,top=100,resizable=yes,scrollbars=yes');

    // If popup was blocked, fall back to full-page redirect
    if (!popup || popup.closed) {
      window.location.href = '/api/oauth/google';
      return;
    }

    const cleanup = (poll) => {
      clearInterval(poll);
      window.removeEventListener('message', onMessage);
    };

    const EXPECTED_ORIGIN = 'https://smart-meeting-scheduler.pages.dev';
    const onMessage = (event) => {
      // Reject messages from any origin other than our own pages.dev domain.
      // This prevents a malicious page from spoofing oauth_complete.
      if (event.origin !== EXPECTED_ORIGIN && event.origin !== window.location.origin) return;
      if (event.data === 'oauth_complete') {
        cleanup(poll);
        popup?.close();
        setStatus('loading');
        checkMe();
      } else if (typeof event.data === 'string' && event.data.startsWith('oauth_error:')) {
        cleanup(poll);
        popup?.close();
        setOauthError(event.data.replace('oauth_error:', ''));
        setStatus('needs_oauth');
      }
    };
    window.addEventListener('message', onMessage);

    // Fallback: poll for popup closure in case postMessage doesn't fire
    const poll = setInterval(() => {
      if (popup.closed) {
        cleanup(poll);
        checkMe();
      }
    }, 500);
  };

  return { status, oauthError, errorDetail, startOAuth };
}

export default function App() {
  const route = useRoute();
  const { status, oauthError, errorDetail, startOAuth } = useAuthGate();

  if (route.page === 'book') return <SlotPicker token={route.token} />;
  if (status === 'loading') return <LoadingScreen />;
  if (status === 'needs_oauth') return <OAuthScreen error={oauthError} onConnect={startOAuth} />;
  if (status === 'error') return <ErrorScreen detail={errorDetail} />;

  return <ChatApp />;
}

// ── Chat UI — separate component so all hooks are unconditional ───────────────
function ChatApp() {
  const {
    state,
    submitInput,
    handleExternalAnswer,
    handleConfirmTimeSlot,
    handleDraftEmail,
    handleYearConfirm,
    skipTimeRange,
    reset,
    STEPS,
  } = useChatFlow();

  const bottomRef = useRef(null);

  // Auto-scroll on new messages
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [state.messages, state.loading]);

  // Determine if input should be shown and what hint to use
  const lastBotMsg = [...state.messages].reverse().find((m) => m.from === 'bot');
  const showInput =
    state.step === STEPS.PARTICIPANTS ||
    state.step === STEPS.DURATION ||
    state.step === STEPS.TIME_RANGE ||
    state.step === STEPS.CONFIRM_YEAR ||
    state.step === STEPS.CONFIRM_WHICH;
  const showSkip = state.step === STEPS.TIME_RANGE;
  const inputPlaceholder = lastBotMsg?.inputHint || 'Type a message...';
  const inputDisabled = state.loading;

  return (
    <div
      style={{
        width: '100%',
        maxWidth: 720,
        height: '92vh',
        display: 'flex',
        flexDirection: 'column',
        background: '#fff',
        borderRadius: 20,
        boxShadow: '0 4px 32px rgba(0,0,0,0.12)',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <div
        style={{
          background: 'linear-gradient(135deg, #ea580c 0%, #f97316 100%)',
          padding: '20px 24px',
          color: '#fff',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: '50%',
              background: 'rgba(255,255,255,0.2)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 18,
            }}
          >
            📅
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16 }}>Smart Meeting Scheduler</div>
            <div style={{ fontSize: 12, opacity: 0.85 }}>Powered by IT Customer Zero Team</div>
          </div>
        </div>
      </div>

      {/* Progress steps */}
      <StepProgress step={state.step} STEPS={STEPS} />

      {/* Chat area */}
      <div
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '20px 20px 8px',
          background: '#f8faff',
        }}
      >
        {state.messages.map((msg) => (
          <React.Fragment key={msg.id}>
            <ChatBubble message={msg} />
            {msg.from === 'bot' && (
              <MessageActions
                message={msg}
                onConfirmTimeSlot={handleConfirmTimeSlot}
                onDraftEmail={handleDraftEmail}
                onExternalYes={() => handleExternalAnswer(true)}
                onExternalNo={() => handleExternalAnswer(false)}
                onYearConfirmYes={() => handleYearConfirm(true)}
                onYearConfirmNo={() => handleYearConfirm(false)}
                onSkipDateRange={skipTimeRange}
                onRestart={reset}
              />
            )}
          </React.Fragment>
        ))}

        {state.loading && <TypingIndicator />}
        <div ref={bottomRef} />
      </div>

      {/* Input area */}
      {showInput && (
        <div
          style={{
            padding: '16px 20px',
            background: '#fff',
            borderTop: '1px solid #e2e8f0',
          }}
        >
          {state.step === STEPS.PARTICIPANTS ? (
            <ParticipantInput
              onSubmit={submitInput}
              currentUserEmail={state.currentUser?.email}
              disabled={inputDisabled}
            />
          ) : (
            <ChatInput
              onSubmit={submitInput}
              onSkip={skipTimeRange}
              placeholder={inputPlaceholder}
              disabled={inputDisabled}
              showSkip={showSkip}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ── Auth screens ──────────────────────────────────────────────────────────────

function AppShell({ children }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: '#f8faff', padding: 24 }}>
      <div style={{ width: '100%', maxWidth: 480, background: '#fff', borderRadius: 20, boxShadow: '0 4px 32px rgba(0,0,0,0.12)', overflow: 'hidden' }}>
        <div style={{ background: 'linear-gradient(135deg, #ea580c 0%, #f97316 100%)', padding: '20px 24px', color: '#fff', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 40, height: 40, borderRadius: '50%', background: 'rgba(255,255,255,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18 }}>📅</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16 }}>Smart Meeting Scheduler</div>
            <div style={{ fontSize: 12, opacity: 0.85 }}>Powered by IT Customer Zero Team</div>
          </div>
        </div>
        <div style={{ padding: 32 }}>{children}</div>
      </div>
    </div>
  );
}

function LoadingScreen() {
  return (
    <AppShell>
      <div style={{ textAlign: 'center', color: '#64748b' }}>
        <div style={{ fontSize: 32, marginBottom: 12 }}>⏳</div>
        <div style={{ fontWeight: 600 }}>Loading…</div>
      </div>
    </AppShell>
  );
}

function OAuthScreen({ error, onConnect }) {
  return (
    <AppShell>
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 40, marginBottom: 16 }}>📅</div>
        <h2 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 700, color: '#1e293b' }}>Connect your Google Calendar</h2>
        <p style={{ color: '#64748b', marginBottom: 24, fontSize: 14 }}>
          Smart Meeting Scheduler needs access to your Google Calendar to find available times and schedule meetings on your behalf.
        </p>
        {error && (
          <div style={{ background: '#fef2f2', border: '1px solid #fca5a5', borderRadius: 8, padding: '10px 14px', marginBottom: 20, color: '#dc2626', fontSize: 13, textAlign: 'left' }}>
            <strong>Authorization error:</strong> {error}
          </div>
        )}
        <button
          onClick={() => onConnect()}
          style={{
            display: 'inline-block',
            background: 'linear-gradient(135deg, #ea580c 0%, #f97316 100%)',
            color: '#fff',
            padding: '12px 28px',
            borderRadius: 10,
            border: 'none',
            cursor: 'pointer',
            fontWeight: 700,
            fontSize: 15,
            boxShadow: '0 2px 8px rgba(234,88,12,0.3)',
          }}
        >
          Connect Google Account
        </button>
        <p style={{ color: '#94a3b8', fontSize: 12, marginTop: 16 }}>
          A popup will open for Google sign-in.
        </p>
      </div>
    </AppShell>
  );
}

function ErrorScreen({ detail }) {
  return (
    <AppShell>
      <div style={{ textAlign: 'center', color: '#64748b' }}>
        <div style={{ fontSize: 32, marginBottom: 12 }}>⚠️</div>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>Unable to connect</div>
        <p style={{ fontSize: 14 }}>Could not reach the Smart Meeting Scheduler service. Please try again later.</p>
        {detail && (
          <div style={{ background: '#f8faff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '10px 14px', marginTop: 12, fontSize: 12, color: '#64748b', textAlign: 'left', wordBreak: 'break-word' }}>
            {detail}
          </div>
        )}
        <button
          onClick={() => window.location.reload()}
          style={{ marginTop: 16, padding: '10px 24px', background: '#ea580c', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 600 }}
        >
          Retry
        </button>
      </div>
    </AppShell>
  );
}

// ── Step progress indicator ────────────────────────────────────────────────────

const STEP_LABELS = [
  { key: 'PARTICIPANTS', label: 'Participants' },
  { key: 'DURATION',     label: 'Duration' },
  { key: 'TIME_RANGE',   label: 'Date Range' },
  { key: 'EXTERNAL',     label: 'Meeting Type' },
  { key: 'SLOTS_SHOWN',  label: 'Time Slots' },
  { key: 'DONE',         label: 'Confirmed' },
];

const STEP_ORDER = ['PARTICIPANTS', 'DURATION', 'TIME_RANGE', 'CONFIRM_YEAR', 'EXTERNAL', 'SLOTS_SHOWN', 'CONFIRM_WHICH', 'DRAFT_EMAIL', 'DONE'];

function StepProgress({ step, STEPS }) {
  const currentIndex = STEP_ORDER.indexOf(step);

  return (
    <div
      style={{
        display: 'flex',
        gap: 0,
        padding: '10px 20px',
        background: '#fff',
        borderBottom: '1px solid #e2e8f0',
        overflowX: 'auto',
      }}
    >
      {STEP_LABELS.map((s, i) => {
        const stepIndex = STEP_ORDER.indexOf(s.key);
        const isDone = currentIndex > stepIndex;
        const isActive = currentIndex === stepIndex || (s.key === 'SLOTS_SHOWN' && (step === 'CONFIRM_WHICH' || step === 'DRAFT_EMAIL'));

        return (
          <React.Fragment key={s.key}>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', minWidth: 70 }}>
              <div
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: '50%',
                  background: isDone ? '#ea580c' : isActive ? '#f97316' : '#e2e8f0',
                  color: isDone || isActive ? '#fff' : '#94a3b8',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 11,
                  fontWeight: 700,
                  transition: 'all 0.3s',
                }}
              >
                {isDone ? '✓' : i + 1}
              </div>
              <span style={{ fontSize: 10, color: isActive ? '#ea580c' : '#94a3b8', marginTop: 3, whiteSpace: 'nowrap' }}>
                {s.label}
              </span>
            </div>
            {i < STEP_LABELS.length - 1 && (
              <div
                style={{
                  flex: 1,
                  height: 2,
                  background: isDone ? '#ea580c' : '#e2e8f0',
                  alignSelf: 'flex-start',
                  marginTop: 11,
                  transition: 'background 0.3s',
                  minWidth: 16,
                }}
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}
