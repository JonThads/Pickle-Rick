const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// PR-83 / NFR-03: exercise the readiness model against a fake pool, so the
// connection-handling rules can be checked without a database.
const dbPath = require.resolve('../src/config/db');
const pool = {};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: pool };
const { checkConnection } = require('../src/models/Health');

function fakeClient(query = async () => {}) {
    const client = new EventEmitter();
    client.releases = [];
    client.query = query;
    client.release = (destroy) => client.releases.push(destroy);
    return client;
}

test('a reused connection keeps no listeners after successful checks', async () => {
    const client = fakeClient();
    pool.connect = async () => client;
    for (let i = 0; i < 20; i += 1) {
        await checkConnection().promise;
    }
    assert.equal(client.listenerCount('error'), 0);
    assert.deepEqual(client.releases, Array(20).fill(false));
});

test('a failed query still returns a healthy connection without listeners', async () => {
    const client = fakeClient(async (sql) => {
        if (sql === 'SELECT 1') throw new Error('boom');
    });
    pool.connect = async () => client;
    await assert.rejects(checkConnection().promise);
    assert.equal(client.listenerCount('error'), 0);
    assert.deepEqual(client.releases, [false]);
});

test('a discarded connection is destroyed and tolerates a late error', async () => {
    const client = fakeClient(() => new Promise(() => {}));
    pool.connect = async () => client;
    const check = checkConnection();
    await new Promise(setImmediate);
    client.emit('error', new Error('dropped'));
    await assert.rejects(check.promise);
    assert.deepEqual(client.releases, [true]);
    assert.doesNotThrow(() => client.emit('error', new Error('late')));
});
