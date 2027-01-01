// PR-20 / BR-07 / FR-05 / NFR-01 / NFR-02: checkout over real HTTP + PostgreSQL,
// including the two-buyers-one-item race. Run with the local API up.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const pool = require('../src/config/db');
const base = process.env.TEST_API_URL || 'http://localhost:4000';
const password = 'Disposable-checkout-password-42';
const accounts = [];
const courtIds = [];
let admin, player, otherPlayer, court, otherCourt;

async function api(path, actor, method = 'GET', body, headers = {}) {
    const response = await fetch(`${base}/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function register(role) {
    const email = `checkout-${randomUUID()}@example.com`;
    const result = await api('/auth/register', null, 'POST', { fullName: `PR-20 ${role}`, email, password, role, location: 'Davao' });
    assert.equal(result.status, 201);
    accounts.push(result.body);
    return result.body;
}

async function makeCourt() {
    const result = await api('/courts', admin, 'POST', {
        name: `PR-20 ${randomUUID()}`, address: 'Test only', location: 'Davao', hourlyRatePhp: 300, approvalType: 'auto',
    });
    assert.equal(result.status, 201);
    courtIds.push(result.body.court.id);
    return result.body.court;
}

async function makeItem(quantity, pricePhp = 100, courtId = court.id) {
    const result = await api(`/courts/${courtId}/items`, admin, 'POST', { name: `Item ${randomUUID().slice(0, 8)}`, pricePhp, quantity });
    assert.equal(result.status, 201);
    return result.body.item;
}

const buy = (actor, lines, { key = randomUUID(), courtId = court.id, extra = {} } = {}) =>
    api('/orders', actor, 'POST',
        { courtId, items: lines.map(([item, quantity]) => ({ itemId: item.id, quantity })), ...extra },
        { 'Idempotency-Key': key });
const stock = async (item) => (await pool.query('SELECT quantity FROM items WHERE id = $1', [item.id])).rows[0].quantity;

before(async () => {
    [admin, player, otherPlayer] = [await register('admin'), await register('player'), await register('player')];
    court = await makeCourt();
    otherCourt = await makeCourt();
});

after(async () => {
    try {
        if (courtIds.length) await pool.query('DELETE FROM orders WHERE court_id = ANY($1::uuid[])', [courtIds]);
        // The admin goes last so the players' accounts can still return stock.
        for (const actor of [...accounts].reverse()) {
            const result = await api('/auth/me', actor, 'DELETE', { password });
            assert.ok([200, 401].includes(result.status), 'disposable account removed');
        }
    } finally { await pool.end(); }
});

test('creates one order at the server price and reduces stock', async () => {
    const a = await makeItem(5, 1250.5);
    const b = await makeItem(3, 99.9);
    const result = await buy(player, [[a, 2], [b, 1]], { extra: { playerId: otherPlayer.user.id, total: '0.01' } });
    assert.equal(result.status, 201);
    assert.equal(result.body.order.status, 'placed');
    assert.equal(result.body.order.total_php, '2600.90');
    assert.equal('player_name' in result.body.order, false);
    assert.equal(await stock(a), 3);
    assert.equal(await stock(b), 2);
    assert.ok((await api('/orders/mine', player)).body.orders.some(o => o.id === result.body.order.id));
});

test('two players buying the last item: exactly one succeeds', async () => {
    for (let round = 0; round < 5; round += 1) {
        const item = await makeItem(1);
        const results = await Promise.all([buy(player, [[item, 1]]), buy(otherPlayer, [[item, 1]])]);
        assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
        assert.equal(await stock(item), 0);
    }
});

test('the same checkout sent twice creates one order', async () => {
    const item = await makeItem(4);
    const key = randomUUID();
    const results = await Promise.all([buy(player, [[item, 2]], { key }), buy(player, [[item, 2]], { key })]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
    assert.equal(results[0].body.order.id, results[1].body.order.id);
    assert.equal(await stock(item), 2);
    assert.equal((await buy(player, [[item, 1]], { key })).status, 409, 'same key, different cart');
    assert.equal(await stock(item), 2);
});

test('refusals change nothing', async () => {
    const item = await makeItem(2);
    const elsewhere = await makeItem(2, 100, otherCourt.id);
    const empty = await makeItem(0);
    assert.equal((await buy(null, [[item, 1]])).status, 401);
    assert.equal((await buy(admin, [[item, 1]])).status, 403);
    assert.equal((await buy(player, [[item, 1]], { key: 'nope' })).status, 400);
    assert.equal((await buy(player, [])).status, 400);
    assert.equal((await buy(player, [[item, 0]])).status, 400);
    assert.equal((await buy(player, [[item, 1.5]])).status, 400);
    assert.equal((await buy(player, [[item, 1], [item, 1]])).status, 400);
    assert.equal((await buy(player, [[item, 1]], { courtId: randomUUID() })).status, 404);
    assert.equal((await buy(player, [[{ id: randomUUID() }, 1]])).status, 404);
    assert.equal((await buy(player, [[item, 1], [elsewhere, 1]])).status, 400);
    assert.equal((await buy(player, [[item, 1], [empty, 1]])).status, 409);
    assert.equal((await buy(player, [[item, 3]])).status, 409);
    assert.equal(await stock(item), 2);
});

test('an ordered item cannot be deleted', async () => {
    const item = await makeItem(2);
    assert.equal((await buy(player, [[item, 1]])).status, 201);
    assert.equal((await api(`/courts/${court.id}/items/${item.id}`, admin, 'DELETE')).status, 409);
    assert.equal(await stock(item), 1);
});

test('deleting a player returns uncollected stock only', async () => {
    const leaver = await register('player');
    const item = await makeItem(10);
    assert.equal((await buy(leaver, [[item, 2]])).status, 201);
    assert.equal((await buy(leaver, [[item, 1]])).status, 201);
    const collected = await buy(leaver, [[item, 4]]);
    assert.equal((await api(`/orders/${collected.body.order.id}/status`, admin, 'PATCH', { status: 'picked_up' })).status, 200);
    assert.equal(await stock(item), 3);
    assert.equal((await api('/auth/me', leaver, 'DELETE', { password })).status, 200);
    assert.equal(await stock(item), 6);
});
