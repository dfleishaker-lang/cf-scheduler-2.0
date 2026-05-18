import React, { useEffect, useRef, useState } from 'react';
import ChatBubble from './components/ChatBubble';
import ChatInput from './components/ChatInput';
import ParticipantInput from './components/ParticipantInput';
import MessageActions from './components/MessageActions';
import TypingIndicator from './components/TypingIndicator';
import SlotPicker from './components/SlotPicker';
import { useChatFlow, ENABLE_EXTERNAL_PARTICIPANTS } from './hooks/useChatFlow';

// FIX (N13): define OAUTH_ERROR_MESSAGES once at module level so the URL-param
// path (useEffect on mount) and the postMessage path (onMessage handler) always
// use the same copy. Previously the object was duplicated in both places, so a
// future change to error copy or a new error code required two edits.
const OAUTH_ERROR_MESSAGES = {
  access_denied: 'You declined to grant calendar access. Please try again and allow access to continue.',
  invalid_grant: 'Your sign-in session has expired. Please try again.',
  'Authentication failed. Please try again.': 'Authentication failed. Please try again.',
};

// ── Simple hash-based router ──────────────────────────────────────────────────
// /book/<token>  → SlotPicker
// everything else → Chat
function useRoute() {
  const path = window.location.pathname;
  const match = path.match(/^\/book\/([a-f0-9]{64})$/);
  return match ? { page: 'book', token: match[1] } : { page: 'chat' };
}

// ── OAuth gate: check /api/me on mount ────────────────────────────────────────
function useAuthGate() {
  const [status, setStatus] = useState('loading'); // 'loading' | 'ok' | 'needs_oauth' | 'error'
  const [oauthError, setOauthError] = useState(null);

  // Note: errorDetail previously included data.error from server responses
  // and network error messages (err.message), leaking internal details to the UI.
  // The ErrorScreen now shows a generic message; detail is logged to console only.
  const checkMe = () =>
    fetch('/api/me')
      .then(async (res) => {
        if (res.ok) { setStatus('ok'); return; }
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 && data.error === 'oauth_required') {
          setStatus('needs_oauth');
        } else {
          console.error(`[Auth] /api/me failed: ${res.status} ${data.error || ''}`);
          setStatus('error');
        }
      })
      .catch((err) => { console.error('[Auth] Network error:', err.message); setStatus('error'); });

  // FIX (K): when startOAuth's popup is blocked, _worker.js falls back to a
  // full-page redirect to /api/oauth/google.  On return the callback writes
  // /?oauthError=… into the URL.  Without this effect the param is never read
  // and the user sees no error message on the popup-blocked path.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const rawError = params.get('oauthError');
    if (rawError) {
      const friendlyError = OAUTH_ERROR_MESSAGES[rawError]
        ?? 'Sign-in failed. Please try again or contact support if the problem persists.';
      setOauthError(friendlyError);
      setStatus('needs_oauth');
      // Remove the param from the URL so a page-reload doesn't re-show the error.
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []); // eslint-disable-line

  useEffect(() => { checkMe(); }, []); // eslint-disable-line

  // Open Google OAuth in a popup — keeps the parent page on pages.dev the whole
  // time so Cloudflare Access never sees a domain switch (no device ID mismatch).
  const startOAuth = () => {
    const popup = window.open('/api/oauth/google', 'google-oauth',
      'width=520,height=620,left=200,top=100,resizable=yes,scrollbars=yes');

    // If popup was blocked, fall back to full-page redirect.
    // L11: use replace() so the OAuth callback URL (which contains ?code=...)
    // is not added to the browser history stack.
    if (!popup || popup.closed) {
      window.location.replace('/api/oauth/google');
      return;
    }

    // (H5): capture window.location.origin at the moment the listener is
    // registered — this is the correct expected origin because the popup is opened
    // to /api/oauth/google which is same-origin, so its postMessage always comes
    // from this origin. Using a hardcoded string breaks preview deployments and
    // will silently fail if the domain ever changes. Capturing at registration
    // time (not message receipt) is safe: an attacker cannot change
    // window.location.origin between listener setup and message dispatch.
    const EXPECTED_ORIGIN = window.location.origin;

    let poll; // declared before onMessage so cleanup closure can reference it

    const cleanup = () => {
      clearInterval(poll);
      window.removeEventListener('message', onMessage);
    };

    const onMessage = (event) => {
      if (event.origin !== EXPECTED_ORIGIN) return;
      // (P9): verify event.source is the popup window we opened, not
      // any other same-origin frame or window (e.g. an injected iframe) that
      // could post 'oauth_complete' to trigger checkMe() without real auth.
      if (event.source !== popup) return;
      if (event.data === 'oauth_complete') {
        cleanup();
        popup?.close();
        setStatus('loading');
        checkMe();
      } else if (typeof event.data === 'string' && event.data.startsWith('oauth_error:')) {
        cleanup();
        popup?.close();
        // (L5): map raw OAuth error strings to user-friendly messages.
        // The raw string may contain internal details such as "No refresh token —
        // revoke app access…" or Google API error messages that should not be
        // shown verbatim to users. Log the raw value for debugging only.
        const rawError = event.data.replace('oauth_error:', '');
        // (Q11): sanitize rawError before logging — it is attacker-
        // controlled (comes from the popup postMessage payload). Strip newlines
        // to prevent log injection and cap length to bound memory use.
        console.warn('[OAuth] error from popup:', rawError.slice(0, 128).replace(/[\r\n]/g, ''));
        // Map known error tokens to friendly copy; fall back to a generic message.
        const friendlyError = OAUTH_ERROR_MESSAGES[rawError]
          ?? 'Sign-in failed. Please try again or contact support if the problem persists.';
        setOauthError(friendlyError);
        setStatus('needs_oauth');
      }
    };
    window.addEventListener('message', onMessage);

    // Fallback: poll for popup closure in case postMessage doesn't fire.
    // Note: store the interval ID so cleanup() always clears it, including
    // when the parent component unmounts while the popup is still open.
    poll = setInterval(() => {
      if (popup.closed) {
        cleanup();
        checkMe();
      }
    }, 500);

    // FIX (L): store cleanup in a ref so the component-level useEffect below can
    // call it on unmount.  Without this, if the component unmounts while the popup
    // is still open (e.g. navigation or HMR) the message listener and poll interval
    // both leak — the listener keeps firing on the detached window and the interval
    // keeps calling the stale checkMe closure.
    cleanupRef.current = cleanup;
    return cleanup;
  };

  // FIX (L): register a single cleanup effect so the active listener/interval
  // (if any) is always torn down when useAuthGate unmounts.
  const cleanupRef = useRef(null);
  useEffect(() => () => { cleanupRef.current?.(); }, []);

  return { status, oauthError, startOAuth };
}

