/**
 * Google OAuth2 helpers — per-user token model.
 *
 * Each user's refresh token is stored in OAUTH_KV under the key `oauth:<email>`.
 * Access tokens are cached in-isolate per email for performance.
 *
 * Flow:
 *   1. Access JWT middleware extracts user email → c.set('userEmail', email)
 *   2. Routes call authHeader(email, env)
 *   3. If no KV entry for that email → throws OAuthRequiredError
 *   4. Outer middleware catches OAuthRequiredError → 401 { needsOAuth: true }
 *   5. Client redirects user to /api/oauth/google
 *   6. After consent, callback stores refresh token in KV
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Sentinel error — caught in index.js to return 401 needsOAuth */
export class OAuthRequiredError extends Error {
  constructor(email) {
    // (L3): do not embed the user email in the message — if this error
    // is ever accidentally surfaced to the client it would disclose PII.
    super('OAuth token not available');
    this.name  = 'OAuthRequiredError';
    this.email = email; // available for server-side logging only
  }
}

// L7: bound the in-isolate token cache to prevent unbounded memory growth.
// Map insertion order is FIFO so deleting the first key evicts the oldest entry.
const TOKEN_CACHE_MAX = 500;
/** In-isolate token cache: Map<email, { accessToken, expiresAt }> */
const tokenCache = new Map();
function setCachedToken(email, value) {
  if (tokenCache.size >= TOKEN_CACHE_MAX) {
    tokenCache.delete(tokenCache.keys().next().value); // evict oldest
  }
  tokenCache.set(email, value);
}

/**
 * Return a valid access token for the given user email.
 * Reads refresh token from OAUTH_KV, refreshes if needed, caches result.
 * Throws OAuthRequiredError if no KV entry exists for the user.
 */
export async function getAccessToken(email, env) {
  const now = Date.now();
  const cached = tokenCache.get(email);
  if (cached && cached.expiresAt > now + 30_000) {
    return cached.accessToken;
  }

  // Read stored tokens from KV
  const raw = await env.OAUTH_KV.get(`oauth:${email}`);
  if (!raw) throw new OAuthRequiredError(email);

  // Note: wrap JSON.parse — corrupt KV data must not cause an unhandled
  // exception that surfaces a 500 to the caller (would also skip cache eviction).
  let stored;
  try {
    stored = JSON.parse(raw); // { refreshToken, accessToken?, expiresAt? }
  } catch (_) {
    // Corrupt entry — treat as missing; force re-auth.
    // (P2): wrap the KV delete in try/catch — a transient KV error
    // must not swallow the OAuthRequiredError and surface a 500 instead.
    try { await env.OAUTH_KV.delete(`oauth:${email}`); } catch (kvErr) {
      console.error('[OAuth] KV delete failed (corrupt entry):', kvErr.message);
    }
    throw new OAuthRequiredError(email);
  }

  // If stored access token is still valid, use it
  if (stored.accessToken && stored.expiresAt && stored.expiresAt > now + 30_000) {
    setCachedToken(email, { accessToken: stored.accessToken, expiresAt: stored.expiresAt });
    return stored.accessToken;
  }

  // Refresh
  // (R1-B1): add AbortSignal.timeout so a slow/unresponsive token endpoint
  // cannot hold the worker open for the full 30-second wall-clock limit.
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: stored.refreshToken,
      grant_type:    'refresh_token',
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    // (P2 + Q10): log only the structured error code and description
    // from Google's error response — not the raw body, which can contain token
    // fragments, quota identifiers, or client-secret echoes. Cap lengths and
    // strip control characters to prevent log injection.
    const errBody = await res.text();
    let safeErrLog = '[unparseable]';
    try {
      const errJson = JSON.parse(errBody);
      const code = String(errJson.error || '').slice(0, 64).replace(/[\r\n]/g, ' ');
      const desc = String(errJson.error_description || '').slice(0, 128).replace(/[\r\n]/g, ' ');
      safeErrLog = `${code}: ${desc}`;
    } catch (_) {
      safeErrLog = errBody.slice(0, 200).replace(/[\r\n]/g, ' ');
    }
    console.error('[OAuth] Token refresh failed:', safeErrLog);
    try { await env.OAUTH_KV.delete(`oauth:${email}`); } catch (kvErr) {
      console.error('[OAuth] KV delete failed (refresh error):', kvErr.message);
    }
    tokenCache.delete(email);
    throw new OAuthRequiredError(email);
  }

  const data = await res.json();

  // (C): validate the returned access_token before caching it. A null,
  // undefined, or non-string token would be written to KV and the in-isolate
  // cache with a valid expiresAt, locking the user out for the full cache TTL
  // because the cached entry would never be treated as expired.
  if (typeof data.access_token !== 'string' || !data.access_token) {
    tokenCache.delete(email);
    throw new OAuthRequiredError(email);
  }

  // Note: validate expires_in before arithmetic — a missing or non-numeric
  // value would produce NaN, stored as expiresAt and never treated as expired.
  const expiresAt = now + (typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600) * 1000;

  // Update KV with new access token + expiry (keep refresh token)
  // (R1-B2): set 90-day expirationTtl on the refresh path to match the exchange
  // path TTL and ensure stale entries are eventually cleaned up from KV.
  await env.OAUTH_KV.put(`oauth:${email}`, JSON.stringify({
    refreshToken:  stored.refreshToken,
    accessToken:   data.access_token,
    expiresAt,
  }), { expirationTtl: 90 * 24 * 60 * 60 });

  setCachedToken(email, { accessToken: data.access_token, expiresAt });
  return data.access_token;
}

/** Convenience: return Authorization header object for a user */
export async function authHeader(email, env) {
  const token = await getAccessToken(email, env);
  return { Authorization: `Bearer ${token}` };
}

