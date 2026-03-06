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

const SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/admin.directory.user.readonly',
  'https://www.googleapis.com/auth/directory.readonly',
  'https://www.googleapis.com/auth/contacts.other.readonly',
].join(' ');

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PAGES_BASE       = 'https://smart-meeting-scheduler.pages.dev';
const REDIRECT_URI     = `${PAGES_BASE}/api/oauth/callback`;

// CSRF nonce TTL — short-lived, just needs to survive the OAuth round-trip
const NONCE_TTL = 300; // 5 minutes

function getCookie(cookieHeader, name) {
  for (const part of (cookieHeader || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k.trim() === name) return v.join('=').trim();
  }
  return null;
}

/**
 * Add security headers to any response.
 * Called on every response path: static assets, OAuth HTML, and API proxies.
 */
function addSecurityHeaders(response) {
  const h = new Headers(response.headers);
  h.set('X-Frame-Options',          'DENY');
  h.set('X-Content-Type-Options',   'nosniff');
  h.set('Referrer-Policy',          'strict-origin-when-cross-origin');
  h.set('Permissions-Policy',       'camera=(), microphone=(), geolocation=()');
  h.set('Strict-Transport-Security','max-age=63072000; includeSubDomains; preload');
  h.set('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "connect-src 'self' https://accounts.google.com; " +
    "img-src 'self' data: https://lh3.googleusercontent.com; " +
    "frame-ancestors 'none';"
  );
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ── OAuth START — build consent URL and redirect (browser stays on pages.dev) ──
    if (url.pathname === '/api/oauth/google') {
      const emailHint = url.searchParams.get('email') || '';
      const sessionId = getCookie(request.headers.get('cookie') || '', 'CF_AppSession') || '';

      // Generate a cryptographic nonce to protect against CSRF on the callback
      const nonce = crypto.randomUUID();
      await env.OAUTH_KV.put(`oauth_nonce:${nonce}`, '1', { expirationTtl: NONCE_TTL });

      const state = JSON.stringify({ email: emailHint, sessionId, nonce });

      const params = new URLSearchParams({
        client_id:     env.GOOGLE_CLIENT_ID,
        redirect_uri:  REDIRECT_URI,
        response_type: 'code',
        scope:         SCOPES,
        access_type:   'offline',
        prompt:        'consent',
        state,
      });
      if (emailHint) params.set('login_hint', emailHint);

      const consentUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
      return addSecurityHeaders(Response.redirect(consentUrl, 302));
    }

    // ── OAuth CALLBACK — Google redirects HERE (pages.dev), NEVER workers.dev ──
    if (url.pathname === '/api/oauth/callback') {
      const code  = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');

      if (error) {
        return addSecurityHeaders(new Response(buildPopupHtml(null, error), {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }));
      }

      if (!code || !state) {
        return addSecurityHeaders(new Response(buildPopupHtml(null, 'Missing code or state parameter'), {
          status: 400,
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }));
      }

      // Parse state
      let emailHint = '';
      let sessionId = null;
      let nonce     = null;
      try {
        const parsed = JSON.parse(state);
        emailHint = parsed.email   || '';
        sessionId = parsed.sessionId || null;
        nonce     = parsed.nonce   || null;
      } catch (_) {
        // Legacy plain-email state — no nonce available, allow but log
        emailHint = state;
        console.warn('[OAuth callback] Legacy state format — no CSRF nonce');
      }

      // ── CSRF nonce validation ────────────────────────────────────────────────
      if (nonce) {
        const stored = await env.OAUTH_KV.get(`oauth_nonce:${nonce}`);
        if (!stored) {
          return addSecurityHeaders(new Response(buildPopupHtml(null, 'Invalid or expired OAuth state. Please try again.'), {
            status: 400,
            headers: { 'Content-Type': 'text/html;charset=UTF-8' },
          }));
        }
        // Consume the nonce — one-time use
        await env.OAUTH_KV.delete(`oauth_nonce:${nonce}`);
      }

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
          throw new Error(`Token exchange failed: ${errText}`);
        }

        const tokenData = await tokenRes.json();
        if (!tokenData.refresh_token) {
          throw new Error('No refresh token — revoke app access at myaccount.google.com/permissions and re-authorize');
        }

        // Fetch confirmed email from userinfo
        const userinfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        const userinfo = userinfoRes.ok ? await userinfoRes.json() : {};
        const email = userinfo.email || emailHint;

        const now       = Date.now();
        const expiresAt = now + (tokenData.expires_in || 3600) * 1000;

        // Store OAuth tokens in KV under oauth:<email>
        await env.OAUTH_KV.put(`oauth:${email}`, JSON.stringify({
          refreshToken: tokenData.refresh_token,
          accessToken:  tokenData.access_token,
          expiresAt,
        }));

        // Store session → email mapping so the worker can identify the user
        if (sessionId) {
          await env.OAUTH_KV.put(`session:${sessionId}`, email, { expirationTtl: 28800 });
        }

        return addSecurityHeaders(new Response(buildPopupHtml(email, null), {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }));

      } catch (err) {
        console.error('[OAuth callback]', err.message);
        return addSecurityHeaders(new Response(buildPopupHtml(null, err.message), {
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        }));
      }
    }

    // ── All other /api/* → proxy to Worker via service binding ──────────────────
    if (url.pathname.startsWith('/api/')) {
      const workerUrl = `https://smart-meeting-scheduler.askit-infra-staging.workers.dev${url.pathname}${url.search}`;
      const isBodyless = ['GET', 'HEAD'].includes(request.method);

      const headers = new Headers(request.headers);

      try {
        let proxyResponse;
        if (env.WORKER) {
          proxyResponse = await env.WORKER.fetch(
            new Request(workerUrl, {
              method:  request.method,
              headers,
              body:    isBodyless ? undefined : request.body,
              duplex:  isBodyless ? undefined : 'half',
            })
          );
        } else {
          // Fallback: direct HTTP (slower, but works if binding unavailable)
          proxyResponse = await fetch(workerUrl, {
            method:  request.method,
            headers,
            body:    isBodyless ? undefined : request.body,
            duplex:  isBodyless ? undefined : 'half',
          });
        }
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
function buildPopupHtml(email, error) {
  const TARGET_ORIGIN = JSON.stringify(PAGES_BASE);

  if (error) {
    const msg = JSON.stringify(`oauth_error:${error}`);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>
try {
  if (window.opener) {
    window.opener.postMessage(${msg}, ${TARGET_ORIGIN});
    window.close();
  } else {
    window.location.href = '/?oauthError=' + encodeURIComponent(${JSON.stringify(error)});
  }
} catch(e) {
  window.location.href = '/?oauthError=' + encodeURIComponent(${JSON.stringify(error)});
}
</script><p>Error. You can close this window.</p></body></html>`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>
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
</script><p>Authenticated! You can close this window.</p></body></html>`;
}