export default function App() {
  const route = useRoute();
  const { status, oauthError, startOAuth } = useAuthGate();

  if (route.page === 'book') return <SlotPicker token={route.token} />;
  if (status === 'loading') return <LoadingScreen />;
  if (status === 'needs_oauth') return <OAuthScreen error={oauthError} onConnect={startOAuth} />;
  if (status === 'error') return <ErrorScreen />;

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
    state.step === STEPS.CONFIRM_WHICH ||
    state.step === STEPS.MEETING_SUBJECT ||
    state.step === STEPS.MEETING_DESCRIPTION ||
    state.step === STEPS.MEETING_ATTACHMENTS ||
    state.step === STEPS.RECIPIENT_EMAIL; // (GAP-4): collect recipient email
  // Only show the ChatInput skip link on the initial date range prompt, not
  // after a failed search (which shows its own Skip button via MessageActions)
  const showSkip = state.step === STEPS.TIME_RANGE && !state.form.nextWindowStart;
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

function ErrorScreen() {
  // Note: no server-provided detail is rendered — status codes and
  // data.error strings from /api/me are logged to console only, not shown here.
  return (
    <AppShell>
      <div style={{ textAlign: 'center', color: '#64748b' }}>
        <div style={{ fontSize: 32, marginBottom: 12 }}>⚠️</div>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>Unable to connect</div>
        <p style={{ fontSize: 14 }}>Could not reach the Smart Meeting Scheduler service. Please try again later.</p>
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
  { key: 'SLOTS_SHOWN',  label: 'Time Slots' },
  ...(ENABLE_EXTERNAL_PARTICIPANTS ? [{ key: 'EXTERNAL', label: 'Meeting Type' }] : []),
  { key: 'MEETING_SUBJECT', label: 'Details' },
  { key: 'DONE',         label: 'Confirmed' },
];

const STEP_ORDER = ['PARTICIPANTS', 'DURATION', 'TIME_RANGE', 'CONFIRM_YEAR', 'LOADING', 'SLOTS_SHOWN', 'EXTERNAL', 'CONFIRM_WHICH', 'MEETING_SUBJECT', 'MEETING_DESCRIPTION', 'MEETING_ATTACHMENTS', 'DRAFT_EMAIL', 'DONE'];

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
        const isActive = currentIndex === stepIndex || (s.key === 'SLOTS_SHOWN' && ((ENABLE_EXTERNAL_PARTICIPANTS && step === 'EXTERNAL') || step === 'CONFIRM_WHICH' || step === 'DRAFT_EMAIL'));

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
