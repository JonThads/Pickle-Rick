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
    // QA L2: push the stored timestamp into the past so only a real replacement can be greater.
    await pool.query("UPDATE booking_players SET withdrawn_at = '2000-01-01T00:00:00Z' WHERE id = $1", [request.id]);
    assert.equal((await withdraw(request)).status, 200);
    assert.ok((await row(request.id)).withdrawn_at > new Date('2000-01-01T00:00:00Z'), 'next withdrawal replaces it');
});

test('ARG-02: a delayed decision on the old request cannot hit the re-request', async () => {
    const { booking, request } = await fixture();
    const shown = (await row(request.id)).requested_at.toISOString(); // the generation the owner loaded
    assert.equal((await withdraw(request)).status, 200);
    assert.equal((await api(`/bookings/${booking.id}/join`, p1, 'POST')).status, 201);
    const stale = await api(`/bookings/join-requests/${request.id}`, owner, 'PATCH', { approve: false, requestedAt: shown });
    assert.equal(stale.status, 409);
    assert.equal((await row(request.id)).status, 'pending', 'new request untouched');
    const fresh = (await row(request.id)).requested_at.toISOString();
    assert.equal((await api(`/bookings/join-requests/${request.id}`, owner, 'PATCH', { approve: true, requestedAt: fresh })).status, 200);
});

test('ARG-04: a stale withdrawal cannot cancel a newer approved request', async () => {
    const { booking, request } = await fixture();
    const shown = (await row(request.id)).requested_at.toISOString(); // pending request the stale tab showed
    assert.equal((await withdraw(request)).status, 200);
    assert.equal((await api(`/bookings/${booking.id}/join`, p1, 'POST')).status, 201);
    assert.equal((await decide(request)).status, 200); // owner approves the re-request
    const stale = await api(`/bookings/join-requests/${request.id}/withdraw`, p1, 'PATCH', { requestedAt: shown });
    assert.equal(stale.status, 409);
    assert.equal((await row(request.id)).status, 'approved', 'new membership untouched');
    assert.equal((await api(`/bookings/join-requests/${request.id}/withdraw`, p1, 'PATCH', { requestedAt: 'yesterday' })).status, 400);
    const fresh = (await row(request.id)).requested_at.toISOString();
    assert.equal((await api(`/bookings/join-requests/${request.id}/withdraw`, p1, 'PATCH', { requestedAt: fresh })).status, 200);
});

