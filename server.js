const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CRICAPI_BASE_URL = 'https://api.cricapi.com/v1';
const MATCHES_CACHE_TTL_MS = 120_000;
const SCORECARD_CACHE_TTL_MS = 10 * 60_000;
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
        sendJson(res, 200, matchesCache.rawJson, { 'X-Cache': 'HIT' });
        return;
      }

      const explicitOffset = reqUrl.searchParams.get('offset');
      const offset = explicitOffset || '0';
      const indiaRegex = /\b(India|IND|IND-[WA]|INDW|INDA)\b/i;
      const isIndiaMatch = (m) => {
        if (!m || typeof m !== 'object') return false;
        if (Array.isArray(m.teamInfo) && m.teamInfo.some((t) =>
          String(t?.shortname || '').toUpperCase() === 'IND' ||
          String(t?.shortname || '').toUpperCase() === 'IND-W' ||
          String(t?.shortname || '').toUpperCase() === 'INDW' ||
          indiaRegex.test(String(t?.name || ''))
        )) return true;
        if (Array.isArray(m.teams) && m.teams.some((t) => indiaRegex.test(String(t || '')))) {
          return true;
        }
        if ((!Array.isArray(m.teams) || m.teams.length === 0) &&
            (!Array.isArray(m.teamInfo) || m.teamInfo.length === 0)) {
          return indiaRegex.test(String(m.name || ''));
        }
        return false;
      };

      try {
        const upstream = await proxyUpstream('currentMatches', { offset }, apiKey);
        if (
          upstream.ok &&
          upstream.parsed &&
          String(upstream.parsed.status).toLowerCase() === 'success'
        ) {
          let allData = Array.isArray(upstream.parsed.data) ? [...upstream.parsed.data] : [];
          // If first page is full (25 items) and client didn't ask for a specific offset, fetch page 2 so India matches aren't buried
          if (offset === '0' && allData.length >= 25) {
            try {
              const page2 = await proxyUpstream('currentMatches', { offset: '25' }, apiKey);
              if (
                page2.ok &&
                page2.parsed &&
                String(page2.parsed.status).toLowerCase() === 'success' &&
                Array.isArray(page2.parsed.data)
              ) {
                const seenIds = new Set(allData.map((m) => m && m.id).filter(Boolean));
                for (const item of page2.parsed.data) {
                  if (item && item.id && !seenIds.has(item.id)) {
                    seenIds.add(item.id);
                    allData.push(item);
                  }
                }
              }
            } catch {
              // Keep page 1 results if page 2 fails or hits quota
            }
          }

          const indiaData = allData.filter(isIndiaMatch);
          const filteredPayload = JSON.stringify({
            ...upstream.parsed,
            data: indiaData,
          });
          matchesCache = { rawJson: filteredPayload, fetchedAt: now };
          sendJson(res, 200, filteredPayload, { 'X-Cache': 'MISS' });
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
