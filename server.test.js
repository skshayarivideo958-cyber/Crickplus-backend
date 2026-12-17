
### 6. `server.test.js`
```javascript
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackendServer } = require('./server');

async function startTestServer(options) {
  const server = createBackendServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('GET /health reports configured status without exposing API key', async () => {
  const secretKey = 'super-secret-server-key';
  const srv = await startTestServer({ apiKey: secretKey });
  try {
    const res = await fetch(`${srv.baseUrl}/health`);
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.equal(bodyText.includes(secretKey), false);
    const json = JSON.parse(bodyText);
    assert.equal(json.status, 'ok');
    assert.equal(json.apiKeyConfigured, true);
  } finally {
    await srv.close();
  }
});

test('GET /api/matches proxies currentMatches with server key and caches for 120s', async () => {
  const secretKey = 'server-only-key-123';
  let upstreamCalls = 0;
  let clockMs = 1_000_000;
  const seenUrls = [];

  const srv = await startTestServer({
    apiKey: secretKey,
    nowFn: () => clockMs,
    fetchFn: async (url) => {
      upstreamCalls += 1;
      seenUrls.push(url);
      return new Response(
        JSON.stringify({
          status: 'success',
          data: [{ id: 'm1', name: 'IND vs AUS', matchStarted: true, matchEnded: false }],
        }),
        { status: 200 }
      );
    },
  });

  try {
    const r1 = await fetch(`${srv.baseUrl}/api/matches`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-cache'), 'MISS');
    const b1 = await r1.json();
    assert.equal(b1.status, 'success');
    assert.equal(b1.data.length, 1);
    assert.equal(upstreamCalls, 1);
    assert.ok(seenUrls[0].includes(`apikey=${secretKey}`));

    // Second call within 120s hits server cache
    clockMs += 60_000;
    const r2 = await fetch(`${srv.baseUrl}/api/matches`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-cache'), 'HIT');
    assert.equal(upstreamCalls, 1);

    // Call after 120s refreshes upstream
    clockMs += 70_000;
    const r3 = await fetch(`${srv.baseUrl}/api/matches`);
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-cache'), 'MISS');
    assert.equal(upstreamCalls, 2);
  } finally {
    await srv.close();
  }
});

test('GET /api/scorecard validates id and caches scorecard per matchId', async () => {
  let upstreamCalls = 0;
  const srv = await startTestServer({
    apiKey: 'server-only-key-456',
    fetchFn: async (url) => {
      upstreamCalls += 1;
      assert.ok(url.includes('/match_scorecard'));
      assert.ok(url.includes('id=match-42'));
      return new Response(
        JSON.stringify({
          status: 'success',
          data: { id: 'match-42', name: 'IND vs ENG', scorecard: [] },
        }),
        { status: 200 }
      );
    },
  });

  try {
    const bad = await fetch(`${srv.baseUrl}/api/scorecard`);
    assert.equal(bad.status, 400);

    const r1 = await fetch(`${srv.baseUrl}/api/scorecard?id=match-42`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-cache'), 'MISS');
    assert.equal(upstreamCalls, 1);

    const r2 = await fetch(`${srv.baseUrl}/api/scorecard?id=match-42`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-cache'), 'HIT');
    assert.equal(upstreamCalls, 1);
  } finally {
    await srv.close();
  }
});