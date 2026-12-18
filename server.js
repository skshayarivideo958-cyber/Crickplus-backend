const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CRICAPI_BASE_URL = 'https://api.cricapi.com/v1';
const MATCHES_CACHE_TTL_MS = 60_000;
const SCORECARD_CACHE_TTL_MS = 20_000
const SQUAD_CACHE_TTL_MS = 30 * 60_000;

function loadLocalEnvFile(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && !(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function isQuotaExceeded(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const msg = String(payload.reason || payload.message || '').toLowerCase();
  return (
    msg.includes('hits limit') ||
    msg.includes('exceeded') ||
    msg.includes('quota') ||
    msg.includes('rate limit')
  );
}

function sanitizeErrorMessage(message, apiKey) {
  let msg = String(message || 'Upstream cricket service error.');
  if (apiKey) {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  return msg;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...extraHeaders,
  });
  res.end(body);
}

function createBackendServer(options = {}) {
  const getApiKey =
    typeof options.apiKeyProvider === 'function'
      ? options.apiKeyProvider
      : () => (options.apiKey ?? process.env.CRICAPI_KEY ?? '').trim();
  const fetchFn = options.fetchFn || globalThis.fetch;
  const nowFn = options.nowFn || (() => Date.now());
  const startedAt = nowFn();

  let matchesCache = null; // { rawJson, fetchedAt }
  const scorecardCache = new Map(); // matchId -> { rawJson, fetchedAt }
  const squadCache = new Map(); // matchId -> { rawJson, fetchedAt }

  async function proxyUpstream(endpoint, params, apiKey) {
    const url = new URL(`${CRICAPI_BASE_URL}/${endpoint}`);
    url.searchParams.set('apikey', apiKey);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v).length > 0) {
        url.searchParams.set(k, String(v));
      }
    }
    const response = await fetchFn(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const rawText = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
    return { ok: response.ok, status: response.status, rawText, parsed };
  }

  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (req.method !== 'GET') {
      sendJson(res, 405, { status: 'failure', reason: 'Method not allowed' });
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;
    const apiKey = getApiKey();

    if (pathname === '/health' || pathname === '/') {
      sendJson(res, 200, {
        status: 'ok',
        service: 'cricpulse-backend',
        apiKeyConfigured: Boolean(apiKey && apiKey !== 'your_cricapi_key_here'),
        uptimeSeconds: Math.floor((nowFn() - startedAt) / 1000),
      });
      return;
    }

    if (!apiKey || apiKey === 'your_cricapi_key_here') {
      sendJson(res, 503, {
        status: 'failure',
        reason: 'CRICAPI_KEY is not configured on the backend server.',
      });
      return;
    }

    if (pathname === '/api/matches') {
      const now = nowFn();
      if (matchesCache && now - matchesCache.fetchedAt < MATCHES_CACHE_TTL_MS) {
        sendJson(res, 200, matchesCache, { 'X-Cache': 'HIT' });
        return;
      }

      const tryOffset = reqUrl.searchParams.get('offset') || '0';
try {
  const allM = [];
  const seen = new Set();
  const pushAll = (arr) => {
    for (const m of (arr || [])) {
      const k = m.id || m.matchId || m.name;
      if (k && !seen.has(k)) { seen.add(k); allM.push(m); }
    }
  };
  const offsets = ['0'];
  let upstream = null;
  for (const off of offsets) {
    const u0 = await proxyUpstream('matches', { offset: off }, apiKey);
    if (!upstream) upstream = u0;
    pushAll(u0.parsed?.matches);
    const u1 = await proxyUpstream('currentMatches', { offset: off }, apiKey);
    pushAll(u1.parsed?.data);
  }
  upstream.parsed = { status: 'success', matches: allM };


// 
        
        if (
          upstream.ok &&
          upstream.parsed &&
          String(upstream.parsed.status).toLowerCase() === 'success'
        ) {
          const list = upstream.parsed.matches || [];
const norm = list.map(m => ({ id: m.id, team1: m.teams ? m.teams[0] : '', team2: m.teams ? m.teams[1] : '', teams: m.teams, name: m.name, matchType: m.matchType, status: m.status, venue: m.venue, date: m.date, dateTimeGMT: m.dateTimeGMT, matchState: m.matchEnded ? 'result' : m.matchStarted ? 'live' : 'upcoming', matchStarted: m.matchStarted, matchEnded: m.matchEnded, score: m.score, teamInfo: m.teamInfo }));
matchesCache = { matches: norm };
sendJson(res, 200, { matches: norm });
        
          return;
        }

        if (matchesCache) {
          sendJson(res, 200, matchesCache.rawJson, {
            'X-Cache': isQuotaExceeded(upstream.parsed) ? 'STALE-QUOTA' : 'STALE',
          });
          return;
        }

        const reason = sanitizeErrorMessage(
          upstream.parsed?.reason || upstream.parsed?.message || `Upstream HTTP ${upstream.status}`,
          apiKey
        );
        sendJson(res, 200, { status: 'failure', reason });
      } catch (err) {
        if (matchesCache) {
          sendJson(res, 200, matchesCache.rawJson, { 'X-Cache': 'STALE-ERROR' });
          return;
        }
        sendJson(res, 502, {
          status: 'failure',
          reason: sanitizeErrorMessage(err.message, apiKey),
        });
      }
      return;
    }
if (pathname === '/api/ind-vs-sl') {
  try {
    const s = await proxyUpstream('series', { offset: '0' }, apiKey);
    const list = s.parsed?.data || [];
 let found = [];
for (let off = 0; off < 5; off++) {
  try {
    const s2 = await proxyUpstream('series', { offset: String(off) }, apiKey);
    const list2 = s2.parsed?.data || [];
    for (const x of list2) {
      const n = String(x.name || '').toLowerCase();
      const inMatches = (x.matches || []).some(m => String(m.name || '').toLowerCase().includes('india') && String(m.name || '').toLowerCase().includes('sri lanka'));
      if ((n.includes('india') && n.includes('sri lanka')) || inMatches) found.push(x);
    }
  } catch (e) {}
}
sendJson(res, 200, { status: 'success', series: found });
for (let off = 0; off < 5; off++) {
  const s2 = await proxyUpstream('series', { offset: String(off) }, apiKey);
  const list2 = s2.parsed?.data || [];
  for (const x of list2) {
    const n = String(x.name || '').toLowerCase();
    const inMatches = (x.matches || []).some(m => String(m.name || '').toLowerCase().includes('india') && String(m.name || '').toLowerCase().includes('sri lanka'));
    if ((n.includes('india') && n.includes('sri lanka')) || inMatches) found.push(x);
  }
}
sendJson(res, 200, { status: 'success', series: found });   
return;
  } catch (err) {
    sendJson(res, 502, { status: 'failure', reason: 'series fetch failed' });
  }
  return;
}
    if (pathname === '/api/scorecard') {
      const matchId = (reqUrl.searchParams.get('id') || '').trim();
      if (!matchId) {
        sendJson(res, 400, { status: 'failure', reason: 'Missing required query parameter: id' });
        return;
      }

      const now = nowFn();
      const cached = scorecardCache.get(matchId);
      const force = reqUrl.searchParams.get('refresh') === '1';
      if (!force && cached && now - cached.fetchedAt < SCORECARD_CACHE_TTL_MS) {
        sendJson(res, 200, cached.rawJson, { 'X-Cache': 'HIT' });
        return;
      }

      try {
        const upstream = await proxyUpstream('match_scorecard', { id: matchId }, apiKey);
        if (
          upstream.ok &&
          upstream.parsed &&
          String(upstream.parsed.status).toLowerCase() === 'success'
        ) {
          scorecardCache.set(matchId, { rawJson: upstream.rawText, fetchedAt: now });
          sendJson(res, 200, upstream.rawText, { 'X-Cache': 'MISS' });
          return;
        }

        if (cached) {
          sendJson(res, 200, cached.rawJson, {
            'X-Cache': isQuotaExceeded(upstream.parsed) ? 'STALE-QUOTA' : 'STALE',
          });
          return;
        }

        const reason = sanitizeErrorMessage(
          upstream.parsed?.reason || upstream.parsed?.message || `Upstream HTTP ${upstream.status}`,
          apiKey
        );
        sendJson(res, 200, { status: 'failure', reason });
      } catch (err) {
        if (cached) {
          sendJson(res, 200, cached.rawJson, { 'X-Cache': 'STALE-ERROR' });
          return;
        }
        sendJson(res, 502, {
          status: 'failure',
          reason: sanitizeErrorMessage(err.message, apiKey),
        });
      }
      return;
    }

    if (pathname === '/api/squad') {
      const matchId = (reqUrl.searchParams.get('id') || '').trim();
      if (!matchId) {
        sendJson(res, 400, { status: 'failure', reason: 'Missing required query parameter: id' });
        return;
      }

      const now = nowFn();
      const cached = squadCache.get(matchId);
      if (cached && now - cached.fetchedAt < SQUAD_CACHE_TTL_MS) {
        sendJson(res, 200, cached.rawJson, { 'X-Cache': 'HIT' });
        return;
      }

      try {
        const upstream = await proxyUpstream('match_squad', { id: matchId }, apiKey);
        if (
          upstream.ok &&
          upstream.parsed &&
          String(upstream.parsed.status).toLowerCase() === 'success'
        ) {
          squadCache.set(matchId, { rawJson: upstream.rawText, fetchedAt: now });
          sendJson(res, 200, upstream.rawText, { 'X-Cache': 'MISS' });
          return;
        }

        if (cached) {
          sendJson(res, 200, cached.rawJson, { 'X-Cache': 'STALE' });
          return;
        }

        const reason = sanitizeErrorMessage(
          upstream.parsed?.reason || upstream.parsed?.message || `Upstream HTTP ${upstream.status}`,
          apiKey
        );
        sendJson(res, 200, { status: 'failure', reason });
      } catch (err) {
        if (cached) {
          sendJson(res, 200, cached.rawJson, { 'X-Cache': 'STALE-ERROR' });
          return;
        }
        sendJson(res, 502, {
          status: 'failure',
          reason: sanitizeErrorMessage(err.message, apiKey),
        });
      }
      return;
    }

    sendJson(res, 404, { status: 'failure', reason: 'Endpoint not found' });
  });
}

if (require.main === module) {
  loadLocalEnvFile();
  const port = Number(process.env.PORT || 3000);
  const server = createBackendServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`CricPulse backend listening on http://0.0.0.0:${port}`);
  });
}

module.exports = {
  createBackendServer,
  MATCHES_CACHE_TTL_MS,
};
