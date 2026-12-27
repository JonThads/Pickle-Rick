// PR-80: CORS allow-list.  node --test backend-node/test/cors.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { allowedOrigins, corsProblems, LOCAL_ORIGINS } = require('../src/config/cors');

test('only configured origins are allowed, in the form browsers send them', () => {
  assert.deepEqual(
    allowedOrigins({ CORS_ORIGINS: ' https://App.example.com/ , http://localhost:5173 ' }),
    ['https://app.example.com', 'http://localhost:5173'],
  );
});

test('wildcards, paths and non-web entries are refused', () => {
  for (const bad of ['*', 'https://*.example.com', 'https://app.example.com/login', 'app.example.com', 'ftp://app.example.com', 'null']) {
    assert.equal(corsProblems({ CORS_ORIGINS: `http://localhost:5173,${bad}` }, { strict: false }).length, 1, bad);
    assert.equal(corsProblems({ CORS_ORIGINS: bad }, { strict: true }).length, 1, bad);
  }
});

test('the variable is required outside development and defaults to the local frontend inside it', () => {
  assert.deepEqual(corsProblems({}, { strict: true }), ['CORS_ORIGINS is missing']);
  assert.deepEqual(corsProblems({}, { strict: false }), []);
  assert.deepEqual(allowedOrigins({ NODE_ENV: 'development' }), LOCAL_ORIGINS);
  assert.deepEqual(allowedOrigins({ NODE_ENV: 'production' }), []);
  assert.deepEqual(allowedOrigins({ NODE_ENV: 'development', VERCEL: '1' }), []);
});

let installed = true;
try { require.resolve('express'); require.resolve('cors'); } catch { installed = false; }

test('the app rejects a disallowed origin and accepts an allowed one', { skip: !installed && 'packages not installed' }, async (t) => {
  process.env.CORS_ORIGINS = 'https://app.example.com';
  const server = require('../src/app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/health`;
  const allowHeader = async (origin, method = 'GET') => {
    const res = await fetch(url, { method, headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
    await res.arrayBuffer();
    return res.headers.get('access-control-allow-origin');
  };

  for (const method of ['GET', 'OPTIONS']) {
    assert.equal(await allowHeader('https://app.example.com', method), 'https://app.example.com');
    assert.equal(await allowHeader('https://evil.example.com', method), null);
    assert.equal(await allowHeader('http://localhost:5173', method), null);
  }
});
