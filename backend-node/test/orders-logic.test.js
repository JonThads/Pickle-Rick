// PR-19 / BR-07 / FR-05 / NFR-02: order controller rules without PostgreSQL.
// The Order and Court models are stubbed through the require cache (same
// approach as court-cities.test.js); the SQL itself is covered by orders.test.js.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modelPath = (name) => require.resolve(path.join('..', 'src', 'models', name));
const ADMIN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const COURT = '33333333-3333-4333-8333-333333333333';
const ORDER = '44444444-4444-4444-8444-444444444444';

const state = {};
beforeEach(() => {
    Object.assign(state, {
        calls: [], order: { id: ORDER, court_id: COURT, status: 'placed' },
        courts: { [COURT]: { id: COURT, admin_id: ADMIN } }, pickupResult: undefined, failure: null,
    });
});

require.cache[modelPath('Court')] = {
    id: modelPath('Court'), filename: modelPath('Court'), loaded: true,
    exports: { findCourtById: async (id) => state.courts[id] || null },
};
require.cache[modelPath('Order')] = {
    id: modelPath('Order'), filename: modelPath('Order'), loaded: true,
    exports: {
        findOrdersByPlayer: async (id) => { state.calls.push(['player', id]); return []; },
        findOrdersByCourt: async (id) => { state.calls.push(['court', id]); return []; },
        findOrderById: async () => state.order,
        settleOrder: async (id, courtId, status) => {
            state.calls.push([status, id, courtId]);
            if (state.failure) throw state.failure;
            return state.pickupResult === undefined ? { ...state.order, status } : state.pickupResult;
        },
    },
};
const controller = require('../src/controllers/orderController');

function call(handler, req) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(body) { resolve({ status: this.statusCode, body }); } };
        handler(req, res, reject);
    });
}
const patch = (body, user = { id: ADMIN, role: 'admin' }, id = ORDER) =>
    call(controller.updateOrderStatus, { params: { id }, body, user });

test('player list uses the JWT id and ignores a client-supplied player id', async () => {
    const r = await call(controller.listMyOrders, {
        user: { id: OTHER, role: 'player' }, query: { playerId: ADMIN }, body: { playerId: ADMIN }, params: {},
    });
    assert.deepEqual(r, { status: 200, body: { orders: [] } });
    assert.deepEqual(state.calls, [['player', OTHER]]);
});

test('court list: malformed 400, unknown 404, other admin 403, owner 200 (empty array)', async () => {
    const list = (courtId, id = ADMIN) => call(controller.listCourtOrders, { params: { courtId }, user: { id, role: 'admin' } });
    assert.equal((await list('nope')).status, 400);
    assert.equal((await list(OTHER)).status, 404);
    assert.equal((await list(COURT, OTHER)).status, 403);
    assert.equal(state.calls.length, 0, 'no order query ran for a refused request');
    assert.deepEqual((await list(COURT)).body, { orders: [] });
});

test('pickup: success returns the updated order and uses the stored court id', async () => {
    const r = await patch({ status: 'picked_up', courtId: OTHER });
    assert.equal(r.status, 200);
    assert.equal(r.body.order.status, 'picked_up');
    assert.deepEqual(state.calls, [['picked_up', ORDER, COURT]]);
});

test('pickup: precedence 400 id, 404 order, 403 owner, 400 status, 409 state', async () => {
    assert.equal((await patch({}, undefined, 'bad')).status, 400);
    state.order = null;
    assert.equal((await patch({})).status, 404);
    state.order = { id: ORDER, court_id: COURT, status: 'picked_up' };
    // Not the owner AND a bad status AND a final order: ownership comes first.
    assert.equal((await patch({ status: 'bogus' }, { id: OTHER, role: 'admin' })).status, 403);
    // Owner, bad status, final order: status validation comes before the state check.
    assert.equal((await patch({ status: 'bogus' })).status, 400);
    assert.equal((await patch(undefined)).status, 400);
    assert.equal((await patch({ status: 'placed' })).status, 409, 'a final order never goes back');
    assert.equal((await patch({ status: 'picked_up' })).status, 409);
    state.order.status = 'cancelled';
    assert.equal((await patch({ status: 'placed' })).status, 409);
    state.order.status = 'placed';
    assert.deepEqual((await patch({ status: 'placed' })).body, { error: 'Order is already placed' });
    assert.equal(state.calls.length, 0, 'no update ran for any refused request');
});

test('pickup: cancelled order is 409, and a lost race (no row updated) is 409; repeat use is stable', async () => {
    state.order.status = 'cancelled';
    assert.equal((await patch({ status: 'picked_up' })).status, 409);
    state.order.status = 'placed';
    state.pickupResult = null; // another request won between the read and the UPDATE
    assert.equal((await patch({ status: 'picked_up' })).status, 409);
    assert.equal((await patch({ status: 'picked_up' })).status, 409);
});

test('cancel (PR-23): placed succeeds; a picked up or cancelled order is 409; stock overflow is 409', async () => {
    assert.equal((await patch({ status: 'cancelled' })).body.order.status, 'cancelled');
    assert.deepEqual(state.calls, [['cancelled', ORDER, COURT]]);
    state.failure = Object.assign(new Error('integer out of range'), { code: '22003' });
    assert.equal((await patch({ status: 'cancelled' })).status, 409);
    state.calls = [];
    for (const status of ['picked_up', 'cancelled']) {
        state.order.status = status;
        assert.equal((await patch({ status: 'cancelled' })).status, 409);
    }
    assert.equal(state.calls.length, 0, 'a final order is never sent to the database');
});

test('database failures go to next() and are not turned into other statuses', async () => {
    state.order = undefined;
    require.cache[modelPath('Order')].exports.findOrderById = async () => { throw new Error('db down'); };
    await assert.rejects(patch({ status: 'picked_up' }), /db down/);
});