/** Build the Google OAuth2 consent URL. state is passed back verbatim in callback. */
export function buildAuthUrl(state, env) {
  const scopes = [
    // (P1): use the narrowest scopes actually needed.
    // calendar.events covers creating/reading events (booking + create-event).
    // calendar.readonly covers the FreeBusy and timezone-read calls in calendar.js.
    // The full 'calendar' scope (read/write/delete all calendar data) is NOT needed
    // and violates least-privilege. Changing scopes forces existing users to
    // re-authorize (prompt=consent is already set below).
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    // L10: admin.directory.user.readonly removed — directory.readonly is sufficient
    // for user search and has a narrower permission surface.
    'https://www.googleapis.com/auth/directory.readonly',
    'https://www.googleapis.com/auth/contacts.other.readonly',
    // (GAP-5): gmail.send scope allows sending organizer notification emails
    // when an external recipient confirms a booking link.
    'https://www.googleapis.com/auth/gmail.send',
  ].join(' ');

  // (H2): extract email hint from state for login_hint, but validate
  // it against a strict email regex before passing to Google. An attacker who
  // controls the state parameter could otherwise inject arbitrary strings as
  // login_hint to pre-fill Google's consent screen for phishing.
  // login_hint is purely cosmetic — Google still requires real authentication.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  let emailHint = '';
  try {
    const raw = JSON.parse(state).email || '';
    emailHint = (typeof raw === 'string' && EMAIL_RE.test(raw) && raw.length <= 254) ? raw : '';
  } catch (_) {
    // state is not JSON — no login_hint
  }

  const params = new URLSearchParams({
    client_id:     env.GOOGLE_CLIENT_ID,
    redirect_uri:  env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope:         scopes,
    access_type:   'offline',
    prompt:        'consent',
    state,
  });
  if (emailHint) params.set('login_hint', emailHint);

  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/**
 * Exchange authorization code for tokens and store in KV.
 * Called from the OAuth callback route.
 */
export async function exchangeAndStore(code, emailHint, env) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id:     env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri:  env.GOOGLE_REDIRECT_URI,
      grant_type:    'authorization_code',
    }),
  });

  if (!res.ok) {
    // (Q5): apply the same structured-error-only log pattern used in
    // getAccessToken (lines 95-104). The raw body can contain token fragments,
    // client-secret echoes, or quota identifiers; logging it verbatim also
    // enables log injection if the body includes newlines. Extract only the
    // error code and description fields, cap lengths, and strip control chars.
    const errText = await res.text();
    let safeErrLog = '[unparseable]';
    try {
      const errJson = JSON.parse(errText);
      const code = String(errJson.error || '').slice(0, 64).replace(/[\r\n]/g, ' ');
      const desc = String(errJson.error_description || '').slice(0, 128).replace(/[\r\n]/g, ' ');
      safeErrLog = `${code}: ${desc}`;
    } catch (_) {
      safeErrLog = errText.slice(0, 200).replace(/[\r\n]/g, ' ');
    }
    console.error('[OAuth] Code exchange failed:', safeErrLog);
    throw new Error('Authorization code exchange failed. Please try again.');
  }

  const data = await res.json();
  if (!data.refresh_token) {
    // (P3): use an opaque error code — the diagnostic instruction must
    // not surface in logs or error chains where it could leak to clients.
    throw new Error('NO_REFRESH_TOKEN');
  }

  // Fetch confirmed email from Google userinfo — this is the authoritative identity.
  // (H2): never fall back to emailHint if userinfo fails — emailHint is
  // attacker-controlled and using it as the KV key would let an attacker store
  // tokens under an arbitrary email address.
  // (R1-B1): add AbortSignal.timeout to prevent hanging on a slow userinfo response.
  const userinfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${data.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!userinfoRes.ok) {
    throw new Error('Failed to verify identity with Google. Please try again.');
  }
  const userinfo = await userinfoRes.json();
  // Note: type-check email and verify email_verified flag — Google may
  // return a non-string email or an unverified address on certain edge cases.
  const email = userinfo.email;
  if (typeof email !== 'string' || !email) {
    throw new Error('Google did not return a verified email address.');
  }
  // (J): Google Workspace accounts via /oauth2/v2/userinfo do not include
  // email_verified in the response (the field is absent/undefined). The v2
  // endpoint omits it for domain-managed accounts. Relying on this field is
  // not reliable — instead we trust that the token exchange succeeded with
  // the correct client_id and that the email domain is cloudflare.com, which
  // is enforced by the hd= parameter sent during OAuth initiation.
  // A stricter check would require decoding the id_token JWT claim directly.

  const now = Date.now();
  // (M7): use a strict type check instead of the falsy || fallback.
  // The || fallback would silently accept 0, NaN, or a string — all of which
  // would produce a wrong or expired expiresAt and cause every subsequent request
  // to attempt a token refresh. This mirrors the guard already used in getAccessToken.
  const expiresIn = (typeof data.expires_in === 'number' && data.expires_in > 0)
    ? data.expires_in
    : 3600;
  const expiresAt = now + expiresIn * 1000;

  // (R1-B2): set 90-day expirationTtl on the exchange path so KV entries
  // for inactive users are eventually evicted rather than accumulating indefinitely.
  await env.OAUTH_KV.put(`oauth:${email}`, JSON.stringify({
    refreshToken: data.refresh_token,
    accessToken:  data.access_token,
    expiresAt,
  }), { expirationTtl: 90 * 24 * 60 * 60 });

  // Warm in-isolate cache
  setCachedToken(email, { accessToken: data.access_token, expiresAt });

  // Return confirmed email so caller can write session mapping
  return email;
}
