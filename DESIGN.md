# Smart Meeting Scheduler — Design Document

**Version:** 1.1  
**Date:** March 2026  
**Author:** IT Customer Zero Team  
**Status:** In Review

---

## 1. Overview

Smart Meeting Scheduler is an internal Cloudflare tool that automates multi-attendee meeting scheduling through a conversational chat interface. It integrates with Google Calendar to find mutual availability across participants, respects each participant's local working hours and Out of Office status, and books calendar events on the organizer's behalf.

The application is deployed entirely on Cloudflare's own infrastructure as a **Customer Zero** demonstration of Cloudflare Workers, Pages, KV, and Access.

**Production URL:** https://smart-meeting-scheduler.pages.dev  
**Access Policy:** Restricted to `@cloudflare.com` email addresses via Cloudflare Access (MyIdentity SSO)

---

## 2. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│                         End User (Browser)                          │
│                    Cloudflare WARP device required                  │
└────────────────────────────┬────────────────────────────────────────┘
                             │ HTTPS
                             ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    Cloudflare Access (MyIdentity)                   │
│           Policy: allow @cloudflare.com emails only                 ��
│           Issues CF_Authorization + CF_AppSession cookies           │
└────────────────────────────┬────────────────────────────────────────┘
                             │ Authenticated request
                             ▼
