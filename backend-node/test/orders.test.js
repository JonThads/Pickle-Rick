// PR-19 / BR-07 / FR-05 / NFR-02: real HTTP + PostgreSQL tests for the order
// endpoints. Run inside the backend container with the local API running.
// Checkout does not exist yet (PR-20), so orders are inserted with SQL.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const pool = require('../src/config/db');
const base = process.env.TEST_API_URL || 'http://localhost:4000';
const password = 'Disposable-orders-password-42';
const accounts = [];
const courtIds = [];
let admin, otherAdmin, player, otherPlayer, court, otherCourt, itemA, itemB;

async function api(path, actor, method = 'GET', body) {
    const response = await fetch(`${base}/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
}

async function register(role) {
    const fullName = `PR-19 ${role} ${randomUUID().slice(0, 8)}`;
    const email = `orders-${randomUUID()}@example.com`;
    const result = await api('/auth/register', null, 'POST', { fullName, email, password, role, location: 'Davao' });
    assert.equal(result.status, 201);
    const account = { ...result.body, fullName, email };
    accounts.push(account); // recorded at once so cleanup covers partial setup
    return account;
}

async function makeCourt(owner) {
    const result = await api('/courts', owner, 'POST', {
        name: `PR-19 ${randomUUID()}`, address: 'Test only', location: 'Davao', hourlyRatePhp: 300, approvalType: 'auto',
    });
    assert.equal(result.status, 201);
    courtIds.push(result.body.court.id);
    return result.body.court;
}

async function makeItem(courtId, name, pricePhp, quantity = 50) {
    const result = await api(`/courts/${courtId}/items`, admin, 'POST', { name, pricePhp, quantity });
    assert.equal(result.status, 201);
    return result.body.item;
}

// Seeds one order straight into the tables; `lines` = [[item, quantity, snapshotPrice]].
async function seedOrder({ courtId = court.id, playerId = player.user.id, status = 'placed', lines = [], createdAt } = {}) {
    const { rows } = await pool.query(
        `INSERT INTO orders (court_id, player_id, status, created_at) VALUES ($1, $2, $3, COALESCE($4::timestamptz, NOW())) RETURNING id`,
        [courtId, playerId, status, createdAt || null]
    );
    for (const [item, quantity, price] of lines) {
        await pool.query(
            `INSERT INTO order_items (order_id, item_id, quantity, unit_price_php) VALUES ($1, $2, $3, $4)`,
            [rows[0].id, item.id, quantity, price]
        );
    }
    return rows[0].id;
}
const stored = async (id) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const pickup = (id, actor, body = { status: 'picked_up' }) => api(`/orders/${id}/status`, actor, 'PATCH', body);

before(async () => {
    [admin, otherAdmin, player, otherPlayer] = [await register('admin'), await register('admin'), await register('player'), await register('player')];
    court = await makeCourt(admin);
    otherCourt = await makeCourt(otherAdmin);
    itemA = await makeItem(court.id, 'Paddle', 1250.5);
    itemB = await makeItem(court.id, 'Ball', 99.9);
});

after(async () => {
    // Remove only what this file created. Orders go first: order_items.item_id
    // is ON DELETE RESTRICT, so items (deleted with the court) need their lines gone.
    try {
        if (courtIds.length) await pool.query('DELETE FROM orders WHERE court_id = ANY($1::uuid[])', [courtIds]);
        const results = await Promise.allSettled(accounts.map(actor => api('/auth/me', actor, 'DELETE', { password })));
        for (const result of results) {
            assert.equal(result.status, 'fulfilled');
            assert.equal(result.value.status, 200, 'disposable account deleted');
        }
        const left = await pool.query('SELECT id FROM users WHERE id = ANY($1::uuid[])', [accounts.map(a => a.user.id)]);
        assert.equal(left.rowCount, 0, 'all test accounts removed');
        const leftOrders = await pool.query('SELECT id FROM orders WHERE court_id = ANY($1::uuid[])', [courtIds]);
        assert.equal(leftOrders.rowCount, 0, 'all test orders removed');
    } finally { await pool.end(); }
});

test('authentication and roles on every endpoint', async () => {
    const id = randomUUID();
    for (const [path, method] of [['/orders/mine', 'GET'], [`/courts/${court.id}/orders`, 'GET'], [`/orders/${id}/status`, 'PATCH']]) {
        // fetch rejects a body on GET, so only the PATCH carries one.
        const body = method === 'PATCH' ? { status: 'picked_up' } : undefined;
        assert.equal((await api(path, null, method, body)).status, 401, `${method} ${path} unauthenticated`);
    }
    assert.equal((await api('/orders/mine', admin)).status, 403, 'admin cannot use /mine');
    assert.equal((await api(`/courts/${court.id}/orders`, player)).status, 403);
    assert.equal((await pickup(id, player)).status, 403);
    assert.equal((await pickup('not-a-uuid', player)).status, 403, 'role is checked before the id format');
});

test('empty lists, and an order without lines', async () => {
    assert.deepEqual((await api('/orders/mine', otherPlayer)).body, { orders: [] });
    assert.deepEqual((await api(`/courts/${otherCourt.id}/orders`, otherAdmin)).body, { orders: [] });
    const id = await seedOrder({ playerId: otherPlayer.user.id });
    const { body } = await api('/orders/mine', otherPlayer);
    assert.equal(body.orders.length, 1);
    assert.equal(body.orders[0].id, id);
    assert.deepEqual(body.orders[0].order_items, []);
    assert.equal(body.orders[0].total_php, '0.00');
});

test('player list: own orders only, all statuses, newest first, exact keys, JWT scoping', async () => {
    const old = await seedOrder({ status: 'cancelled', createdAt: '2026-01-01T00:00:00Z', lines: [[itemA, 1, '10.00']] });
    const mid = await seedOrder({ status: 'picked_up', createdAt: '2026-02-01T00:00:00Z', lines: [[itemA, 1, '10.00']] });
    const tieLow = await seedOrder({ createdAt: '2026-03-01T00:00:00Z' });
    const tieHigh = await seedOrder({ createdAt: '2026-03-01T00:00:00Z' });
    const theirs = await seedOrder({ playerId: otherPlayer.user.id, createdAt: '2026-03-02T00:00:00Z' });

    const { status, body } = await api(`/orders/mine?playerId=${otherPlayer.user.id}`, player);
    assert.equal(status, 200);
    const ids = body.orders.map(o => o.id);
    assert.ok(!ids.includes(theirs), 'other player order never appears; client player id ignored');
    const expectedTie = [tieLow, tieHigh].sort().reverse();
    assert.deepEqual(ids.filter(i => [old, mid, tieLow, tieHigh].includes(i)), [...expectedTie, mid, old]);
    assert.deepEqual(new Set(body.orders.map(o => o.status)).size >= 3, true, 'placed, picked_up and cancelled all listed');
    assert.deepEqual(Object.keys(body.orders[0]).sort(),
        ['court_id', 'court_name', 'created_at', 'id', 'order_items', 'status', 'total_php']);
    assert.equal((await api('/orders/mine', otherPlayer)).body.orders.some(o => o.id === theirs), true);
});

test('lines, totals, price snapshots, current names and PostgreSQL decimal precision', async () => {
    const id = await seedOrder({ lines: [[itemB, 3, '99.90'], [itemA, 2, '1000.10']] });
    // Reprice and rename after the purchase: price stays, names follow.
    await api(`/courts/${court.id}/items/${itemA.id}`, admin, 'PATCH', { pricePhp: 5000, name: 'Paddle Pro' });
    await api(`/courts/${court.id}/items/${itemB.id}`, admin, 'PATCH', { name: 'Ball Plus' });
    const order = (await api('/orders/mine', player)).body.orders.find(o => o.id === id);
    assert.deepEqual(order.order_items.map(l => Object.keys(l).sort()),
        [['item_id', 'item_name', 'quantity', 'unit_price_php'], ['item_id', 'item_name', 'quantity', 'unit_price_php']]);
    assert.deepEqual(order.order_items.map(l => [l.item_name, l.quantity, l.unit_price_php]),
        [['Ball Plus', 3, '99.90'], ['Paddle Pro', 2, '1000.10']]);
    assert.equal(order.total_php, '2299.90'); // 3*99.90 + 2*1000.10, trailing zero kept
    const trailing = await seedOrder({ lines: [[itemB, 1, '12.50']] });
    const t = (await api('/orders/mine', player)).body.orders.find(o => o.id === trailing);
    assert.equal(t.total_php, '12.50');
    assert.equal(t.order_items[0].unit_price_php, '12.50');
    const sum = await seedOrder({ lines: [[itemB, 3, '0.10'], [itemA, 3, '0.20']] });
    assert.equal((await api('/orders/mine', player)).body.orders.find(o => o.id === sum).total_php, '0.90');
    const renamed = await pool.query('UPDATE courts SET name = $1 WHERE id = $2 RETURNING name', [`PR-19 renamed ${randomUUID()}`, court.id]);
    assert.equal((await api('/orders/mine', player)).body.orders.find(o => o.id === id).court_name, renamed.rows[0].name);
});

test('court list: ownership, admin shape with player_name only, no private player data', async () => {
    const id = await seedOrder({ lines: [[itemA, 1, '10.00']] });
    assert.equal((await api(`/courts/${court.id}/orders`, otherAdmin)).status, 403);
    assert.equal((await api(`/courts/${randomUUID()}/orders`, admin)).status, 404);
    assert.equal((await api('/courts/not-a-uuid/orders', admin)).status, 400);
    const { status, body } = await api(`/courts/${court.id}/orders`, admin);
    assert.equal(status, 200);
    const order = body.orders.find(o => o.id === id);
    assert.deepEqual(Object.keys(order).sort(),
        ['court_id', 'court_name', 'created_at', 'id', 'order_items', 'player_name', 'status', 'total_php']);
    assert.equal(order.player_name, player.fullName);
    const text = JSON.stringify(body);
    for (const secret of [player.email, player.user.id, 'password']) assert.ok(!text.includes(secret), `no ${secret}`);
    assert.ok(!body.orders.some(o => o.court_id !== court.id), 'only this court');
});

test('pickup: owner succeeds with the admin shape; only orders.status changes', async () => {
    const id = await seedOrder({ lines: [[itemB, 2, '99.90']] });
    const before = await stored(id);
    const stockBefore = (await pool.query('SELECT id, quantity, price_php FROM items WHERE court_id = $1 ORDER BY id', [court.id])).rows;
    const linesBefore = (await pool.query('SELECT * FROM order_items WHERE order_id = $1', [id])).rows;
    const result = await pickup(id, admin, { status: 'picked_up', courtId: otherCourt.id, playerId: otherPlayer.user.id });
    assert.equal(result.status, 200);
    assert.equal(result.body.order.status, 'picked_up');
    assert.equal(result.body.order.total_php, '199.80');
    assert.ok('player_name' in result.body.order);
    const after = await stored(id);
    assert.deepEqual({ ...after, status: 'placed' }, before, 'only status differs');
    assert.deepEqual((await pool.query('SELECT id, quantity, price_php FROM items WHERE court_id = $1 ORDER BY id', [court.id])).rows, stockBefore);
    assert.deepEqual((await pool.query('SELECT * FROM order_items WHERE order_id = $1', [id])).rows, linesBefore);
});

test('pickup: refusals leave the order unchanged, in the approved precedence', async () => {
    const id = await seedOrder();
    assert.equal((await pickup('not-a-uuid', admin)).status, 400);
    assert.equal((await pickup(randomUUID(), admin)).status, 404);
    assert.equal((await pickup(randomUUID(), admin, {})).status, 404, 'existence before status');
    assert.equal((await pickup(id, otherAdmin, {})).status, 403, 'ownership before status');
    assert.equal((await pickup(id, otherAdmin)).status, 403);
    for (const body of [{}, { status: 'bogus' }, { status: 5 }, { status: ['placed'] }]) {
        assert.equal((await pickup(id, admin, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await stored(id)).status, 'placed');
    assert.equal((await pickup(id, admin, { status: 'placed' })).status, 409, 'nothing changes into placed');
    const cancelled = await seedOrder({ status: 'cancelled' });
    assert.equal((await pickup(cancelled, admin)).status, 409);
    assert.equal((await pickup(cancelled, admin, { status: 'placed' })).status, 409);
    assert.equal((await pickup(cancelled, admin, { status: 'bogus' })).status, 400, 'status checked before state');
    assert.equal((await stored(cancelled)).status, 'cancelled');
});

test('pickup: repeating it is 409 and changes nothing', async () => {
    const id = await seedOrder();
    assert.equal((await pickup(id, admin)).status, 200);
    const first = await stored(id);
    assert.equal((await pickup(id, admin)).status, 409);
    assert.equal((await pickup(id, admin)).status, 409);
    assert.deepEqual(await stored(id), first);
});

test('pickup: concurrent requests give exactly one 200 and one 409', async () => {
    for (let round = 0; round < 3; round++) {
        const id = await seedOrder({ lines: [[itemA, 1, '10.00']] });
        const results = await Promise.all([pickup(id, admin), pickup(id, admin), pickup(id, admin)]);
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409]);
        assert.equal((await stored(id)).status, 'picked_up');
    }
});

// PR-23: cancelling returns the stock, once, and only for a placed order.
const cancel = (id, actor) => pickup(id, actor, { status: 'cancelled' });
const quantity = async (item) => (await pool.query('SELECT quantity FROM items WHERE id = $1', [item.id])).rows[0].quantity;
const setQuantity = (item, value) => pool.query('UPDATE items SET quantity = $2 WHERE id = $1', [item.id, value]);

test('cancel: every line returns to stock and the lines are kept as history', async () => {
    await setQuantity(itemA, 5);
    await setQuantity(itemB, 0);
    // Two lines of the same item: both must come back.
    const id = await seedOrder({ lines: [[itemA, 2, '10.00'], [itemA, 1, '12.00'], [itemB, 4, '5.00']] });
    const result = await cancel(id, admin);
    assert.equal(result.status, 200);
    assert.equal(result.body.order.status, 'cancelled');
    assert.equal(result.body.order.total_php, '52.00');
    assert.equal((await stored(id)).status, 'cancelled');
    assert.deepEqual([await quantity(itemA), await quantity(itemB)], [8, 4]);
    // Repeating it, or picking it up now, changes nothing.
    assert.equal((await cancel(id, admin)).status, 409);
    assert.equal((await pickup(id, admin)).status, 409);
    assert.deepEqual([await quantity(itemA), await quantity(itemB)], [8, 4]);
});

test('cancel: a picked up order, another admin and a player are refused without touching stock', async () => {
    await setQuantity(itemA, 5);
    const collected = await seedOrder({ status: 'picked_up', lines: [[itemA, 2, '10.00']] });
    assert.equal((await cancel(collected, admin)).status, 409);
    const placed = await seedOrder({ lines: [[itemA, 2, '10.00']] });
    assert.equal((await cancel(placed, otherAdmin)).status, 403);
    assert.equal((await cancel(placed, player)).status, 403);
    assert.equal((await cancel(placed, null)).status, 401);
    assert.equal((await stored(placed)).status, 'placed');
    assert.equal(await quantity(itemA), 5);
});

test('cancel: racing a pickup or another cancellation returns stock exactly once or not at all', async () => {
    for (let round = 0; round < 4; round++) {
        await setQuantity(itemA, 5);
        const twice = await seedOrder({ lines: [[itemA, 2, '10.00']] });
        const results = await Promise.all([cancel(twice, admin), cancel(twice, admin)]);
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
        assert.equal(await quantity(itemA), 7);

        const contested = await seedOrder({ lines: [[itemA, 2, '10.00']] });
        const [cancelled, collected] = await Promise.all([cancel(contested, admin), pickup(contested, admin)]);
        assert.deepEqual([cancelled.status, collected.status].sort(), [200, 409]);
        assert.equal(await quantity(itemA), cancelled.status === 200 ? 9 : 7);
        assert.equal((await stored(contested)).status, cancelled.status === 200 ? 'cancelled' : 'picked_up');
    }
});

test('cancel: stock that no longer fits is 409 and the order stays placed', async () => {
    await setQuantity(itemA, 2147483647);
    await setQuantity(itemB, 1);
    const id = await seedOrder({ lines: [[itemA, 1, '10.00'], [itemB, 1, '5.00']] });
    assert.equal((await cancel(id, admin)).status, 409);
    assert.equal((await stored(id)).status, 'placed');
    assert.equal(await quantity(itemB), 1, 'no line was returned');
    await setQuantity(itemA, 5);
});
