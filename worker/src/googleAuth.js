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
    super(`No OAuth token for ${email}`);
    this.name = 'OAuthRequiredError';
  }
}

/** In-isolate token cache: Map<email, { accessToken, expiresAt }> */
const tokenCache = new Map();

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

  const stored = JSON.parse(raw); // { refreshToken, accessToken?, expiresAt? }

  // If stored access token is still valid, use it
  if (stored.accessToken && stored.expiresAt && stored.expiresAt > now + 30_000) {
    tokenCache.set(email, { accessToken: stored.accessToken, expiresAt: stored.expiresAt });
    return stored.accessToken;
  }

  // Refresh
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: stored.refreshToken,
      grant_type:    'refresh_token',
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    // If refresh fails (e.g. token revoked), clear KV so user re-authorizes
    await env.OAUTH_KV.delete(`oauth:${email}`);
    tokenCache.delete(email);
    throw new OAuthRequiredError(email);
  }

  const data = await res.json();
  const expiresAt = now + data.expires_in * 1000;

  // Update KV with new access token + expiry (keep refresh token)
  await env.OAUTH_KV.put(`oauth:${email}`, JSON.stringify({
    refreshToken:  stored.refreshToken,
    accessToken:   data.access_token,
    expiresAt,
  }));

  tokenCache.set(email, { accessToken: data.access_token, expiresAt });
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
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/admin.directory.user.readonly',
    'https://www.googleapis.com/auth/directory.readonly',
    'https://www.googleapis.com/auth/contacts.other.readonly',
  ].join(' ');

  // Extract email hint from state for login_hint (state may be JSON or plain email)
  let emailHint = '';
  try { emailHint = JSON.parse(state).email || ''; } catch (_) { emailHint = state; }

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
    const err = await res.text();
    throw new Error(`Code exchange failed: ${err}`);
  }

  const data = await res.json();
  if (!data.refresh_token) {
    throw new Error('No refresh token returned — revoke app access at myaccount.google.com/permissions and re-authorize');
  }

  // Fetch confirmed email from Google userinfo
  const userinfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${data.access_token}` },
  });
  const userinfo = userinfoRes.ok ? await userinfoRes.json() : {};
  const email = userinfo.email || emailHint;

  const now = Date.now();
  const expiresAt = now + (data.expires_in || 3600) * 1000;

  await env.OAUTH_KV.put(`oauth:${email}`, JSON.stringify({
    refreshToken: data.refresh_token,
    accessToken:  data.access_token,
    expiresAt,
  }));

  // Warm in-isolate cache
  tokenCache.set(email, { accessToken: data.access_token, expiresAt });

  // Return confirmed email so caller can write session mapping
  return email;
}
