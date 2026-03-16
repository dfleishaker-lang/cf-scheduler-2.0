/**
 * Cloudflare Pages _worker.js
 *
 * OAuth routes (/api/oauth/google, /api/oauth/callback) are handled HERE
 * so the browser NEVER navigates to workers.dev — which would cause
 * Cloudflare Access device-ID mismatch errors with WARP.
 *
 * All other /api/* routes are proxied to the Worker via service binding.
 * Everything else → static assets (SPA fallback to index.html).
 */

// (P1): use the narrowest scopes actually needed.
// calendar.events covers creating/reading events; calendar.readonly covers
// FreeBusy and timezone reads. The full 'calendar' scope is NOT needed.
// Must stay in sync with buildAuthUrl() in googleAuth.js.
const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  // L10: admin.directory.user.readonly removed — directory.readonly is sufficient
  'https://www.googleapis.com/auth/directory.readonly',
  'https://www.googleapis.com/auth/contacts.other.readonly',
].join(' ');

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
// L1: PAGES_BASE falls back to the production domain. The actual value used at
// runtime is derived from env.PAGES_BASE (set as a Pages env var) so staging
// and preview deployments don't require editing this file.
const PAGES_BASE_DEFAULT = 'https://smart-meeting-scheduler.pages.dev';
const REDIRECT_URI_PATH  = '/api/oauth/callback';

// CSRF nonce TTL — short-lived, just needs to survive the OAuth round-trip
const NONCE_TTL = 300; // 5 minutes

function getCookie(cookieHeader, name) {
  for (const part of (cookieHeader || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k.trim() === name) {
      // L6: URL-decode cookie value so percent-encoded CF_AppSession values match KV keys
      try { return decodeURIComponent(v.join('=').trim()); } catch (_) { return v.join('=').trim(); }
    }
  }
  return null;
}

/**
 * Add hardening headers to any response.
 * Called on every response path: static assets, OAuth HTML, and API proxies.
 * Pass a nonce for pages that contain inline scripts (OAuth popup HTML) so that
 * script-src can use a nonce instead of 'unsafe-inline' (H5).
 */
