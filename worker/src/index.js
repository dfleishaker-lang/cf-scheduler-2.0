import { Hono } from 'hono';
import { cors } from 'hono/cors';
import auth from './routes/auth.js';
import calendar from './routes/calendar.js';
import users from './routes/users.js';
import booking from './routes/booking.js';
import { authHeader, OAuthRequiredError } from './googleAuth.js';

// Re-export the BookingLock Durable Object class so the Cloudflare runtime can
// instantiate it. This export must live in the worker's main module (index.js).
export { BookingLock } from './BookingLock.js';

const app = new Hono();

// L12: validate required secrets on every request rather than at module load
// (Workers don't have a startup hook; env is only available per-request).
// Fail fast with a clear error rather than surfacing a confusing downstream failure.
const REQUIRED_SECRETS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'CF_ACCESS_AUD', 'CF_TEAM_DOMAIN'];
app.use('*', async (c, next) => {
  if (c.env.ENVIRONMENT !== 'development') {
    for (const key of REQUIRED_SECRETS) {
      if (!c.env[key]) {
        console.error(`[Startup] Missing required secret: ${key}`);
        return c.json({ error: 'Service misconfigured' }, 503);
      }
    }
  }
  return next();
});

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
  // Note: X-Access-Jwt is intentionally omitted (M10)
}));

