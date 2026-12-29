// PR-138 / FR-08: controller decision logic for withdrawing a Pasalo request,
// with the model stubbed - needs no database. The real-PostgreSQL race and
// upgrade checks are in pasalo-withdraw.test.js.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// pg is not needed here: give the model a pool that fails if touched.
const realLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === '../config/db') return { connect() { throw new Error('db touched'); }, query() { throw new Error('db touched'); } };
    return realLoad.call(this, request, ...rest);
};
const Booking = require('../src/models/Booking');
const controller = require('../src/controllers/bookingController');
Module._load = realLoad;

const ME = 'player-1';
const R1 = '11111111-1111-4111-8111-111111111111';
const B1 = '22222222-2222-4222-8222-222222222222';
let state, calls;

beforeEach(() => {
    state = {
        booking: { id: B1, booked_by: 'owner', status: 'approved' },
        request: { id: R1, player_id: ME, status: 'approved' },
        beforeStart: true, approvedCount: 3,
    };
    calls = [];
    Booking.withLockedJoinRequest = async (id, decide) =>
        decide({ client: {}, booking: id === R1 ? state.booking : null, joinRequest: id === R1 ? state.request : null });
    Booking.isBeforeStart = async () => state.beforeStart;
    Booking.withdrawJoinRequest = async () => {
        calls.push('withdraw');
        if (!['pending', 'approved'].includes(state.request.status)) return null;
        state.request = { ...state.request, status: 'withdrawn', withdrawn_at: 'now' };
        return state.request;
    };
});

async function withdraw(userId = ME, id = R1) {
    let out;
    const res = { status(code) { out = { status: code }; return { json: body => { out.body = body; } }; } };
    await controller.withdrawJoinRequest({ params: { joinRequestId: id }, user: { id: userId } }, res, e => { throw e; });
    return out;
}

test('pending and approved requests can be withdrawn by their requester', async () => {
    for (const status of ['pending', 'approved']) {
        state.request.status = status;
        const out = await withdraw();
        assert.equal(out.status, 200);
        assert.equal(out.body.joinRequest.status, 'withdrawn');
        assert.ok(out.body.joinRequest.withdrawn_at);
    }
});

test('owner, strangers and unknown ids are refused without mutation', async () => {
    assert.equal((await withdraw('owner')).status, 403);
    assert.equal((await withdraw('someone-else')).status, 403);
    assert.equal((await withdraw(ME, '00000000-0000-4000-8000-0000000000ff')).status, 404);
    assert.deepEqual(calls, []);
    assert.equal(state.request.status, 'approved');
});

test('ARG-01: an owner-owned request (player = owner) cannot be withdrawn, and the owner cannot ask to join', async () => {
    state.request = { id: R1, player_id: 'owner', status: 'pending' };
    assert.equal((await withdraw('owner')).status, 403);
    assert.deepEqual(calls, []);
    assert.equal(state.request.status, 'pending');

    Booking.findBookingById = async () => state.booking;
    Booking.requestToJoinBooking = async () => { calls.push('insert'); return {}; };
    let out;
    const res = { status(code) { out = { status: code }; return { json: body => { out.body = body; } }; } };
    for (let i = 0; i < 2; i++) { // repeated use gives the same answer
        await controller.requestToJoin({ params: { id: B1 }, user: { id: 'owner' } }, res, e => { throw e; });
        assert.equal(out.status, 409);
    }
    assert.deepEqual(calls, []);
});

test('disapproved and withdrawn requests are rejected; repeat withdrawal is 409', async () => {
    for (const status of ['disapproved', 'withdrawn']) {
        state.request.status = status;
        assert.equal((await withdraw()).status, 409);
    }
    state.request.status = 'pending';
    assert.equal((await withdraw()).status, 200);
    assert.equal((await withdraw()).status, 409, 'second withdrawal of the same request');
    assert.equal(calls.length, 1);
});

test('start time or later, and non-approved bookings, reject without mutation', async () => {
    state.beforeStart = false;
    assert.equal((await withdraw()).status, 409);
    state.beforeStart = true;
    for (const status of ['cancelled', 'pending']) {
        state.booking.status = status;
        assert.equal((await withdraw()).status, 409);
    }
    assert.deepEqual(calls, []);
    assert.equal(state.request.status, 'approved');
});

test('re-request: only a withdrawn player may ask again; a disapproved player may not', async () => {
    const respond = async () => {
        let out;
        const res = { status(code) { out = { status: code }; return { json: body => { out.body = body; } }; } };
        await controller.requestToJoin({ params: { id: B1 }, user: { id: ME } }, res, e => { throw e; });
        return out;
    };
    Booking.findBookingById = async () => state.booking;
    Booking.countApprovedPlayers = async () => state.approvedCount;
    Booking.findJoinRequestsByPlayerForBookings = async () => [{ booking_id: B1, status: state.request.status }];
    Booking.reRequestAfterWithdrawal = async () => {
        calls.push('re-request');
        return { joinRequest: { id: R1, status: 'pending', withdrawn_at: 'kept' } };
    };

    state.request.status = 'disapproved';
    assert.equal((await respond()).status, 409);
    state.request.status = 'pending';
    assert.equal((await respond()).status, 409);
    assert.deepEqual(calls, []);

    state.request.status = 'withdrawn';
    const out = await respond();
    assert.equal(out.status, 201);
    assert.equal(out.body.joinRequest.withdrawn_at, 'kept');

    for (const [error, status] of [['started', 409], ['full', 409], ['booking-unavailable', 409], ['not-found', 404]]) {
        Booking.reRequestAfterWithdrawal = async () => ({ error });
        assert.equal((await respond()).status, status, error);
    }
});