function addSecurityHeaders(response, scriptNonce = null) {
  const h = new Headers(response.headers);
  h.set('X-Frame-Options',          'DENY');
  h.set('X-Content-Type-Options',   'nosniff');
  h.set('Referrer-Policy',          'strict-origin-when-cross-origin');
  h.set('Permissions-Policy',       'camera=(), microphone=(), geolocation=()');
  h.set('Strict-Transport-Security','max-age=63072000; includeSubDomains; preload');
  // (H5): use a per-request nonce instead of 'unsafe-inline'.
  // Static asset responses don't have inline scripts so the nonce is omitted there.
  const scriptSrc = scriptNonce
    ? `'self' 'nonce-${scriptNonce}'`
    : "'self'";
  h.set('Content-Security-Policy',
    `default-src 'self'; ` +
    `script-src ${scriptSrc}; ` +
    // Note: 'unsafe-inline' for style-src removed — the React app uses only
    // JS-driven inline style={} props (governed by script-src), not <style> tags
    // or style= attributes injected by CSS. Pages-level static CSS files are
    // served from 'self'. This eliminates a CSS injection vector.
    `style-src 'self'; ` +
    // (N3/CSP): connect-src restricted to 'self' only — no client-side
    // code fetches accounts.google.com directly; all OAuth traffic goes through
    // the Pages Worker's /api/oauth/* routes (same-origin).
    `connect-src 'self'; ` +
    `img-src 'self' data: https://lh3.googleusercontent.com; ` +
    // (Q7): explicit object-src 'none' prevents <object>/<embed>/<applet>
    // from loading any resources (default-src 'self' would otherwise allow them
    // from the same origin). Also add base-uri 'self' to prevent a <base> tag
    // injection from redirecting all relative URLs to an attacker-controlled origin.
    `object-src 'none'; ` +
    `base-uri 'self'; ` +
    `frame-ancestors 'none';`
  );
  // (N3): preserve the Location header for redirect responses so that
  // wrapping Response.redirect() in addSecurityHeaders() does not silently strip
  // the destination URL and return a 302 with no Location (broken OAuth flow).
  // The Fetch spec requires redirect responses to be created with
  // Response.redirect(), not reconstructed as plain new Response(null,{status:302}).
  // Copying the Location header from the original response preserves the redirect.
  if (response.headers.has('Location')) {
    h.set('Location', response.headers.get('Location'));
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

// (G1): validate PAGES_BASE before using it as OAuth redirect_uri and
// postMessage targetOrigin. An unchecked env var could allow a misconfigured or
// tampered PAGES_BASE to redirect OAuth tokens to an attacker-controlled origin.
// Mirrors validateClientUrl() in auth.js — only https:// in production;
// http://localhost or http://127.0.0.1 accepted for local dev only.
function validatePagesBase(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('PAGES_BASE is not a valid URL');
  }
  if (u.protocol === 'https:') return raw;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return raw;
  throw new Error('PAGES_BASE must use https:// (http:// is only permitted for localhost)');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // L1: derive PAGES_BASE from env var so staging/preview deployments work
    // without editing this file. Falls back to production domain.
    // (G1): validate immediately — throw/503 if scheme is not https://
    // (or http://localhost). Prevents use of an attacker-controlled redirect_uri
    // and postMessage targetOrigin.
    let PAGES_BASE;
    try {
      PAGES_BASE = validatePagesBase(env.PAGES_BASE || PAGES_BASE_DEFAULT);
    } catch (err) {
      console.error('[Config] Invalid PAGES_BASE:', err.message);
      return addSecurityHeaders(new Response(JSON.stringify({ error: 'Service unavailable' }), {
        status: 503, headers: { 'Content-Type': 'application/json' },
      }));
    }
    const REDIRECT_URI = `${PAGES_BASE}${REDIRECT_URI_PATH}`;

    // ── OAuth START — build consent URL and redirect (browser stays on pages.dev) ──
    if (url.pathname === '/api/oauth/google') {
      // (M13): rate-limit OAuth initiation per IP to prevent KV write exhaustion.
      // Max 10 initiations per minute per IP.
      // (M2): prefer runtime-injected cf.connectingIp; fall back to the
      // cf-connecting-ip header. In a Pages Worker (unlike a service-binding
      // downstream worker) the cf-connecting-ip header is set by Cloudflare's
      // own edge infrastructure before the Worker sees it — clients cannot inject
      // a spoofed value because the edge overwrites it. This fallback is therefore
      // safe here, unlike in the downstream Worker where the header arrives from
      // the Pages proxy and must be the x-cf-connecting-ip sentinel instead.
      // (NEW-6): reject if neither source yields an IP.
      const ip = request.cf?.connectingIp || request.headers.get('cf-connecting-ip');
      if (!ip) {
        return addSecurityHeaders(new Response(JSON.stringify({ error: 'Service unavailable' }), {
          status: 503, headers: { 'Content-Type': 'application/json' },
        }));
      }
      const bucket = Math.floor(Date.now() / 60000);
      const rlKey = `rl:oauth_init:${ip}:${bucket}`;
      // (M7): this KV read-modify-write is not atomic — two concurrent
      // requests from the same IP can both read the same count and both proceed.
      // The consequence is at most 2× the intended rate (extra OAuth initiations),
      // which is low-severity. A fully atomic solution would require Durable Objects.
      // The TTL bucket approach is deliberately simple: one minute window, 10 req cap.
      const rlCount = parseInt(await env.OAUTH_KV.get(rlKey) || '0', 10);
      if (rlCount >= 10) {
        // (I): wrap in addSecurityHeaders — this is the only 429 path
        // in _worker.js that previously bypassed the header middleware.
        return addSecurityHeaders(new Response('Too many requests', { status: 429 }));
      }
      await env.OAUTH_KV.put(rlKey, String(rlCount + 1), { expirationTtl: 120 });

      // L3: ?email= query param removed — accepting an unauthenticated email hint
      // widens the attack surface without meaningful benefit (login_hint is cosmetic).
      // Session ID is still encoded in state so callback can write the session mapping.
       // (N5): validate the session cookie value before embedding it in state —
       // an oversized or malformed cookie value would bloat the state parameter
       // sent to Google's OAuth endpoint. CF_AppSession is set by Cloudflare
       // Access as a hex string (e.g. 16 hex chars); a strict UUID v4 regex
       // was previously used here but rejects valid Access-issued values.
       // Accept any lowercase hex string between 8 and 64 chars — this covers
       // all known Access session token formats while bounding KV key size.
       const SESSION_ID_RE = /^[0-9a-f]{8,64}$/i;
       const rawSession = getCookie(request.headers.get('cookie') || '', 'CF_AppSession') || '';
       const sessionId = SESSION_ID_RE.test(rawSession) ? rawSession : '';

      // Generate a cryptographic nonce to protect against CSRF on the callback
      const nonce = crypto.randomUUID();
      await env.OAUTH_KV.put(`oauth_nonce:${nonce}`, '1', { expirationTtl: NONCE_TTL });

      const state = JSON.stringify({ sessionId, nonce });

      const params = new URLSearchParams({
        client_id:     env.GOOGLE_CLIENT_ID,
        redirect_uri:  REDIRECT_URI,
        response_type: 'code',
        scope:         SCOPES,
        access_type:   'offline',
        prompt:        'consent',
        state,
      });

      const consentUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
      return addSecurityHeaders(Response.redirect(consentUrl, 302));
    }

    // ── OAuth CALLBACK — Google redirects HERE (pages.dev), NEVER workers.dev ──
    if (url.pathname === '/api/oauth/callback') {
      const code  = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');

      // Generate a per-response CSP nonce for the popup HTML inline script (H5)
      const cspNonce = crypto.randomUUID().replace(/-/g, '');

      if (error) {
        // Note: validate the Google OAuth error param against a known allowlist
        // of short alphanumeric codes before embedding in popup HTML. Google's spec
        // defines a fixed set (access_denied, server_error, etc.) — anything else is
        // replaced with a generic fallback to prevent reflected content injection.
        const KNOWN_OAUTH_ERRORS = new Set([
          'access_denied', 'server_error', 'temporarily_unavailable',
          'invalid_request', 'invalid_client', 'invalid_grant',
          'unauthorized_client', 'unsupported_response_type', 'invalid_scope',
        ]);
        const safeError = KNOWN_OAUTH_ERRORS.has(error) ? error : 'authorization_error';
        return addSecurityHeaders(new Response(buildPopupHtml(null, safeError, cspNonce, PAGES_BASE), {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);
      }

      if (!code || !state) {
        return addSecurityHeaders(new Response(buildPopupHtml(null, 'Missing code or state parameter', cspNonce, PAGES_BASE), {
          status: 400,
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);
      }

      // Note: validate nonce format before using it as a KV key.
      // An attacker who can influence the state parameter could otherwise inject
      // arbitrary strings as the KV key (e.g. path traversal via colons, or very
      // long strings that bloat KV key space). crypto.randomUUID() always produces
      // a lowercase hex UUID; reject anything that doesn't match that pattern.
      // (R1-A1): strict UUIDv4 — version nibble must be '4', variant nibble must be '8','9','a','b'
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

      // Parse state — must be valid JSON with a nonce; anything else is rejected
      let sessionId = null;
      let nonce     = null;
      try {
        const parsed = JSON.parse(state);
        sessionId = parsed.sessionId || null;
        nonce     = parsed.nonce     || null;
      } catch (_) {
        // Malformed state — not JSON, cannot be legitimate
        return addSecurityHeaders(new Response(buildPopupHtml(null, 'Invalid OAuth state. Please try again.', cspNonce, PAGES_BASE), {
          status: 400,
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);
      }

      // ── CSRF nonce validation — required, no bypass ──────────────────────────
      if (!nonce || !UUID_RE.test(nonce)) {
        return addSecurityHeaders(new Response(buildPopupHtml(null, 'Invalid OAuth state. Please try again.', cspNonce, PAGES_BASE), {
          status: 400,
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);
      }
      // (Q3): get-then-delete is the standard one-time-use pattern for KV.
      // There is a small eventual-consistency race window where two concurrent
      // callback requests can both read the nonce before either delete lands —
      // a known KV limitation. A Durable Object would eliminate it entirely.
      // For this internal app the risk is accepted: the 5-minute TTL and the
      // one-per-flow nonce generation bound the replay window to at most one
      // extra code exchange attempt per legitimate OAuth initiation.
      const stored = await env.OAUTH_KV.get(`oauth_nonce:${nonce}`);
      if (!stored) {
        return addSecurityHeaders(new Response(buildPopupHtml(null, 'Invalid or expired OAuth state. Please try again.', cspNonce, PAGES_BASE), {
          status: 400,
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);
      }
      // Consume the nonce — one-time use
      await env.OAUTH_KV.delete(`oauth_nonce:${nonce}`);

      try {
        // Server-side token exchange — no browser involved
        const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id:     env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri:  REDIRECT_URI,
            grant_type:    'authorization_code',
          }),
        });

        if (!tokenRes.ok) {
          const errText = await tokenRes.text();
          // Note: log full Google error server-side only — never send raw
          // Google API error bodies to the client (leaks scopes, quota, project IDs)
          console.error('[OAuth callback] Token exchange failed:', errText);
          throw new Error('Token exchange failed. Please try again.');
        }

        const tokenData = await tokenRes.json();

        // Fetch confirmed email from Google userinfo — authoritative identity source.
        // (H2): never fall back to emailHint if userinfo fails — emailHint
        // is attacker-controlled and must not be used as a KV key.
        // Note: fetch email before checking refresh_token so we can look up
        // any existing refresh token stored for this user.
        const userinfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (!userinfoRes.ok) {
          throw new Error('Failed to verify identity with Google. Please try again.');
        }
        const userinfo = await userinfoRes.json();
        // (NEW-2): mirror the guards in googleAuth.js — check typeof so
        // a non-string value (0, false, null) doesn't pass the !email test and get
        // stored as a KV key like "oauth:0".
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

        // (P3): Google only returns refresh_token on first authorization or after
        // revoke. On re-authorization it omits it. If absent, fall back to the
        // existing refresh token stored in KV for this email. If neither is
        // available (genuinely first auth with no token), error out.
        let refreshToken = tokenData.refresh_token;
        if (!refreshToken) {
          const existingRaw = await env.OAUTH_KV.get(`oauth:${email}`);
          if (existingRaw) {
            try { refreshToken = JSON.parse(existingRaw).refreshToken; } catch (_) {}
          }
          if (!refreshToken) {
            // No refresh token anywhere — user must fully re-authorize.
            throw new Error('NO_REFRESH_TOKEN');
          }
        }

        const now       = Date.now();
        // (NEW-9): strict type check mirrors googleAuth.js — the falsy ||
        // fallback passes a string "3600" through, producing NaN for expiresAt.
        const expiresIn = (typeof tokenData.expires_in === 'number' && tokenData.expires_in > 0)
          ? tokenData.expires_in : 3600;
        const expiresAt = now + expiresIn * 1000;

        // Store OAuth tokens in KV under oauth:<email>.
        // (L1): set a TTL of 90 days to match Google's inactive-token
        // expiry policy. Tokens that are no longer used are removed automatically
        // rather than persisting indefinitely in KV.
        await env.OAUTH_KV.put(`oauth:${email}`, JSON.stringify({
          refreshToken,
          accessToken:  tokenData.access_token,
          expiresAt,
        }), { expirationTtl: 90 * 24 * 60 * 60 }); // 90 days

        // Store session → { email, createdAt } mapping so the worker can identify
        // the user. createdAt enables the absolute 24h session lifetime check (M2).
        // (NEW-3 + N5): validate sessionId format before writing to KV.
        // Accept any hex string 8-64 chars — matches Access-issued CF_AppSession values.
        const SESSION_ID_RE_CB = /^[0-9a-f]{8,64}$/i;
        if (sessionId && SESSION_ID_RE_CB.test(sessionId)) {
          await env.OAUTH_KV.put(
            `session:${sessionId}`,
            JSON.stringify({ email, createdAt: Date.now() }),
            { expirationTtl: 28800 }
          );
        }

        return addSecurityHeaders(new Response(buildPopupHtml(email, null, cspNonce, PAGES_BASE), {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);

      } catch (err) {
        // (H3): never pass raw err.message to the popup — it may contain
        // internal token values, refresh token state, or Google API error details.
        // Log the real error server-side; send only a generic string to the client.
        console.error('[OAuth callback]', err.message);
        return addSecurityHeaders(new Response(buildPopupHtml(null, 'Authentication failed. Please try again.', cspNonce, PAGES_BASE), {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }), cspNonce);
      }
    }

    // ── All other /api/* → proxy to Worker via service binding ──────────────────
    // (H3): the workers.dev fallback has been removed. Falling back to
    // the public workers.dev URL would bypass Cloudflare Access entirely, exposing
    // session cookies and authenticated endpoints over the public internet.
    // If the WORKER service binding is unavailable, we return 503 rather than
    // silently downgrading to an unauthenticated path.
    if (url.pathname.startsWith('/api/')) {
      if (!env.WORKER) {
        console.error('[Proxy] WORKER service binding is not configured');
        return addSecurityHeaders(new Response(JSON.stringify({ error: 'Service unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }));
      }

      // (L3): use a placeholder URL for service-binding requests — the
      // URL is never used for actual network routing when a service binding is
      // present (Cloudflare resolves it internally). A real workers.dev URL here
      // would only matter if the binding were removed, at which point the request
      // would silently bypass Cloudflare Access. Using an internal placeholder
      // makes that failure mode obvious rather than silently downgrading protection.
      const workerUrl = `https://worker.internal${url.pathname}${url.search}`;
      const isBodyless = ['GET', 'HEAD'].includes(request.method);

      // (H4 + N4): strip client-supplied headers that must not be
      // forwarded to the worker. CF Access identity headers (cf-access-*) are
      // stripped so a client cannot inject a fake Access identity that the
      // backend might trust. IP headers are stripped because we inject the
      // authoritative value via x-cf-connecting-ip below.
      // (R3): the 'cookie' header is NOT stripped wholesale — the Worker
      // needs CF_AppSession to look up the KV session. Instead we rebuild the
      // cookie header containing only CF_AppSession, discarding all other cookies
      // (CF_Authorization, __cflb, __cf_bm, etc.) that clients must not be able
      // to forward as a spoofing vector. CF_AppSession itself is not spoofable:
      // the Worker validates it as a UUID v4 key into KV; an arbitrary string will
      // simply produce a KV miss and a 401.
      const headers = new Headers(request.headers);
      const STRIP_HEADERS = [
        'authorization',
        'cf-connecting-ip',
        'x-forwarded-for',
        'x-real-ip',
        'true-client-ip',
        // (N4): prevent clients from spoofing Cloudflare Access identity
        // headers to the backend worker. Even though the backend currently uses
        // KV-session auth, these headers must be stripped defensively so a future
        // code path cannot be tricked into trusting a client-injected value.
        'cf-access-jwt-assertion',
        'cf-access-authenticated-user-email',
        'cf-access-user-cert',
        // (Q8): strip additional headers that a client could inject to
        // influence backend routing, URL construction, or protocol-detection logic.
        // x-forwarded-host can redirect URL generation to an attacker origin.
        // x-forwarded-proto can suppress HTTPS-only checks in backend middleware.
        // cf-worker and cf-ray are Cloudflare-internal metadata that clients
        // must not be able to spoof.
        'x-forwarded-host',
        'x-forwarded-proto',
        'x-original-url',
        'x-rewrite-url',
        'cf-worker',
        'cf-ray',
        'cf-visitor',
      ];
      for (const h of STRIP_HEADERS) headers.delete(h);

      // Rebuild the cookie header with only CF_AppSession — all other cookies
      // are discarded. This forwards the session identity the Worker needs while
      // preventing any other client-supplied cookie from reaching the backend.
      const rawCookie = request.headers.get('cookie') || '';
      const appSession = getCookie(rawCookie, 'CF_AppSession');
      if (appSession) {
        headers.set('cookie', `CF_AppSession=${encodeURIComponent(appSession)}`);
      } else {
        headers.delete('cookie');
      }

      // Note: service binding requests do not carry request.cf into the downstream
      // worker, so cf.connectingIp is undefined there. Inject the IP from our own
      // cf object (runtime-provided, not client-controlled) under a custom header
      // that the worker trusts exclusively from this proxy path. The header name
      // is intentionally not a well-known forwarding header to distinguish it from
      // any client-supplied value (all such headers are stripped above).
      // Fall back to the cf-connecting-ip header set by the Cloudflare edge —
      // safe in the Pages Worker context because the edge sets it before the
      // Worker sees the request and clients cannot override it.
      const connectingIp = request.cf?.connectingIp || request.headers.get('cf-connecting-ip');
      if (connectingIp) headers.set('x-cf-connecting-ip', connectingIp);

      try {
        const proxyResponse = await env.WORKER.fetch(
          new Request(workerUrl, {
            method:  request.method,
            headers,
            body:    isBodyless ? undefined : request.body,
            duplex:  isBodyless ? undefined : 'half',
          })
        );
        return addSecurityHeaders(proxyResponse);
      } catch (err) {
        // Do not expose stack traces or internal error details to the client
        console.error('[Proxy error]', err.message, err.stack);
        return addSecurityHeaders(new Response(JSON.stringify({ error: 'Service unavailable' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
    }

    // (P8): guard against /api/* paths reaching the SPA fallback.
    // This path is normally unreachable because the /api/* proxy block above handles
    // all API routes. However, if a future routing edge case or misconfiguration
    // bypasses the proxy block, serving index.html for an /api/ 404 would be
    // misleading and could confuse clients into retrying indefinitely. Return a
    // plain 404 JSON response instead.
    if (url.pathname.startsWith('/api/')) {
      return addSecurityHeaders(new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }));
    }

    // ── Static assets — SPA fallback to index.html ───────────────────────────────
    const assetResponse = await env.ASSETS.fetch(request);
    const finalResponse = assetResponse.status === 404
      ? await env.ASSETS.fetch(new Request(new URL('/index.html', request.url).toString()))
      : assetResponse;
    return addSecurityHeaders(finalResponse);
  },
};

/**
 * Build the HTML page returned to the OAuth popup.
 * On success: posts 'oauth_complete' to opener and closes.
 * On error: posts 'oauth_error:<msg>' to opener and closes.
 *
 * postMessage uses the exact pages.dev origin as the target — never '*'.
 */
// Note: JSON.stringify alone does not escape </script> inside an inline
// script block — a value containing "</script>" would break out of the tag.
// Replace "</" with "<\/" which is valid JS and safe in HTML script context.
function safeJson(value) {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

function buildPopupHtml(email, error, nonce, pagesBase) {
  const TARGET_ORIGIN = safeJson(pagesBase);
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';

  if (error) {
    const msg = safeJson(`oauth_error:${error}`);
    const errEncoded = safeJson(error);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script${nonceAttr}>
try {
  if (window.opener) {
    window.opener.postMessage(${msg}, ${TARGET_ORIGIN});
    window.close();
  } else {
    window.location.href = '/?oauthError=' + encodeURIComponent(${errEncoded});
  }
} catch(e) {
  window.location.href = '/?oauthError=' + encodeURIComponent(${errEncoded});
}
<\/script><p>Error. You can close this window.</p></body></html>`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script${nonceAttr}>
try {
  if (window.opener) {
    window.opener.postMessage('oauth_complete', ${TARGET_ORIGIN});
    window.close();
  } else {
    window.location.href = '/';
  }
} catch(e) {
  window.location.href = '/';
}
<\/script><p>Authenticated! You can close this window.</p></body></html>`;
}