// ── Identity middleware ────────────────────────────────────────────────────────
// Cloudflare Access for Pages does not inject Cf-Access-Jwt-Assertion.
// Instead we use a KV-backed session map: CF_AppSession cookie → email.
// The mapping is written during /api/oauth/google (before Google redirect).
// Public routes skip this check entirely.
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;

  // (B): external recipients must be able to GET their booking details
  // and POST a confirmation without a Cloudflare Access session — they are not
  // Cloudflare employees.  Exempt only the token-specific sub-paths; the
  // POST /api/booking/ creation endpoint is NOT exempted (requires auth).
  const PUBLIC_BOOKING_RE = /^\/api\/booking\/[a-f0-9]{64}(\/confirm)?$/;

  // (P10): use a strict regex for the /book/ SPA route instead of
  // startsWith('/book/'). The unbounded startsWith would silently bypass auth
  // for any future route added under /book/ (e.g. /book/admin). The regex pins
  // the exempt path to exactly /book/<64-hex-char-token> — nothing else.
  const PUBLIC_BOOK_RE = /^\/book\/[a-f0-9]{64}$/;

  // Public paths — no identity needed
  if (
    path === '/health' ||
    PUBLIC_BOOK_RE.test(path) ||
    PUBLIC_BOOKING_RE.test(path) ||
    path === '/api/oauth/callback' ||
    path === '/api/oauth/google'
  ) {
    return next();
  }

  // 1. JWT header (direct worker calls / self-hosted Access apps)
  // (M10): only accept the standard Cf-Access-Jwt-Assertion header —
  // the X-Access-Jwt alias was an unnecessary alternative attack surface.
  const jwt = c.req.header('Cf-Access-Jwt-Assertion');
  if (jwt) {
    try {
      const email = await verifyAccessJwt(jwt, c.env);
      c.set('userEmail', email);
      return next();
    } catch (err) {
      // (F2): never include err.message in the response — it may contain
      // the kid value from the attacker-supplied JWT header, the expected issuer/
      // audience, or details about the JWKS fetch. Log server-side only.
      console.error('[Auth] JWT verification failed:', err.message);
      return c.json({ error: 'Unauthorized' }, 401);
    }
  }

  // 2. KV session lookup via CF_AppSession cookie (Pages proxy path)
  // (M7 + N5): validate session ID format before KV lookup. Use a
  // strict UUID v4 regex instead of the previous /^[a-f0-9-]{32,36}$/ which
  // accepted all-hyphens strings ("----...----") and non-UUID hex arrangements.
  // UUID v4 structure: 8-4-4-4-12 hex chars with version nibble 4 and variant 8/9/a/b.
  // CF_AppSession is issued by Cloudflare Access as a hex string (e.g. 16 hex
  // chars). A strict UUID v4 regex was previously used here but rejects valid
  // Access-issued values. Accept any hex string 8-64 chars.
  const SESSION_ID_RE = /^[0-9a-f]{8,64}$/i;
  const rawCookieHdr = c.req.header('cookie') || '';
  const sessionId = getCookieValue(rawCookieHdr, 'CF_AppSession');
  if (sessionId && SESSION_ID_RE.test(sessionId)) {
    const raw = await c.env.OAUTH_KV.get(`session:${sessionId}`);
    if (raw) {
      // (M2): sessions store { email, createdAt } so we can enforce an
      // absolute maximum lifetime of 24 hours regardless of activity. This ensures
      // stolen session cookies eventually expire even for active attackers.
      const SESSION_SLIDING_TTL  = 8 * 60 * 60;       // 8h inactivity window
      const SESSION_MAX_LIFETIME = 24 * 60 * 60 * 1000; // 24h absolute max (ms)
      // (Q2): email regex for session value validation.
      const SESSION_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      let email, createdAt;
      let sessionInvalid = false;
      try {
        const parsed = JSON.parse(raw);
        const candidate = parsed.email;
        // (Q2): validate the stored email before trusting it as the
        // authenticated identity. A malicious or corrupt KV record with a crafted
        // email value (e.g. containing control characters, injected headers, or an
        // arbitrary string) would otherwise flow unguarded into c.set('userEmail')
        // and be used for all downstream authorization decisions and API key lookups.
        if (typeof candidate !== 'string' || candidate.length > 254 || !SESSION_EMAIL_RE.test(candidate)) {
          sessionInvalid = true;
        } else {
          email = candidate;
        }
        // (P4): treat a missing or non-numeric createdAt the same as a
        // corrupt session. The previous `|| Date.now()` fallback reset the 24h
        // lifetime clock on every request for sessions missing this field, permanently
        // defeating the absolute session cap. Force re-auth instead.
        if (!sessionInvalid && typeof parsed.createdAt !== 'number') {
          sessionInvalid = true;
        } else if (!sessionInvalid) {
          createdAt = parsed.createdAt;
        }
      } catch {
        // (N6): legacy plain-email sessions (non-JSON raw value) must be
        // rejected immediately and force re-authentication.
        sessionInvalid = true;
      }
      // (Q13): consolidate KV delete into a single location. Previously
      // there were redundant delete calls inside the try/catch blocks and again in
      // the outer if(!email) guard, resulting in up to 3 delete operations for the
      // same key. Idempotent but wasteful and confusing. One delete, one place.
      if (sessionInvalid) {
        email = null;
        await c.env.OAUTH_KV.delete(`session:${sessionId}`);
      }
      if (!email) {
        // Corrupt or invalid entry — fall through to next auth method
      } else if (Date.now() - createdAt > SESSION_MAX_LIFETIME) {
        // Absolute session lifetime exceeded — force re-authentication
        await c.env.OAUTH_KV.delete(`session:${sessionId}`);
      } else {
        c.set('userEmail', email);
        // Refresh sliding TTL; preserve original createdAt for absolute expiry
        await c.env.OAUTH_KV.put(
          `session:${sessionId}`,
          JSON.stringify({ email, createdAt }),
          { expirationTtl: SESSION_SLIDING_TTL }
        );
        return next();
      }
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
    // (R1-B1): add AbortSignal.timeout so a slow userinfo response cannot hold the worker.
    const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return c.json({ error: 'Failed to fetch user info' }, 500);
    const data = await res.json();
    return c.json({ email: data.email, name: data.name, picture: data.picture });
  } catch (err) {
    if (err instanceof OAuthRequiredError) {
      return c.json({ error: 'oauth_required', authUrl: '/api/oauth/google' }, 401);
    }
    // Note: never expose internal error details to clients
    return c.json({ error: 'Failed to fetch user info' }, 500);
  }
});

app.get('/health', (c) => c.json({ status: 'ok' }));

app.onError((err, c) => {
  console.error('Unhandled worker error:', err.message, err.stack);
  // Note: never expose internal error details to clients
  return c.json({ error: 'Internal server error' }, 500);
});

export default app;

// ── Cloudflare Access JWT verification ───────────────────────────────────────