// ---- Review fixes (Argus ARG-02 / ARG-03) ----------------------------------

function call(handler, req) {
    let out;
    const res = { status(code) { out = { status: code }; return { json: body => { out.body = body; } }; } };
    return Promise.resolve(handler(req, res, e => { throw e; })).then(() => out);
}

test('ARG-03: malformed ids get 400 before any lock or query, on every join-request route', async () => {
    let locked = 0;
    Booking.withLockedJoinRequest = async () => { locked++; return { status: 200, body: {} }; };
    Booking.findBookingById = async () => { locked++; return null; };
    for (const bad of ['not-a-uuid', "1' OR '1'='1", '123', 'r1']) {
        for (let i = 0; i < 2; i++) { // repeated use, same answer
            assert.equal((await withdraw(ME, bad)).status, 400, bad);
            const decide = await call(controller.respondToJoinRequest,
                { params: { joinRequestId: bad }, body: { approve: true }, user: { id: 'owner' } });
            assert.equal(decide.status, 400, bad);
            const join = await call(controller.requestToJoin, { params: { id: bad }, user: { id: ME } });
            assert.equal(join.status, 400, bad);
        }
    }
    assert.equal(locked, 0, 'no lock or query for a malformed id');
});

test('ARG-04/ARG-06: a withdrawal made on an older request generation is refused with 409; bad timestamps are 400', async () => {
    const shown = '2030-01-01T10:00:00.123Z'; // the request the stale tab displayed
    // Withdrawn and re-requested (and approved) since: same row id, new requested_at.
    state.request = { id: R1, player_id: ME, status: 'approved', requested_at: new Date('2030-01-01T12:00:00.456Z') };
    const send = async (body) => {
        let out;
        const res = { status(code) { out = { status: code }; return { json: b => { out.body = b; } }; } };
        await controller.withdrawJoinRequest({ params: { joinRequestId: R1 }, body, user: { id: ME } }, res, e => { throw e; });
        return out;
    };
    for (let i = 0; i < 2; i++) { // repeated use, same answer, nothing changed
        assert.equal((await send({ requestedAt: shown })).status, 409, 'stale withdrawal');
    }
    assert.deepEqual(calls, []);
    assert.equal(state.request.status, 'approved', 'newer approval untouched');

    for (const bad of ['yesterday', 'Jan 1 2030', '2030-01-01', '1893499200000', 12345, {}, []]) {
        assert.equal((await send({ requestedAt: bad })).status, 400, String(bad));
    }
    assert.deepEqual(calls, [], 'invalid input never reaches the model');

    // The current generation succeeds (also with a microsecond fraction).
    assert.equal((await send({ requestedAt: '2030-01-01T12:00:00.456789Z' })).status, 200);
    assert.deepEqual(calls, ['withdraw']);
});

test('ARG-02: an owner decision made on an older request generation is refused with 409', async () => {
    const shown = '2030-01-01T10:00:00.123Z'; // what the owner's dashboard loaded
    // The row has since been withdrawn and re-requested (new requested_at).
    state.request = { id: R1, player_id: ME, status: 'pending', requested_at: new Date('2030-01-01T12:00:00.456Z') };
    Booking.countApprovedPlayers = async () => 0;
    let responded = 0;
    Booking.respondToJoinRequest = async () => { responded++; return { id: R1, status: 'approved' }; };
    const decide = (body) => call(controller.respondToJoinRequest,
        { params: { joinRequestId: R1 }, body, user: { id: 'owner' } });

    for (const approve of [true, false]) {
        assert.equal((await decide({ approve, requestedAt: shown })).status, 409, 'stale decision');
    }
    assert.equal(responded, 0, 'stale decision changed nothing');

    // The current generation is accepted.
    assert.equal((await decide({ approve: true, requestedAt: '2030-01-01T12:00:00.456Z' })).status, 200);
    assert.equal(responded, 1);

    // Garbage is a 400, not a 500 or a silent pass.
    for (const bad of ['yesterday', 12345, {}]) {
        assert.equal((await decide({ approve: true, requestedAt: bad })).status, 400, String(bad));
    }
    // ARG-06: only strict ISO timestamps, not anything Date can parse.
    for (const bad of ['Jan 1 2030', '2030-01-01', '1893499200000']) {
        assert.equal((await decide({ approve: true, requestedAt: bad })).status, 400, bad);
    }
});
