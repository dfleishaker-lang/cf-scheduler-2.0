# Meeting Scheduler Chatbot

A conversational meeting scheduler that checks Google Calendar availability and creates invites or drafts external emails.

## Architecture

```
client/   (React + Vite, port 5173)
  └── Chat UI → intake form → slot display → confirm/email flow
server/   (Node.js + Express, port 3001)
  └── /auth/google          — OAuth2 consent redirect
  └── /auth/callback        — OAuth2 token exchange
  └── /api/calendar/available-slots  — free/busy lookup + slot computation
  └── /api/calendar/create-event     — create Google Calendar event + invite
```

## Prerequisites

- Node.js 18+
- A Google Cloud project with the **Google Calendar API** enabled
- OAuth 2.0 credentials (Web application type)

## Google Cloud Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create or select a project
3. Enable **Google Calendar API**
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth 2.0 Client ID**
5. Application type: **Web application**
6. Add Authorized redirect URI: `http://localhost:3001/auth/callback`
7. Download the credentials and note the **Client ID** and **Client Secret**

## Server Setup

```bash
cd server
npm install
cp .env.example .env
# Fill in GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env
```

### First-time OAuth (get refresh token)

```bash
npm run dev   # starts server on :3001
# Open in browser:
open http://localhost:3001/auth/google
# Complete Google consent — the refresh token is auto-saved to .env
# Restart the server after this step
```

## Client Setup

```bash
cd client
npm install
npm run dev   # starts on http://localhost:5173
```

## Usage Flow

```
1. Enter participant emails (comma-separated)
2. Enter meeting duration (e.g. "1h", "30m", "1h 30m")
3. Optionally enter a date range, or skip to use next 2 weeks
4. Choose whether external participants are included
   ↓
   Bot fetches free/busy from Google Calendar and shows up to 10 open slots
   ↓
   [Confirm Time Slot]          [Draft External Email]
        ↓                                ↓
   Enter slot number           Email draft opens in Gmail
   Calendar invite created     with all slots pre-populated
   All attendees notified
```

## Environment Variables

| Variable               | Description                                      |
|------------------------|--------------------------------------------------|
| GOOGLE_CLIENT_ID       | OAuth2 client ID from Google Cloud Console       |
| GOOGLE_CLIENT_SECRET   | OAuth2 client secret                             |
| GOOGLE_REDIRECT_URI    | Must match redirect URI in Cloud Console         |
| GOOGLE_REFRESH_TOKEN   | Auto-populated after first OAuth flow            |
| PORT                   | Server port (default: 3001)                      |
| CLIENT_URL             | Frontend URL for CORS (default: localhost:5173)  |

## Production Notes

- Replace the `.env`-based token storage with a proper database keyed by user ID
- Add authentication to protect the API endpoints
- Use a service account if scheduling on behalf of all users (requires Google Workspace admin + domain-wide delegation)
- Add rate limiting and input sanitization