// In-isolate JWKS cache: kid → { key: CryptoKey, fetchedAt: number }.
// Keyed by team domain so a single isolate serving multiple environments
// stays correct. TTL of 10 minutes handles Access key rotation gracefully
// without locking users out indefinitely (H1).
const JWKS_CACHE_TTL_MS  = 10 * 60 * 1000; // 10 minutes
const JWKS_CACHE_MAX     = 50;              // (N12): cap to bound isolate memory
const jwksCache = new Map(); // `${teamDomain}:${kid}` → { key, fetchedAt }

/**
 * Verify a Cloudflare Access JWT and return the user's email.
 * The JWKS URL is constructed exclusively from the CF_TEAM_DOMAIN environment
 * variable — never from the untrusted JWT payload — to prevent JWKS spoofing.
 * Public keys are cached in-isolate to avoid a network round-trip per request.
 */
async function verifyAccessJwt(token, env) {
  // (C2): in development mode, skip JWT verification entirely and rely
  // on the dev-email fallback in the identity middleware (index.js:93) instead.
  // Never accept an unsigned JWT — even in dev — because CF_ACCESS_AUD being
  // absent in production (e.g. misconfiguration) would silently bypass auth.
  if (!env.CF_ACCESS_AUD) {
    throw new Error('CF_ACCESS_AUD must be configured');
  }

  // Note: CF_TEAM_DOMAIN must be explicitly configured — never fall back to
  // the JWT iss claim, which is attacker-controlled before signature verification.
  if (!env.CF_TEAM_DOMAIN) {
    throw new Error('CF_TEAM_DOMAIN must be configured');
  }

  // Decode header and payload — wrap in try/catch so malformed JWTs return 401
  // rather than an unhandled 500 (M3).
  const [headerB64, payloadB64, sigB64] = token.split('.');
  if (!headerB64 || !payloadB64 || !sigB64) throw new Error('Malformed JWT');

  let header, payload;
  try {
    header  = JSON.parse(atob(headerB64.replace(/-/g, '+').replace(/_/g, '/')));
    payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    throw new Error('Malformed JWT: invalid base64 or JSON');
  }

  // (R1-B3): validate header.alg before importing the key — importKey does not
  // reject wrong-algorithm JWTs; it will import the key as RS256 regardless of
  // what alg the JWT header claims. An attacker who can produce a valid RS256
  // signature but presents a JWT with alg:'none' or alg:'HS256' would pass
  // signature verification. Pinning to RS256 here prevents algorithm confusion.
  if (header.alg !== 'RS256') {
    throw new Error('JWT algorithm must be RS256');
  }

  // Validate audience
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.CF_ACCESS_AUD)) {
    throw new Error('JWT audience mismatch');
  }

  // (C3): validate issuer — pin to the expected Cloudflare Access team domain
  // so a JWT from a different Access account (even with matching aud) is rejected.
  const expectedIss = `https://${env.CF_TEAM_DOMAIN}`;
  if (payload.iss !== expectedIss) {
    throw new Error('JWT issuer mismatch');
  }

  // (C3): validate not-before (nbf) per RFC 7519 §4.1.5.
  // Allow 5s clock skew.
  const now = Math.floor(Date.now() / 1000);

  // (N8): use typeof guards instead of falsy checks — payload.exp === 0
  // is falsy so the old `payload.exp && ...` check would skip the expiry
  // validation entirely for a JWT with exp:0, accepting it as unexpired forever.
  // Same issue applies to nbf:0. Require exp to be present; treat absent nbf as
  // "no restriction" (RFC 7519 §4.1.5 makes nbf optional).
  if (typeof payload.exp !== 'number') throw new Error('JWT missing exp claim');
  if (payload.exp < now) throw new Error('JWT expired');
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number') throw new Error('JWT invalid nbf claim');
    if (payload.nbf > now + 5) throw new Error('JWT not yet valid');
  }

  // (N7): validate header.kid before use — it is attacker-controlled
  // (JWT header is decoded before signature verification). An unchecked kid:
  //   • with newlines enables log injection via the error message below
  //   • with extreme length causes a large Map key / large error string
  //   • with special chars is unexpected in any real Access JWKS
  // Enforce safe characters and a reasonable length cap up front.
  const kid = header.kid;
  if (typeof kid !== 'string' || kid.length === 0 || kid.length > 256 || !/^[a-zA-Z0-9_\-]+$/.test(kid)) {
    throw new Error('JWT header contains invalid or missing kid');
  }

  // Resolve public key — check isolate cache first, re-fetch if stale (H1: TTL).
  // A stale cache entry is refreshed after JWKS_CACHE_TTL_MS so that Cloudflare
  // Access key rotations are picked up within ~10 minutes rather than requiring
  // an isolate restart.
  const cacheKey = `${env.CF_TEAM_DOMAIN}:${kid}`;
  const cached = jwksCache.get(cacheKey);
  let publicKey = (cached && Date.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS)
    ? cached.key
    : null;

  if (!publicKey) {
    // Note: URL built from CF_TEAM_DOMAIN env var only, never from payload.iss
    // (Q6): add a hard 5-second timeout so a slow or unresponsive JWKS
    // endpoint cannot hang the worker for the full 30-second wall-clock limit.
    // Without a timeout, every request that misses the JWKS cache holds the worker
    // open until the runtime kills it — enabling a DoS via cache-busting attacks
    // combined with a degraded JWKS endpoint.
    const certsUrl = `https://${env.CF_TEAM_DOMAIN}/cdn-cgi/access/certs`;
    const jwksRes = await fetch(certsUrl, { signal: AbortSignal.timeout(5000) });
    if (!jwksRes.ok) throw new Error('Failed to fetch Access public keys');

    // (R1-B4): guard against oversized JWKS responses before parsing.
    // An unbounded json() parse on a 10 MB response would consume worker memory.
    const jwksContentLength = parseInt(jwksRes.headers.get('content-length') || '0', 10);
    if (jwksContentLength > 65536) throw new Error('JWKS response too large');
    const jwks = await jwksRes.json();

    // (R1-B5): guard against null or non-array jwks.keys — both would cause
    // find() to throw a TypeError rather than returning undefined.
    if (!jwks || !Array.isArray(jwks.keys)) throw new Error('JWKS response malformed');

    const jwk = jwks.keys.find((k) => k.kid === kid);
    if (!jwk) throw new Error(`No matching key for kid=${kid}`);

    // (R1-B6): import the key BEFORE evicting the cache entry so that a failed
    // importKey (e.g. unsupported JWK) does not shrink the cache or store a bad key.
    const importedKey = await crypto.subtle.importKey(
      'jwk', jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false, ['verify']
    );
    // (N12): evict oldest entry if at capacity (FIFO — Map preserves
    // insertion order). Mirrors TOKEN_CACHE_MAX pattern in googleAuth.js.
    if (jwksCache.size >= JWKS_CACHE_MAX) {
      jwksCache.delete(jwksCache.keys().next().value);
    }
    publicKey = importedKey;
    jwksCache.set(cacheKey, { key: publicKey, fetchedAt: Date.now() });
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBytes = Uint8Array.from(atob(sigB64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const dataBytes = new TextEncoder().encode(signingInput);

  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, sigBytes, dataBytes);
  if (!valid) throw new Error('JWT signature invalid');

  // (H12): explicit typeof check — a JWT with a non-string email
  // claim (e.g. {"email": 0}) would pass the falsy !payload.email test and
  // set userEmail to a number, which becomes a Map key of type number in
  // frequentCacheMap and could cause unexpected cache behaviour.
  if (typeof payload.email !== 'string' || !payload.email) {
    throw new Error('No valid email claim in JWT');
  }
  return payload.email;
}

// Note: decodeJwtPayload (unverified JWT decoder) removed — it was dead code
// but its presence in an auth-critical file created a latent risk that a future
// developer would call it thinking it was the verified decoder. All JWT claim
// extraction goes through verifyAccessJwt() which validates the signature first.

function getCookieValue(cookieHeader, name) {
  for (const part of cookieHeader.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k.trim() === name) {
      // L6: URL-decode the cookie value so percent-encoded CF_AppSession values
      // (e.g. from some browsers/proxies) are correctly matched against KV keys.
      try { return decodeURIComponent(v.join('=').trim()); } catch (_) { return v.join('=').trim(); }
    }
  }
  return null;
}
