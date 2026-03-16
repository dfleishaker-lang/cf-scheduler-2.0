import { Hono } from 'hono';
import { buildAuthUrl, exchangeAndStore } from '../googleAuth.js';

// (H7): JSON.stringify alone does not escape </script> in an inline
// script block. Replace "</" with "<\/" which is valid JS and safe in HTML.
function safeJson(value) {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

// (F1): add hardening headers to every HTML response from this route.
// The worker-side OAuth callback returns inline-<script> pages; without a CSP
// the browser will execute any injected script. We generate a per-request nonce
// and restrict script-src to that nonce only — identical to the _worker.js approach.
function secureHtml(nonce, body) {
  return new Response(body, {
    headers: {
      'Content-Type': 'text/html;charset=UTF-8',
      // (R1-A3): add object-src 'none' and base-uri 'self' to fully lock down the CSP —
      // object-src blocks plugin content (Flash/PDF embeds); base-uri prevents <base>
      // injection from redirecting relative URLs to an attacker-controlled origin.
      'Content-Security-Policy':
        `default-src 'none'; script-src 'nonce-${nonce}'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// (H6): validate CLIENT_URL before using it in inline scripts or redirects.
// Only https:// is permitted in production. http:// is restricted to localhost/127.0.0.1
// for local development only — allowing http:// unconditionally would let a misconfigured
// production CLIENT_URL transmit OAuth tokens over plaintext.
function validateClientUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('CLIENT_URL is not a valid URL');
  }
  if (u.protocol === 'https:') return raw;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return raw;
  throw new Error('CLIENT_URL must use https:// (http:// is only permitted for localhost)');
}

// (G): centralise the https-only production guard so all redirect paths
// (success, ?error=, and catch) enforce it consistently.  Previously only the
// success try-block had this check; the error and catch paths used CLIENT_URL
// without it, meaning a misconfigured http:// CLIENT_URL would silently redirect
// OAuth tokens over plaintext on those paths.
// Returns c.json 503 if the guard fires; returns null if the URL is acceptable.
function assertHttpsInProduction(rawClientUrl, env, c) {
  if (env.ENVIRONMENT !== 'development') {
    let parsedUrl;
    try { parsedUrl = new URL(rawClientUrl); } catch { return c.json({ error: 'Service misconfigured' }, 503); }
    if (parsedUrl.protocol !== 'https:') {
      console.error('[OAuth] CLIENT_URL must use https:// in production:', rawClientUrl);
      return c.json({ error: 'Service misconfigured' }, 503);
    }
  }
  return null; // acceptable
}

const auth = new Hono();

function getCookieValue(cookieHeader, name) {
  for (const part of (cookieHeader || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k.trim() === name) return v.join('=').trim();
  }
  return null;
}

/**
 * GET /api/oauth/google
 * Starts the Google OAuth flow.
 * Encodes the CF_AppSession cookie value into the OAuth state param so
 * the callback can write the session→email mapping after token exchange.
 * Also accepts ?email= if the client already knows the user's email.
 */
// CSRF nonce TTL — must survive the OAuth round-trip to Google and back
const NONCE_TTL_SECS = 300; // 5 minutes

auth.get('/google', async (c) => {
  // (L2): validate the ?email= hint — it is cosmetic only (login_hint)
  // but must be a plausible email address and length-capped before embedding in state.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const rawHint  = c.get('userEmail') || c.req.query('email') || '';
  const emailHint = (typeof rawHint === 'string' && EMAIL_RE.test(rawHint) && rawHint.length <= 254)
    ? rawHint : '';

  // (N5): validate the session cookie value before embedding it in state.
  // CF_AppSession is issued by Cloudflare Access as a hex string (e.g. 16 hex
  // chars); a strict UUID v4 regex was previously used here but rejects valid
  // Access-issued values. Accept any hex string 8-64 chars.
  const SESSION_ID_RE = /^[0-9a-f]{8,64}$/i;
  const rawSession = getCookieValue(c.req.header('cookie') || '', 'CF_AppSession') || '';
  const sessionId  = SESSION_ID_RE.test(rawSession) ? rawSession : '';

  // (Q1): generate a cryptographic CSRF nonce and store it in KV so the
  // callback can verify the round-trip was initiated by this server and not forged.
  // Without this, an attacker who can observe a victim's callback URL (e.g. via
  // Referer) and their sessionId could craft a state and replay the authorization
  // code to bind attacker tokens to the victim's session (OAuth CSRF / session fixation).
  const csrfNonce = crypto.randomUUID();
  await c.env.OAUTH_KV.put(`oauth_nonce:${csrfNonce}`, '1', { expirationTtl: NONCE_TTL_SECS });

  // Encode email hint, session ID, and CSRF nonce into state
  const state = JSON.stringify({ email: emailHint, sessionId, csrfNonce });
  const url = buildAuthUrl(state, c.env);
  return c.redirect(url);
});

/**
 * GET /api/oauth/callback
 * Google redirects here after consent. The `state` query param carries
 * the user email that was encoded into the auth URL.
 * After exchanging the code and storing tokens, redirect back to the client app.
 */
auth.get('/callback', async (c) => {
  const code  = c.req.query('code');
  const state = c.req.query('state');
  const error = c.req.query('error');

  if (error) {
    // (NEW-7): sanitize the raw ?error= param before logging — it is
    // attacker-controlled and an unsanitized value enables log injection.
    const ALLOWLISTED_ERRORS = new Set([
      'access_denied', 'server_error', 'temporarily_unavailable',
      'invalid_request', 'invalid_client', 'invalid_grant',
      'unauthorized_client', 'unsupported_response_type', 'invalid_scope',
    ]);
    const safeErrorForLog = ALLOWLISTED_ERRORS.has(error) ? error : '[non-allowlisted value]';
    console.error('[OAuth callback] Google returned error:', safeErrorForLog);

    // (NEW-1 + G): validate CLIENT_URL before redirecting and enforce
    // https:// in production on this error path (previously unguarded).
    const rawClientUrlErr = c.env.CLIENT_URL || '';
    try { validateClientUrl(rawClientUrlErr); } catch (_) {
      return c.redirect(`/?oauthError=${encodeURIComponent('Authorization was denied or cancelled.')}`);
    }
    const httpsErrCheck = assertHttpsInProduction(rawClientUrlErr, c.env, c);
    if (httpsErrCheck) return httpsErrCheck;
    return c.redirect(`${rawClientUrlErr}?oauthError=${encodeURIComponent('Authorization was denied or cancelled.')}`);
  }

  if (!code || !state) {
    return c.json({ error: 'Missing code or state parameter' }, 400);
  }

  // (F7): only accept JSON state — the "legacy plain-email" fallback
  // accepted a bare email string with no CSRF nonce, bypassing replay protection.
  // All current OAuth initiations produce JSON state; the legacy path serves no
  // purpose and creates an unauthenticated code-exchange vector.
  let email = '';
  let sessionId = null;
  let csrfNonce = null;
  try {
    const parsed = JSON.parse(state);
    email      = parsed.email     || '';
    sessionId  = parsed.sessionId || null;
    csrfNonce  = parsed.csrfNonce || null;
  } catch (_) {
    return c.json({ error: 'Invalid OAuth state. Please try again.' }, 400);
  }

  // (Q1): validate and consume the CSRF nonce — mirrors the identical
  // pattern in _worker.js. Reject if missing, malformed, expired, or already
  // consumed. get-then-delete is the same approach used by _worker.js; the small
  // KV eventual-consistency race window is a known limitation documented in prior
  // passes. A Durable Object would eliminate it but is not warranted here.
  // (Q4): use the same strict UUID v4 regex here as is used at nonce-
  // generation time (line 91, UUID_V4_RE). The previous looser pattern accepted
  // v1/v3/v5 UUIDs (different version nibble) and non-standard variants, creating
  // an inconsistency between what is stored and what is validated on callback.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!csrfNonce || !UUID_RE.test(csrfNonce)) {
    return c.json({ error: 'Invalid OAuth state. Please try again.' }, 400);
  }
  const storedNonce = await c.env.OAUTH_KV.get(`oauth_nonce:${csrfNonce}`);
  if (!storedNonce) {
    return c.json({ error: 'Invalid or expired OAuth state. Please try again.' }, 400);
  }
  // Consume — one-time use
  await c.env.OAUTH_KV.delete(`oauth_nonce:${csrfNonce}`);

  // Generate a per-response CSP nonce for the inline popup script (F1).
  const nonce = crypto.randomUUID().replace(/-/g, '');

  try {
    // (H6): validate CLIENT_URL before using it in inline scripts.
    // A misconfigured javascript:… or data:… URL would execute arbitrary code.
    const rawClientUrl = c.env.CLIENT_URL || '';
    validateClientUrl(rawClientUrl); // throws if invalid

    // (F3 + G): in production (non-development), CLIENT_URL must use
    // https://. Delegated to assertHttpsInProduction() which is now shared with
    // the error and catch paths so all three are consistently guarded.
    const httpsCheck = assertHttpsInProduction(rawClientUrl, c.env, c);
    if (httpsCheck) return httpsCheck;

    // Exchange code — fetches userinfo to confirm email
    const confirmedEmail = await exchangeAndStore(code, email, c.env);

    // Write session → { email, createdAt } mapping so future requests can identify
    // the user. createdAt enables the absolute 24h session lifetime check (M2).
    // (NEW-3): validate sessionId format before writing to KV. The value
    // comes from the OAuth state param (attacker-influenced). The read path in
    // index.js already enforces /^[a-f0-9-]{32,36}$/i; mirror that check here
    // so garbage keys can never be written (KV storage waste, key-space pollution).
    // (N5): accept any hex string 8-64 chars — matches Access-issued CF_AppSession.
    const SESSION_ID_RE_CB = /^[0-9a-f]{8,64}$/i;
    if (sessionId && SESSION_ID_RE_CB.test(sessionId)) {
      await c.env.OAUTH_KV.put(
        `session:${sessionId}`,
        JSON.stringify({ email: confirmedEmail, createdAt: Date.now() }),
        { expirationTtl: 28800 }
      );
    }

    // Return a small HTML page that sends postMessage to the opener (popup flow)
    // and closes itself. Falls back to redirect if not in a popup.
    // (H7): use safeJson() for all values interpolated into inline scripts
    // to prevent </script> injection. CLIENT_URL is validated above as a safe URL.
    // (N9): postMessage targetOrigin must be an origin (scheme+host), NOT
    // a full URL — browsers reject a URL-with-path as targetOrigin and silently
    // drop the message. Derive origin from the validated URL object.
    const clientOrigin = safeJson(new URL(rawClientUrl).origin);
    const clientUrl    = safeJson(rawClientUrl || '/');
    return secureHtml(nonce, `<!DOCTYPE html>
<html><body><script nonce="${nonce}">
  try {
    if (window.opener) {
      window.opener.postMessage('oauth_complete', ${clientOrigin});
      window.close();
    } else {
      window.location.href = ${clientUrl};
    }
  } catch(e) {
    window.location.href = ${clientUrl};
  }
<\/script><p>Authenticated! You can close this window.</p></body></html>`);
  } catch (err) {
    console.error('[OAuth callback] Error:', err.message);
    // Note: do not leak internal error details to client-side HTML/postMessage
    const safeError    = safeJson('Authentication failed. Please try again.');
    // (G): apply the same https-only guard on the catch path — a
    // misconfigured http:// CLIENT_URL must 503 here too, not silently redirect.
    // If validateClientUrl() throws (malformed URL), fall back to '/' which is a
    // relative path; the https check only applies when we have a validated URL.
    const rawClientUrlCatch = c.env.CLIENT_URL || '';
    let safeClientUrl = '/';
    let clientUrlValid = false;
    try { validateClientUrl(rawClientUrlCatch); safeClientUrl = rawClientUrlCatch; clientUrlValid = true; } catch (_) {}
    if (clientUrlValid) {
      const httpsErrCatch = assertHttpsInProduction(rawClientUrlCatch, c.env, c);
      if (httpsErrCatch) return httpsErrCatch;
    }
    // (N9): derive origin for postMessage targetOrigin — same fix as
    // success path above. Fall back to safeClientUrl ('/' or full URL) for clientUrl.
    const clientOrigin = safeJson(clientUrlValid ? new URL(rawClientUrlCatch).origin : '/');
    const clientUrl    = safeJson(safeClientUrl);
    return secureHtml(nonce, `<!DOCTYPE html>
<html><body><script nonce="${nonce}">
  try {
    if (window.opener) {
      // (R1-A2): include colon suffix so App.jsx's startsWith('oauth_error:') check matches
      window.opener.postMessage('oauth_error:authentication_failed', ${clientOrigin});
      window.close();
    } else {
      window.location.href = ${clientUrl} + '?oauthError=' + encodeURIComponent(${safeError});
    }
  } catch(e) {
    window.location.href = ${clientUrl};
  }
<\/script><p>Authentication error. Please close this window and try again.</p></body></html>`);
  }
});

export default auth;
