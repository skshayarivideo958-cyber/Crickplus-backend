# CricPulse Backend Server

A lightweight zero-dependency Node.js proxy server that keeps `CRICAPI_KEY` on the server (never inside the Android APK) and caches CricAPI responses to protect your daily API quota.

## Endpoints
- `GET /health` — Server status check
- `GET /api/matches` — Proxies CricAPI `currentMatches` (cached 120 seconds on the server)
- `GET /api/scorecard?id=<matchId>` — Proxies CricAPI `match_scorecard` (cached 10 minutes on the server)
- `GET /api/squad?id=<matchId>` — Proxies CricAPI `match_squad` (cached 30 minutes on the server)

## Run Locally
```bash
cd backend
CRICAPI_KEY=your_cricapi_key_here PORT=3000 node server.js