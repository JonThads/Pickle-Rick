// PR-52: startup configuration check.  node --test backend-node/test/env.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { configProblems, assertConfig } = require('../src/config/env');

const STRONG = 'f3a9c1d87b2e4056a1c9e7d2b4f60813';
const good = {
  NODE_ENV: 'production', PORT: '4000', JWT_EXPIRES_IN: '7d', JWT_SECRET: STRONG,
  DATABASE_URL: 'postgresql://app:Xk29-qLm4@db.internal:5432/app',
  CORS_ORIGINS: 'https://app.example.com',
};
const local = {
  NODE_ENV: 'development', PORT: '4000', JWT_EXPIRES_IN: '7d', JWT_SECRET: 'local_dev_secret_change_me',
  DATABASE_URL: 'postgresql://pickle_rick:pickle_rick_pw@postgres:5432/pickle_rick',
};

test('a complete configuration and the local Docker defaults both pass', () => {
  assert.deepEqual(configProblems(good), []);
  assert.deepEqual(configProblems(local), []);
});

test('each missing or blank variable is named on its own', () => {
  for (const name of ['DATABASE_URL', 'JWT_SECRET', 'JWT_EXPIRES_IN', 'PORT']) {
    for (const blank of [undefined, '', '   ']) {
      assert.deepEqual(configProblems({ ...good, [name]: blank }), [`${name} is missing`]);
    }
  }
});

test('malformed values are rejected', () => {
  for (const [name, bad] of [['PORT', '0'], ['PORT', '70000'], ['PORT', '40a'], ['JWT_EXPIRES_IN', '3600'],
    ['JWT_EXPIRES_IN', 'soon'], ['DATABASE_URL', 'not a url'], ['DATABASE_URL', 'http://db/app']]) {
    const problems = configProblems({ ...good, [name]: bad });
    assert.equal(problems.length, 1, `${name}=${bad}`);
    assert.ok(problems[0].startsWith(name));
  }
});

test('weak and default secrets are rejected outside development, including unset NODE_ENV', () => {
  for (const env of ['production', 'qa', 'test', undefined]) {
    for (const bad of ['local_dev_secret_change_me', 'change_this_to_a_long_random_string', 'short', 'a'.repeat(40)]) {
      assert.equal(configProblems({ ...good, NODE_ENV: env, JWT_SECRET: bad }).length, 1, `${env} ${bad}`);
    }
  }
  assert.equal(configProblems({ ...local, VERCEL: '1' }).length, 3, 'Vercel is strict even if it says development');
});

test('an entry point that does not listen needs no PORT', () => {
  assert.deepEqual(configProblems({ ...good, PORT: undefined }, { needsPort: false }), []);
});

test('the error names variables and never repeats their values', () => {
  assert.throws(() => assertConfig({ ...good, JWT_SECRET: 'hunter2-secret', DATABASE_URL: 'mysql://u:dbpass@h/x' }), (err) => {
    assert.match(err.message, /JWT_SECRET/);
    assert.match(err.message, /DATABASE_URL/);
    assert.doesNotMatch(err.message, /hunter2|dbpass/);
    return true;
  });
});

let installed = true;
try { require.resolve('dotenv'); } catch { installed = false; }

test('the server exits with status 1 before listening', { skip: !installed && 'packages not installed' }, () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: os.tmpdir(), // away from any developer .env file
    env: { NODE_ENV: 'development', PORT: '4999', JWT_EXPIRES_IN: '7d', DATABASE_URL: local.DATABASE_URL },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /JWT_SECRET is missing/);
  assert.doesNotMatch(run.stdout, /listening/);
});
