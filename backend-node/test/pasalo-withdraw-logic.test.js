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
let state, calls;

beforeEach(() => {
    state = {
        booking: { id: 'b1', booked_by: 'owner', status: 'approved' },
        request: { id: 'r1', player_id: ME, status: 'approved' },
        beforeStart: true, approvedCount: 3,
    };
    calls = [];
    Booking.withLockedJoinRequest = async (id, decide) =>
        decide({ client: {}, booking: id === 'r1' ? state.booking : null, joinRequest: id === 'r1' ? state.request : null });
    Booking.isBeforeStart = async () => state.beforeStart;
    Booking.withdrawJoinRequest = async () => {
        calls.push('withdraw');
        if (!['pending', 'approved'].includes(state.request.status)) return null;
        state.request = { ...state.request, status: 'withdrawn', withdrawn_at: 'now' };
        return state.request;
    };
});

async function withdraw(userId = ME, id = 'r1') {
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
    assert.equal((await withdraw(ME, 'nope')).status, 404);
    assert.deepEqual(calls, []);
    assert.equal(state.request.status, 'approved');
});

test('ARG-01: an owner-owned request (player = owner) cannot be withdrawn, and the owner cannot ask to join', async () => {
    state.request = { id: 'r1', player_id: 'owner', status: 'pending' };
    assert.equal((await withdraw('owner')).status, 403);
    assert.deepEqual(calls, []);
    assert.equal(state.request.status, 'pending');

    Booking.findBookingById = async () => state.booking;
    Booking.requestToJoinBooking = async () => { calls.push('insert'); return {}; };
    let out;
    const res = { status(code) { out = { status: code }; return { json: body => { out.body = body; } }; } };
    for (let i = 0; i < 2; i++) { // repeated use gives the same answer
        await controller.requestToJoin({ params: { id: 'b1' }, user: { id: 'owner' } }, res, e => { throw e; });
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
        await controller.requestToJoin({ params: { id: 'b1' }, user: { id: ME } }, res, e => { throw e; });
        return out;
    };
    Booking.findBookingById = async () => state.booking;
    Booking.countApprovedPlayers = async () => state.approvedCount;
    Booking.findJoinRequestsByPlayerForBookings = async () => [{ booking_id: 'b1', status: state.request.status }];
    Booking.reRequestAfterWithdrawal = async () => {
        calls.push('re-request');
        return { joinRequest: { id: 'r1', status: 'pending', withdrawn_at: 'kept' } };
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
