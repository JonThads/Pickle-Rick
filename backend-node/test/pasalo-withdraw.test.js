// PR-138 / FR-08: real HTTP + PostgreSQL checks for Pasalo back-out.
// Run inside the backend container with the local API running (like
// pasalo-approval.test.js). NOT runnable without the database: see the
// logic-only companion pasalo-withdraw-logic.test.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../src/config/db');
const Booking = require('../src/models/Booking');
const base = process.env.TEST_API_URL || 'http://localhost:4000';
const password = 'Disposable-withdraw-password-42';
const accounts = [];
let admin, owner, p1, p2, court;
let hour = 0;

async function api(p, actor, method = 'GET', body) {
    const response = await fetch(`${base}/api${p}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
}

before(async () => {
    for (const role of ['admin', 'player', 'player', 'player']) {
        const r = await api('/auth/register', null, 'POST', {
            fullName: 'PR-138 disposable account', email: `withdraw-${randomUUID()}@example.com`,
            password, role, location: 'Davao',
        });
        assert.equal(r.status, 201);
        accounts.push(r.body);
    }
    [admin, owner, p1, p2] = accounts;
    const r = await api('/courts', admin, 'POST', {
        name: `PR-138 ${randomUUID()}`, address: 'Test only', location: 'Davao', hourlyRatePhp: 300, approvalType: 'auto',
    });
    assert.equal(r.status, 201);
    court = r.body.court;
});

after(async () => {
    // Deleting the accounts cascades to bookings and booking_players.
    try {
        for (const actor of accounts) {
            assert.equal((await api('/auth/me', actor, 'DELETE', { password })).status, 200);
        }
    } finally { await pool.end(); }
});

// A booking on a future date unless `date` says otherwise (past = already started).
async function fixture(date = '2099-01-01') {
    const created = await api('/bookings', owner, 'POST', { courtId: court.id, bookingDate: date, startHour: hour++ % 24 });
    assert.equal(created.status, 201);
    const booking = created.body.booking;
    const join = await api(`/bookings/${booking.id}/join`, p1, 'POST');
    assert.equal(join.status, 201);
    return { booking, request: join.body.joinRequest };
}
const withdraw = (request, actor = p1) => api(`/bookings/join-requests/${request.id}/withdraw`, actor, 'PATCH');
const decide = (request, approve = true) => api(`/bookings/join-requests/${request.id}`, owner, 'PATCH', { approve });
const row = async id => (await pool.query('SELECT * FROM booking_players WHERE id = $1', [id])).rows[0];

test('pending withdrawal: requester only, leaves the owner list, repeat is 409', async () => {
    const { request } = await fixture();
    assert.equal((await withdraw(request, null)).status, 401);
    assert.equal((await withdraw(request, owner)).status, 403);
    assert.equal((await withdraw(request, p2)).status, 403);
    assert.equal((await row(request.id)).status, 'pending');
    const ok = await withdraw(request);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.joinRequest.status, 'withdrawn');
    assert.ok((await row(request.id)).withdrawn_at);
    assert.equal((await withdraw(request)).status, 409);
    const incoming = await api('/bookings/join-requests/incoming', owner);
    assert.ok(!incoming.body.joinRequests.some(r => r.id === request.id));
    assert.equal((await decide(request)).status, 409, 'withdrawal first: approval fails');
});

test('approved departure frees one seat and shows only the count; re-request keeps withdrawn_at', async () => {
    const { booking, request } = await fixture();
    assert.equal((await decide(request)).status, 200);
    const before = (await api(`/courts/${court.id}/availability?date=2099-01-01`, p1)).body.slots.find(s => s.bookingId === booking.id);
    assert.equal(before.playerCount, 2);
    assert.equal((await withdraw(request)).status, 200);
    const after = (await api(`/courts/${court.id}/availability?date=2099-01-01`, p1)).body.slots.find(s => s.bookingId === booking.id);
    assert.equal(after.playerCount, 1);
    assert.equal(after.players, undefined);
    assert.equal(after.ownerName, undefined);
    const first = (await row(request.id)).withdrawn_at;

    const again = await api(`/bookings/${booking.id}/join`, p1, 'POST');
    assert.equal(again.status, 201);
    assert.equal(again.body.joinRequest.id, request.id, 'same row reused');
    assert.equal(again.body.joinRequest.status, 'pending');
    assert.equal((await api(`/bookings/${booking.id}/join`, p1, 'POST')).status, 409, 'duplicate re-request');
    assert.equal((await decide(request)).status, 200);
    assert.deepEqual((await row(request.id)).withdrawn_at, first, 'timestamp survives re-request and approval');
    assert.equal((await withdraw(request)).status, 200);
    assert.ok((await row(request.id)).withdrawn_at >= first, 'next withdrawal replaces it');
});

test('disapproved cannot withdraw or ask again; started booking rejects withdrawal without mutation', async () => {
    const { booking, request } = await fixture();
    assert.equal((await decide(request, false)).status, 200);
    assert.equal((await withdraw(request)).status, 409);
    assert.equal((await api(`/bookings/${booking.id}/join`, p1, 'POST')).status, 409);

    const started = await fixture('2020-01-01');
    assert.equal((await decide(started.request)).status, 200);
    assert.equal((await withdraw(started.request)).status, 409);
    const unchanged = await row(started.request.id);
    assert.equal(unchanged.status, 'approved');
    assert.equal(unchanged.withdrawn_at, null);
});

test('deadline boundary: strictly before the start only (pinned clock, Asia/Manila)', async () => {
    const { booking } = await fixture(); // 2099-01-01 at some hour H
    const client = await pool.connect();
    try {
        const h = String(booking.start_hour).padStart(2, '0');
        const start = new Date(`2099-01-01T${h}:00:00+08:00`);
        assert.equal(await Booking.isBeforeStart(client, booking.id, new Date(start - 1000).toISOString()), true);
        assert.equal(await Booking.isBeforeStart(client, booking.id, start.toISOString()), false);
        assert.equal(await Booking.isBeforeStart(client, booking.id, new Date(+start + 1000).toISOString()), false);
    } finally { client.release(); }
});

test('two simultaneous withdrawals: exactly one succeeds; approval racing withdrawal ends withdrawn', async () => {
    const { request } = await fixture();
    const results = await Promise.all([withdraw(request), withdraw(request)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);

    const race = await fixture();
    const mixed = await Promise.all([decide(race.request), withdraw(race.request)]);
    const final = (await row(race.request.id)).status;
    // Approval first -> both 200; withdrawal first -> approval 409. Either way: withdrawn.
    assert.equal(final, 'withdrawn');
    assert.equal(mixed[1].status, 200);
    assert.ok([200, 409].includes(mixed[0].status));
});

// The CI backend container mounts only backend-node/, so db/schema.sql is not
// there (it is at /usr/src/db/schema.sql relative to this file). Run this test
// from a full checkout, or point SCHEMA_SQL_PATH at the file; otherwise skip
// visibly. The upgrade is also covered by the populated-upgrade evidence in
// the PR and README.
const schemaPath = process.env.SCHEMA_SQL_PATH || path.join(__dirname, '../../db/schema.sql');
const schemaSkip = fs.existsSync(schemaPath) ? false : `schema file not found at ${schemaPath}`;

test('schema upgrade is repeatable and keeps data and uniqueness', { skip: schemaSkip }, async () => {
    const { request } = await fixture();
    const sql = fs.readFileSync(schemaPath, 'utf8');
    for (let i = 0; i < 2; i++) await pool.query(sql);
    assert.equal((await row(request.id)).status, 'pending');
    const unique = await pool.query(
        `SELECT 1 FROM pg_constraint WHERE conrelid = 'booking_players'::regclass AND contype = 'u'`
    );
    assert.ok(unique.rowCount >= 1);
});