test('ARG-03: malformed ids are 400 and never reach PostgreSQL', async () => {
    assert.equal((await api('/bookings/join-requests/not-a-uuid/withdraw', p1, 'PATCH')).status, 400);
    assert.equal((await api('/bookings/join-requests/not-a-uuid', owner, 'PATCH', { approve: true })).status, 400);
    assert.equal((await api('/bookings/not-a-uuid/join', p1, 'POST')).status, 400);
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

test('schema upgrade: populated legacy table keeps rows, exact unique pair, unrelated checks (ARG-05/07)', { skip: schemaSkip }, async () => {
    // Work in a throwaway schema so the dev data is never touched. search_path
    // holds ONLY that schema, so schema.sql builds every table inside it.
    const sql = fs.readFileSync(schemaPath, 'utf8');
    const scratch = `pr138_upgrade_${randomUUID().replace(/-/g, '')}`;
    const c = await pool.connect();
    try {
        await c.query(`CREATE SCHEMA ${scratch}`);
        await c.query(`SET search_path TO ${scratch}`);
        await c.query(sql); // fresh install
        // Rewind booking_players to its pre-PR-138 shape and add an unrelated
        // CHECK that mentions both status and withdrawn (must survive).
        await c.query('ALTER TABLE booking_players DROP COLUMN withdrawn_at');
        await c.query('ALTER TABLE booking_players DROP CONSTRAINT booking_players_status_check');
        await c.query(`ALTER TABLE booking_players ADD CONSTRAINT legacy_status_check
                       CHECK (status IN ('pending', 'approved', 'disapproved'))`);
        await c.query(`ALTER TABLE booking_players ADD CONSTRAINT keep_me
                       CHECK (status <> 'withdrawn' OR requested_at IS NOT NULL)`);
        const u = (await c.query(
            `INSERT INTO users (full_name, email, password_hash, role)
             VALUES ('a','a@x.test','h','admin'),('b','b@x.test','h','player') RETURNING id`)).rows;
        const ct = (await c.query(
            `INSERT INTO courts (admin_id, name, address, location, hourly_rate_php)
             VALUES ($1,'c','a','l',1) RETURNING id`, [u[0].id])).rows[0];
        const bk = (await c.query(
            `INSERT INTO bookings (court_id, booked_by, booking_date, start_hour, status)
             VALUES ($1,$2,'2099-01-01',9,'approved') RETURNING id`, [ct.id, u[0].id])).rows[0];
        const bp = (await c.query(
            `INSERT INTO booking_players (booking_id, player_id, status)
             VALUES ($1,$2,'disapproved') RETURNING id`, [bk.id, u[1].id])).rows[0];

        for (let i = 0; i < 3; i++) await c.query(sql); // upgrade, then repeat

        const kept = (await c.query('SELECT status, withdrawn_at FROM booking_players WHERE id = $1', [bp.id])).rows[0];
        assert.equal(kept.status, 'disapproved');
        assert.equal(kept.withdrawn_at, null);
        // Exactly one unique constraint, on exactly (booking_id, player_id).
        const uniq = await c.query(
            `SELECT array_agg(a.attname ORDER BY a.attname) AS cols
             FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
             WHERE k.conrelid = 'booking_players'::regclass AND k.contype = 'u' GROUP BY k.oid`);
        assert.deepEqual(uniq.rows.map(r => r.cols), [['booking_id', 'player_id']]);
        await assert.rejects(
            c.query('INSERT INTO booking_players (booking_id, player_id) VALUES ($1,$2)', [bk.id, u[1].id]), /unique/i);
        // 'withdrawn' is now allowed, junk still is not, the unrelated CHECK is kept.
        await c.query(`UPDATE booking_players SET status = 'withdrawn', withdrawn_at = NOW() WHERE id = $1`, [bp.id]);
        await assert.rejects(c.query(`UPDATE booking_players SET status = 'bogus' WHERE id = $1`, [bp.id]), /check/i);
        const names = (await c.query(
            `SELECT conname FROM pg_constraint WHERE conrelid = 'booking_players'::regclass AND contype = 'c'`)).rows.map(r => r.conname);
        assert.ok(names.includes('keep_me'));
        assert.ok(!names.includes('legacy_status_check'));
    } finally {
        await c.query('RESET search_path').catch(() => {});
        await c.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`).catch(() => {});
        c.release();
    }
});

test('ARG-01..04/06: owner self-join, cancelled flags, outgoing fields, ineligible re-request, owner list', async () => {
    // Owner cannot ask to join their own booking (409), repeatedly; nothing stored.
    const { booking, request } = await fixture();
    const ownerId = owner.user.id;
    for (let i = 0; i < 2; i++) assert.equal((await api(`/bookings/${booking.id}/join`, owner, 'POST')).status, 409);
    assert.equal((await pool.query(
        'SELECT 1 FROM booking_players WHERE booking_id = $1 AND player_id = $2', [booking.id, ownerId])).rowCount, 0);
    // A row the owner holds on their own booking (forced in via SQL) still cannot be withdrawn.
    const ownRow = (await pool.query(
        'INSERT INTO booking_players (booking_id, player_id) VALUES ($1, $2) RETURNING id', [booking.id, ownerId])).rows[0];
    assert.equal((await withdraw(ownRow, owner)).status, 403);
    assert.equal((await row(ownRow.id)).status, 'pending');
    await pool.query('DELETE FROM booking_players WHERE id = $1', [ownRow.id]);

    // Outgoing list: server-supplied booking status, start instant and can_withdraw.
    const find = async () => (await api('/bookings/join-requests/outgoing', p1)).body.joinRequests.find(r => r.id === request.id);
    let out = await find();
    assert.equal(out.booking_status, 'approved');
    assert.equal(out.can_withdraw, true);
    const h = String(booking.start_hour).padStart(2, '0');
    assert.equal(new Date(out.starts_at).getTime(), new Date(`2099-01-01T${h}:00:00+08:00`).getTime());
    // The owner's views never show withdrawal times, even after a re-request.
    assert.equal((await withdraw(request)).status, 200);
    assert.equal((await api(`/bookings/${booking.id}/join`, p1, 'POST')).status, 201);
    const incoming = (await api('/bookings/join-requests/incoming', owner)).body.joinRequests.find(r => r.id === request.id);
    assert.ok(incoming);
    assert.equal(incoming.withdrawn_at, undefined);
    assert.equal((await decide(request, true)).body.joinRequest.withdrawn_at, undefined);

    // Cancelled booking: no withdrawal offered, mutation refused.
    assert.equal((await api(`/bookings/${booking.id}/cancel`, owner, 'PATCH')).status, 200);
    out = await find();
    assert.equal(out.booking_status, 'cancelled');
    assert.equal(out.can_withdraw, false);
    assert.equal((await withdraw(request)).status, 409);

    // Started booking (2020) + withdrawn row: availability must not offer Join again.
    const old = await fixture('2020-01-01');
    await pool.query(`UPDATE booking_players SET status = 'withdrawn', withdrawn_at = NOW() WHERE id = $1`, [old.request.id]);
    const slot = (await api(`/courts/${court.id}/availability?date=2020-01-01`, p1)).body.slots.find(s => s.bookingId === old.booking.id);
    assert.equal(slot.status, 'mine-join-withdrawn');
    assert.equal(slot.canRequestAgain, false);
    assert.equal(slot.players, undefined);
    // Future booking with a free seat: Join is offered again.
    const fut = await fixture();
    assert.equal((await withdraw(fut.request)).status, 200);
    const open = (await api(`/courts/${court.id}/availability?date=2099-01-01`, p1)).body.slots.find(s => s.bookingId === fut.booking.id);
    assert.equal(open.status, 'approved');
    assert.equal(open.canRequestAgain, true);
});