┌─────────────────────────────────────────────────────────────────────┐
│              Cloudflare Pages (smart-meeting-scheduler)             │
│                     pages.dev — Static SPA + _worker.js             │
│                                                                     │
│  _worker.js handles:                                                │
│  ├── GET  /api/oauth/google    → Build Google consent URL,          │
│  │                               redirect browser to Google         │
│  ├── GET  /api/oauth/callback  → Server-side token exchange,        │
│  │                               write tokens + session to KV       │
│  ├── /api/*                   → Proxy to Worker (service binding)   │
│  └── /*                       → Serve static React SPA assets       │
└──────────┬──────────────────────────────┬───────────────────────────┘
           │ Service Binding              │ KV (OAUTH_KV)
           │ (internal, no TLS hop)       │
           ▼                             ▼
┌──────────────────────────┐   ┌────────────────────────────────────┐
│   Cloudflare Worker      │   │        Cloudflare KV               │
│  (Hono API — workers.dev)│   ���                                    │
│                          │   │  oauth:<email>                     │
│  Middleware:             │   │    → { refreshToken, accessToken,  │
│  ├── CORS                │   │        expiresAt }                 │
│  ├── Session identity    │◄──│                                    │
│  │   (KV session lookup) │   │  session:<CF_AppSession>           │
│  └── OAuth guard         │   │    → email  (TTL: 8 hours)         │
│                          │   └────────────────────────────────────┘
│  Routes:                 │
│  ├── GET  /api/me        │
│  ├── POST /api/calendar/ │
│  │   available-slots     │
│  ├── POST /api/calendar/ │
│  │   create-event        │
│  ├── GET  /api/users/    │
│  │   search              │
│  ├── GET  /api/users/    │
│  │   frequent            │
│  ├── POST /api/booking   │
│  └── GET  /api/booking/  │
│      :token              │
└──────────┬───────────────┘
           │ HTTPS (Google APIs)
           ▼
┌─────────────────────────────────────────────────────────────────────┐
│                         Google APIs                                 │
│  ���── OAuth2 Token Endpoint  (token exchange + refresh)              │
│  ├── Calendar FreeBusy API  (availability check)                    │
│  ├── Calendar Events API    (create event, fetch OOO events)        │
│  ├── People API             (directory search, frequent contacts)   │
│  └── Userinfo API           (confirm authenticated email)           │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 3. Components

### 3.1 Frontend — Cloudflare Pages

| Property | Value |
|----------|-------|
| Framework | React 18 + Vite |
| Hosting | Cloudflare Pages |
| URL | https://smart-meeting-scheduler.pages.dev |
| Auth boundary | Cloudflare Access (SSO gate before any content is served) |

The frontend is a single-page React application. It renders a step-by-step chat interface that guides the organizer through collecting participants, duration, date range, and meeting type before searching for available slots.

The `_worker.js` file (a Cloudflare Pages Function) runs at the edge and acts as a smart router:
- Handles the Google OAuth flow entirely server-side (see Section 5)
- Proxies all other API requests to the Worker via a service binding
- Serves static assets with SPA fallback

### 3.2 API �� Cloudflare Worker

| Property | Value |
|----------|-------|
| Runtime | Cloudflare Workers |
| Framework | Hono |
| URL | smart-meeting-scheduler.askit-infra-staging.workers.dev |
| Access | Internal only — not directly reachable by users |

The Worker handles all business logic. It is not directly exposed to users — all traffic arrives via the Pages service binding. It uses a session-based identity system (see Section 5.2) to identify the current user on every request.

### 3.3 Storage — Cloudflare KV (OAUTH_KV)

Two key namespaces are used within a single KV namespace:

| Key pattern | Value | TTL |
|-------------|-------|-----|
| `oauth:<email>` | `{ refreshToken, accessToken, expiresAt }` | None (persistent) |
| `session:<CF_AppSession>` | `email string` | 8 hours |
| `<booking-token>` (unconfirmed) | booking record `{ slots, participants, … confirmed: false }` | 7 days |
| `<booking-token>` (confirmed) | booking record `{ …, confirmed: true, confirmedSlot }` | 1 hour |

Rate-limiting counters (`rl:<action>:<ip>:<window>`) are also written to `BOOKINGS_KV` with a 2-minute TTL to enforce per-IP request limits on public endpoints.

No calendar data, no meeting content, and no PII beyond email addresses are stored in KV. Tokens are stored only to avoid requiring users to re-authorize on every visit.

---

## 4. Data Flow

### 4.1 First Visit (OAuth required)

```
1. User navigates to pages.dev
2. Cloudflare Access intercepts → redirects to MyIdentity SSO
3. User authenticates → Access sets CF_AppSession + CF_Authorization cookies
4. Browser loads React SPA
5. React calls GET /api/me
6. Pages _worker.js proxies to Worker
7. Worker reads CF_AppSession cookie → queries KV for session:<id>
8. KV miss → Worker returns 401 { error: "oauth_required" }
9. React shows "Connect Google Account" button
10. User clicks → popup opens to /api/oauth/google (still on pages.dev)
11. Pages _worker.js reads CF_AppSession, generates a one-time CSRF nonce (UUID),
    stores nonce in OAUTH_KV (5-min TTL), builds Google consent URL with
    state={sessionId, nonce}
12. Browser redirects to accounts.google.com (popup)
13. User grants consent
14. Google redirects popup to pages.dev/api/oauth/callback?code=...&state=...
15. Pages _worker.js verifies CSRF nonce: looks up oauth_nonce:<nonce> in KV,
    rejects with 400 if missing or expired, then deletes it (one-time use)
16. Pages _worker.js exchanges code for tokens (server-side fetch to Google)
17. Pages _worker.js fetches userinfo to confirm email
18. Pages _worker.js writes oauth:<email> → tokens to KV
19. Pages _worker.js writes session:<sessionId> → email to KV (TTL 8h)
20. Popup sends postMessage("oauth_complete", "https://smart-meeting-scheduler.pages.dev")
    to parent window and closes (target origin pinned — not "*")
21. React message handler validates event.origin before acting
22. React calls GET /api/me again → succeeds → chat UI loads
```

### 4.2 Returning Visit (session active)

```
1. User navigates to pages.dev
2. Cloudflare Access validates CF_Authorization cookie → passes
3. React SPA loads, calls GET /api/me
4. Worker reads CF_AppSession → finds session:<id> in KV → gets email
5. Worker calls Google userinfo with stored access token
6. If access token expired → Worker uses refresh token to get new one → updates KV
7. /api/me returns { email, name, picture }
8. Chat UI loads immediately — no OAuth prompt
```

### 4.3 Scheduling Flow

```
1. Organizer enters participants (typeahead search via Google People API)
2. Organizer enters duration (e.g. "1h")
3. Organizer enters optional date range
4. Organizer selects Internal / External participants
5. Worker fetches each participant's calendar timezone from Google Calendar API
6. Worker calls Google FreeBusy API with calendarExpansionMax:50
7. Worker fetches outOfOffice events for each participant via Calendar Events API
8. Worker generates 30-min candidate slots (9 AM–5 PM in every participant's timezone)
9. Worker filters out busy/OOO slots → returns up to 10 available slots
10a. Internal: Organizer picks a slot → Worker creates Google Calendar event with Meet link
10b. External: Worker generates a booking token stored in KV → organizer shares link
     → External recipient picks a slot → Worker creates event and invites all parties
```

---

## 5. Security Design

### 5.1 Authentication ��� Cloudflare Access

All traffic to `pages.dev` is gated by Cloudflare Access before any content is served. The Access policy restricts access to `@cloudflare.com` email addresses authenticated via MyIdentity (Cloudflare's SSO provider).

Access issues two cookies on successful authentication:
- **`CF_Authorization`** — signed JWT containing identity claims
- **`CF_AppSession`** — opaque session identifier used for KV session mapping

The Worker cannot read `CF_Authorization` directly when requests arrive via the Pages service binding (Cloudflare strips the header on internal hops). Instead, the Worker uses the `CF_AppSession` cookie as a KV lookup key to retrieve the authenticated email.

### 5.2 Session Identity

The session-to-email mapping is written during the OAuth callback:

```
CF_AppSession value  →  KV key: session:<value>  →  KV value: user@cloudflare.com
```

This mapping expires after 8 hours, matching the Cloudflare Access session lifetime. On expiry, the user must re-authenticate via Access (which re-issues `CF_AppSession`) and re-authorize Google Calendar.

**No JWT validation is bypassed.** The session mapping is only written after:
1. Cloudflare Access has already authenticated the user (required to reach `pages.dev`)
2. Google OAuth has confirmed the user's email via the userinfo endpoint

### 5.3 Google OAuth Token Storage

| Concern | Mitigation |
|---------|-----------|
| Tokens stored in KV | KV is server-side only — never exposed to the browser |
| Refresh token compromise | Tokens are scoped to the minimum required permissions (see Section 5.4). Revocation invalidates the stored token and triggers re-auth on next request. |
| Token rotation | Access tokens are cached in-isolate and refreshed automatically when expired |
| Secret storage | `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are stored as Cloudflare encrypted secrets — never in source code or environment files |

### 5.4 Google OAuth Scopes

The application requests the following OAuth scopes:

| Scope | Purpose |
|-------|---------|
| `calendar` | Read/write access to create events and check availability |
| `calendar.events` | Create and read calendar events |
| `userinfo.email` | Confirm the authenticated user's email |
| `userinfo.profile` | Display user's name in the UI |
| `admin.directory.user.readonly` | Search Workspace directory for participant lookup |
| `directory.readonly` | Read directory for participant autocomplete |
| `contacts.other.readonly` | Suggest frequent contacts from past meetings |

### 5.5 CORS Policy

The Worker restricts CORS to an exact allowlist of origins:

| Origin | Purpose |
|--------|---------|
| `https://smart-meeting-scheduler.pages.dev` | Production frontend |
| `http://localhost:5173` | Vite dev server |
| `http://localhost:4173` | Vite preview server |

All other origins — including other `*.pages.dev` projects that an attacker could control — receive a `null` CORS response and are blocked. Wildcarding `*.pages.dev` was deliberately avoided because Cloudflare Pages allows any user to deploy to that subdomain.

### 5.6 WARP Compatibility

Cloudflare Access embeds a `device_id` from WARP into the `CF_Authorization` JWT. If the OAuth callback URL had been on `workers.dev`, Access would see a cross-domain redirect during the OAuth popup flow and reject the session with a device ID mismatch error.

This is avoided by handling the OAuth callback entirely within `pages.dev/_worker.js`. The browser (and popup) never navigate to `workers.dev` �� all token exchange is done via server-side fetches. The WARP session is never interrupted.

### 5.7 Public Routes

The following routes are intentionally unauthenticated:

| Route | Reason |
|-------|--------|
| `GET /api/oauth/google` | Must be reachable before Google OAuth begins |
| `GET /api/oauth/callback` | Google redirects here; Access cannot intercept mid-flow |
| `GET /api/booking/:token` | External participants access this without a Cloudflare account |
| `GET /health` | Infrastructure health checks |

No debug or diagnostic endpoints are exposed in production.

The booking token route (`/book/:token`) only exposes the list of proposed time slots — no calendar data, no internal email addresses beyond what the organizer chose to share.

### 5.8 Security Headers

Every response served by `_worker.js` — including static assets, OAuth HTML pages, and proxied API responses — carries the following headers:

| Header | Value | Purpose |
|--------|-------|---------|
| `X-Frame-Options` | `DENY` | Prevents clickjacking via iframe embedding |
| `X-Content-Type-Options` | `nosniff` | Prevents MIME-type sniffing attacks |
| `Strict-Transport-Security` | `max-age=63072000; includeSubDomains; preload` | Enforces HTTPS for 2 years |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Limits referrer leakage on cross-origin navigation |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` | Disables unnecessary browser features |
| `Content-Security-Policy` | `default-src 'self'; frame-ancestors 'none'; …` | Restricts resource loading; blocks framing |

### 5.9 Public Endpoint Hardening

The booking endpoints (`GET /api/booking/:token` and `POST /api/booking/:token/confirm`) are publicly accessible and receive additional controls:

**Rate limiting** — A per-IP, per-minute counter is maintained in `BOOKINGS_KV`. Requests exceeding the limit receive `HTTP 429`. Limits are conservative on the confirm route because each successful confirmation fires a Google Calendar API write and sends email notifications to all attendees.

| Endpoint | Limit |
|----------|-------|
| `GET /api/booking/:token` | 30 req / IP / min |
| `POST /api/booking/:token/confirm` | 5 req / IP / min |

**Input validation** — The confirm handler validates:
- `slotIndex` must be a non-negative integer within the stored slot array bounds
- `recipientEmail` must match a basic email regex before being added to the attendee list
- `recipientName` is capped at 100 characters; HTML-sensitive characters (`< > " ' &`) are stripped before the name is embedded in the calendar event summary

**Error suppression** — Google Calendar API error details are logged server-side only. External callers receive a generic `"Failed to create calendar event"` message with no internal detail.

**Token log truncation** — Only the first 8 hex characters of a booking token are written to logs. The full 32-character token is never logged.

### 5.10 Threat Model Summary

| Threat | Control |
|--------|---------|
| Unauthorized access to the app | Cloudflare Access SSO — only `@cloudflare.com` emails |
| Session hijacking | `CF_AppSession` is an HttpOnly cookie set by Cloudflare; 8h TTL |
| Google token theft | Tokens in KV (server-side only); never sent to browser |
| OAuth CSRF | One-time nonce embedded in state; verified and consumed at callback; 5-min TTL |
| postMessage spoofing | Target origin pinned to exact `pages.dev` domain; opener validates `event.origin` |
| Cross-origin API abuse | CORS pinned to exact allowlist — no wildcard subdomains |
| Clickjacking / framing | `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'` on all responses |
| Booking endpoint abuse | Per-IP rate limiting (30/min GET, 5/min confirm); tokens expire after 7 days |
| Malicious confirm payload | `slotIndex`, `recipientEmail`, `recipientName` validated and sanitised server-side |
| Internal error leakage | Google API errors and stack traces logged internally only; generic messages returned to callers |
| Privilege escalation | Per-user token model — each user's tokens only grant access to their own calendar |
| External link abuse | Booking tokens are random 128-bit hex strings; single-use by design. Unconfirmed tokens expire after 7 days; confirmed tokens are overwritten with a 1-hour TTL and reject re-confirmation (409). |

---

## 6. Infrastructure

| Resource | Type | Purpose |
|----------|------|---------|
| `smart-meeting-scheduler` (Pages) | Cloudflare Pages | Frontend SPA + OAuth handler |
| `smart-meeting-scheduler` (Worker) | Cloudflare Worker | API business logic |
| `OAUTH_KV` | Cloudflare KV Namespace | OAuth tokens + session mapping |
| `BOOKINGS_KV` | Cloudflare KV Namespace | External booking tokens |
| Cloudflare Access Application | Zero Trust | SSO gate for pages.dev |

**Cloudflare Account:** AskIT Infra - Staging  
**Zero Trust Team Domain:** askitinfrastg.cloudflareaccess.com

### 6.1 Secrets

All secrets are stored as Cloudflare encrypted secrets — never in source code.

| Secret | Where stored | Purpose |
|--------|-------------|---------|
| `GOOGLE_CLIENT_ID` | Pages env var | Google OAuth client identifier |
| `GOOGLE_CLIENT_SECRET` | Pages encrypted secret | Google OAuth client secret |
| `GOOGLE_CLIENT_ID` | Worker secret | Used by Worker for token refresh |
| `GOOGLE_CLIENT_SECRET` | Worker secret | Used by Worker for token refresh |
| `GOOGLE_REDIRECT_URI` | Worker secret | OAuth callback URL |
| `CF_ACCESS_AUD` | Worker secret | Cloudflare Access audience tag for JWT validation |
| `CF_TEAM_DOMAIN` | Worker secret | Zero Trust team domain for JWKS fetch |

---

## 7. Privacy Considerations

- **Calendar data is not stored.** Free/busy intervals are fetched in real time and discarded after slot computation. No calendar event content is persisted.
- **Email addresses** of participants are stored only in active booking tokens (in `BOOKINGS_KV`) until the booking is confirmed or expires.
- **OAuth tokens** (refresh + access) are stored in `OAUTH_KV` per user email. These grant access to the user's Google Calendar. Users can revoke access at any time via [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
- **No analytics or tracking** is implemented. No third-party scripts are loaded.
- The application accesses **other users' free/busy data only** (not event titles or details) via the FreeBusy API, which is the minimum required to find availability.

---

## 8. Known Limitations & Future Work

| Item | Notes |
|------|-------|
| Session TTL | Sessions expire after 8 hours. Users must re-authorize Google Calendar after expiry. Could be extended by refreshing the TTL on each request. |
| Single organizer OAuth | Only the organizer's Google account is used to create events. Participants receive invites but do not need to authorize the app. |
| No meeting title customization | Events are created with the title "Meeting". Could be added as a chat flow step. |
| Booking link expiry | Unconfirmed tokens expire after 7 days; confirmed tokens after 1 hour. Expiry window is currently hardcoded — could be made configurable per booking. |
| No audit log | No record is kept of who scheduled what. Could be added to KV or an analytics sink if required for compliance. |

---

## 9. Deployment

The application is deployed via two separate commands:

**Worker:**
```bash
cd worker
CLOUDFLARE_API_TOKEN=<token> npx wrangler deploy
```

**Pages** (must use `unstable_pages.deploy` — `wrangler pages deploy` does not support this account):
```bash
./deploy-pages.sh
```

The `deploy-pages.sh` script builds the client, deploys to Pages, and re-patches all KV/service bindings (which Cloudflare Pages resets on each deploy when using the API directly).

---

*Document prepared by IT Customer Zero Team for internal security review.*
