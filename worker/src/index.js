import { Hono } from 'hono';
import { cors } from 'hono/cors';
import auth from './routes/auth.js';
import calendar from './routes/calendar.js';
import users from './routes/users.js';
import booking from './routes/booking.js';
import { authHeader, OAuthRequiredError } from './googleAuth.js';

const app = new Hono();

// ── CORS ──────────────────────────────────────────────────────────────────────
// Pin to the exact Pages origin and localhost dev server only.
// Wildcarding *.pages.dev would allow any other Cloudflare Pages project to
// make credentialed cross-origin requests to this worker.
const ALLOWED_ORIGINS = new Set([
  'https://smart-meeting-scheduler.pages.dev',
  'http://localhost:5173',
  'http://localhost:4173',
]);

app.use('*', cors({
  origin: (origin) => ALLOWED_ORIGINS.has(origin) ? origin : null,
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Cf-Access-Jwt-Assertion'],
}));

// ── Identity middleware ────────────────────────────────────────────────────────
// Cloudflare Access for Pages does not inject Cf-Access-Jwt-Assertion.
// Instead we use a KV-backed session map: CF_AppSession cookie → email.
// The mapping is written during /api/oauth/google (before Google redirect).
// Public routes skip this check entirely.
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;

  // Public paths — no identity needed
  if (
    path === '/health' ||
    path.startsWith('/book/') ||
    path === '/api/oauth/callback' ||
    path === '/api/oauth/google'
  ) {
    return next();
  }

  // 1. JWT header (direct worker calls / self-hosted Access apps)
  const jwt =
    c.req.header('Cf-Access-Jwt-Assertion') ||
    c.req.header('X-Access-Jwt');
  if (jwt) {
    try {
      const email = await verifyAccessJwt(jwt, c.env);
      c.set('userEmail', email);
      return next();
    } catch (err) {
      return c.json({ error: `Unauthorized: ${err.message}` }, 401);
    }
  }

  // 2. KV session lookup via CF_AppSession cookie (Pages proxy path)
  const sessionId = getCookieValue(c.req.header('cookie') || '', 'CF_AppSession');
  if (sessionId) {
    const email = await c.env.OAUTH_KV.get(`session:${sessionId}`);
    if (email) {
      c.set('userEmail', email);
      return next();
    }
  }

  // 3. Dev mode fallback — only allowed when ENVIRONMENT is explicitly "development"
  if (!c.env.CF_ACCESS_AUD && c.env.ENVIRONMENT === 'development') {
    c.set('userEmail', c.env.DEV_EMAIL || 'dev@example.com');
    return next();
  }

  // No identity found — tell client to start OAuth (which will create the mapping)
  return c.json({ error: 'oauth_required', authUrl: '/api/oauth/google' }, 401);
});

// ── OAuth guard middleware (all /api/* except /api/oauth/*) ───────────────────
// Catches OAuthRequiredError thrown deep in route handlers and converts it
// into a structured 401 that the client knows how to handle.
app.use('/api/*', async (c, next) => {
  try {
    await next();
  } catch (err) {
    if (err instanceof OAuthRequiredError) {
      return c.json({ error: 'oauth_required', authUrl: '/api/oauth/google' }, 401);
    }
    throw err;
  }
});

// ── Routes ────────────────────────────────────────────────────────────────────
app.route('/api/oauth',    auth);
app.route('/api/calendar', calendar);
app.route('/api/users',    users);
app.route('/api/booking',  booking);

/** GET /api/me — return the current user's profile (verifies Google OAuth too) */
app.get('/api/me', async (c) => {
  const email = c.get('userEmail');
  if (!email) return c.json({ error: 'Not authenticated' }, 401);

  try {
    const headers = await authHeader(email, c.env);
    const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers });
    if (!res.ok) return c.json({ error: 'Failed to fetch user info' }, 500);
    const data = await res.json();
    return c.json({ email: data.email, name: data.name, picture: data.picture });
  } catch (err) {
    if (err instanceof OAuthRequiredError) {
      return c.json({ error: 'oauth_required', authUrl: '/api/oauth/google' }, 401);
    }
    // SECURITY: never expose internal error details to clients
    return c.json({ error: 'Failed to fetch user info' }, 500);
  }
});

app.get('/health', (c) => c.json({ status: 'ok' }));

app.onError((err, c) => {
  console.error('Unhandled worker error:', err.message, err.stack);
  // SECURITY: never expose internal error details to clients
  return c.json({ error: 'Internal server error' }, 500);
});

export default app;

// ── Cloudflare Access JWT verification ───────────────────────────────────────

/**
 * Verify a Cloudflare Access JWT and return the user's email.
 * Fetches the public JWKS from the Access team domain, validates the
 * signature + audience claim, and extracts `email` from the payload.
 */
async function verifyAccessJwt(token, env) {
  if (!env.CF_ACCESS_AUD) {
    if (env.ENVIRONMENT !== 'development') {
      throw new Error('CF_ACCESS_AUD must be configured in non-development environments');
    }
    const payload = decodeJwtPayload(token);
    if (!payload?.email) throw new Error('No email in JWT payload');
    return payload.email;
  }

  // Decode header to get kid
  const [headerB64, payloadB64, sigB64] = token.split('.');
  if (!headerB64 || !payloadB64 || !sigB64) throw new Error('Malformed JWT');

  const header  = JSON.parse(atob(headerB64.replace(/-/g, '+').replace(/_/g, '/')));
  const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));

  // Validate audience
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.CF_ACCESS_AUD)) {
    throw new Error('JWT audience mismatch');
  }

  // Validate expiry
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) throw new Error('JWT expired');

  // Fetch JWKS and verify signature
  const certsUrl = `https://${env.CF_TEAM_DOMAIN || payload.iss?.replace('https://', '') || 'your-team.cloudflareaccess.com'}/cdn-cgi/access/certs`;
  const jwksRes = await fetch(certsUrl);
  if (!jwksRes.ok) throw new Error('Failed to fetch Access public keys');
  const jwks = await jwksRes.json();

  const jwk = jwks.keys?.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error(`No matching key for kid=${header.kid}`);

  const publicKey = await crypto.subtle.importKey(
    'jwk', jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['verify']
  );

  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBytes = Uint8Array.from(atob(sigB64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const dataBytes = new TextEncoder().encode(signingInput);

  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, sigBytes, dataBytes);
  if (!valid) throw new Error('JWT signature invalid');

  if (!payload.email) throw new Error('No email claim in JWT');
  return payload.email;
}

function decodeJwtPayload(token) {
  try {
    const payloadB64 = token.split('.')[1];
    return JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return null;
  }
}

function getCookieValue(cookieHeader, name) {
  for (const part of cookieHeader.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k.trim() === name) return v.join('=').trim();
  }
  return null;
}
