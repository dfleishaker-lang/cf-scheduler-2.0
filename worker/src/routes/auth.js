import { Hono } from 'hono';
import { buildAuthUrl, exchangeAndStore } from '../googleAuth.js';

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
auth.get('/google', async (c) => {
  const emailHint = c.get('userEmail') || c.req.query('email') || '';
  const sessionId = getCookieValue(c.req.header('cookie') || '', 'CF_AppSession') || '';

  // Encode both email hint and session ID into state so callback can use them
  const state = JSON.stringify({ email: emailHint, sessionId });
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
    return c.redirect(`${c.env.CLIENT_URL}?oauthError=${encodeURIComponent(error)}`);
  }

  if (!code || !state) {
    return c.json({ error: 'Missing code or state parameter' }, 400);
  }

  // Parse state — may be JSON {email, sessionId} or plain email (legacy)
  let email = state;
  let sessionId = null;
  try {
    const parsed = JSON.parse(state);
    email = parsed.email || '';
    sessionId = parsed.sessionId || null;
  } catch (_) {
    // legacy plain-email state
  }

  try {
    // Exchange code — fetches userinfo to confirm email
    const confirmedEmail = await exchangeAndStore(code, email, c.env);

    // Write session → email mapping so future requests can identify the user
    if (sessionId) {
      await c.env.OAUTH_KV.put(`session:${sessionId}`, confirmedEmail, { expirationTtl: 28800 });
    }

    // Return a small HTML page that sends postMessage to the opener (popup flow)
    // and closes itself. Falls back to redirect if not in a popup.
    return c.html(`<!DOCTYPE html>
<html><body><script>
  try {
    if (window.opener) {
      window.opener.postMessage('oauth_complete', '*');
      window.close();
    } else {
      window.location.href = ${JSON.stringify(c.env.CLIENT_URL || '/')};
    }
  } catch(e) {
    window.location.href = ${JSON.stringify(c.env.CLIENT_URL || '/')};
  }
</script><p>Authenticated! You can close this window.</p></body></html>`);
  } catch (err) {
    console.error('[OAuth callback] Error:', err.message);
    return c.html(`<!DOCTYPE html>
<html><body><script>
  try {
    if (window.opener) {
      window.opener.postMessage('oauth_error:${err.message.replace(/'/g, "\\'")}', '*');
      window.close();
    } else {
      window.location.href = ${JSON.stringify((c.env.CLIENT_URL || '/') + '?oauthError=' + encodeURIComponent(err.message))};
    }
  } catch(e) {
    window.location.href = ${JSON.stringify((c.env.CLIENT_URL || '/') + '?oauthError=' + encodeURIComponent(err.message))};
  }
</script><p>Error: ${err.message}</p></body></html>`);
  }
});

export default auth;
