// PR-33 / FR-13: real HTTP + PostgreSQL regressions for in-app notifications.
// Like booking-defects.test.js, run inside the backend container against a
// disposable Compose database (`docker compose exec -T backend-node npm test`).
// Not runnable without the stack; notifications-logic.test.js covers the same
// flows offline against an in-memory fake.
const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const pool = require('../src/config/db');
const User = require('../src/models/User');

const base = process.env.TEST_API_URL || 'http://localhost:4000';
const password = 'Disposable-test-password-42';
// Far-future / far-past dates keep the tests independent of today's date.
const FUTURE = '2099-01-01';
const PAST = '2020-01-01';
let accounts;
let admin, player, competitor, third, court;
let deletedIds;

async function api(path, actor, method = 'GET', body) {
    const response = await fetch(`${base}/api${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
    accounts = [];
    deletedIds = new Set();
    for (const role of ['admin', 'player', 'player', 'player']) {
        const result = await api('/auth/register', null, 'POST', {
            fullName: 'Disposable notification account', email: `notif-${randomUUID()}@example.com`,
            password, role, location: 'Davao',
        });
        assert.equal(result.status, 201);
        accounts.push(result.body);
    }
    [admin, player, competitor, third] = accounts;
    const result = await api('/courts', admin, 'POST', {
        name: `Notify ${randomUUID()}`, address: 'Test only', location: 'Davao',
        hourlyRatePhp: 300, approvalType: 'manual',
    });
    assert.equal(result.status, 201);
    court = result.body.court;
});

afterEach(async () => {
    // Only delete our own uniquely named accounts; skip ones a test already deleted.
    const remaining = accounts.filter((a) => !deletedIds.has(a.user.id));
    const results = await Promise.all(remaining.map((a) => api('/auth/me', a, 'DELETE', { password })));
    for (const result of results) assert.equal(result.status, 200, 'test account cleanup');
});
after(async () => { await pool.end(); });

const book = (actor, startHour = 9, date = FUTURE) =>
    api('/bookings', actor, 'POST', { courtId: court.id, bookingDate: date, startHour });
const inbox = async (actor) => (await api('/notifications', actor)).body;

test('approval notifies the approved player and every cancelled competitor once', async () => {
    const winner = await book(player);
    await book(competitor);
    await book(third);
    assert.equal((await api(`/bookings/${winner.body.booking.id}/approve`, admin, 'PATCH')).status, 200);
    const [p, c, t] = await Promise.all([inbox(player), inbox(competitor), inbox(third)]);
    assert.deepEqual(p.notifications.map((n) => n.type), ['booking_approved']);
    assert.deepEqual(c.notifications.map((n) => n.type), ['booking_cancelled']);
    assert.deepEqual(t.notifications.map((n) => n.type), ['booking_cancelled']);
    assert.equal(p.unreadCount, 1);
    assert.match(c.notifications[0].message, new RegExp(`${court.name}.*${FUTURE}.*9:00 AM - 10:00 AM.*Reason:`));
    // Repeating the approval is rejected and adds nothing.
    assert.equal((await api(`/bookings/${winner.body.booking.id}/approve`, admin, 'PATCH')).status, 409);
    assert.equal((await inbox(player)).notifications.length, 1);
});

test('concurrent approvals of the same booking create exactly one notification', async () => {
    const winner = await book(player);
    await book(competitor);
    const results = await Promise.all([1, 2, 3].map(() => api(`/bookings/${winner.body.booking.id}/approve`, admin, 'PATCH')));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal((await inbox(player)).notifications.length, 1);
    assert.equal((await inbox(competitor)).notifications.length, 1);
});

test('auto-approved booking creates no notification', async () => {
    await pool.query("UPDATE courts SET approval_type = 'auto' WHERE id = $1", [court.id]);
    assert.equal((await book(player)).status, 201);
    assert.equal((await inbox(player)).notifications.length, 0);
});

test('admin cancel notifies the player; player self-cancel and repeated admin cancel add nothing', async () => {
    const own = await book(player, 9);
    assert.equal((await api(`/bookings/${own.body.booking.id}/cancel`, player, 'PATCH')).status, 200);
    assert.equal((await inbox(player)).notifications.length, 0);

    const other = await book(player, 10);
    const path = `/bookings/${other.body.booking.id}/cancel`;
    assert.equal((await api(path, admin, 'PATCH')).status, 200);
    assert.equal((await api(path, admin, 'PATCH')).status, 200);
    const after = await inbox(player);
    assert.equal(after.notifications.length, 1);
    assert.match(after.notifications[0].message, /10:00 AM - 11:00 AM was cancelled\. Reason: cancelled by the court admin\./);
});

test('failure while writing a notification rolls the approval back', async () => {
    const winner = await book(player);
    await book(competitor);
    const originalConnect = pool.connect;
    pool.connect = function (...args) {
        // pool.query() calls connect(callback) itself: leave that path alone.
        if (args.length) return originalConnect.apply(this, args);
        return originalConnect.apply(this).then((client) => {
            const query = client.query;
            const release = client.release;
            client.query = function (sql, ...rest) {
                return /INSERT INTO notifications/.test(sql) ? query.call(this, 'SELECT 1 / 0') : query.call(this, sql, ...rest);
            };
            client.release = function (...r) { client.query = query; client.release = release; return release.apply(this, r); };
            return client;
        });
    };
    let failure;
    try {
        await require('../src/controllers/bookingController').approveBooking(
            { params: { id: winner.body.booking.id }, user: admin.user },
            { json() { assert.fail('must not succeed'); }, status() { return this; } },
            (error) => { failure = error; }
        );
    } finally { pool.connect = originalConnect; }
    assert.equal(failure?.code, '22012');
    const rows = await pool.query('SELECT status FROM bookings WHERE court_id = $1 ORDER BY status', [court.id]);
    assert.deepEqual(rows.rows.map((r) => r.status), ['pending', 'pending']);
    assert.equal((await inbox(player)).notifications.length, 0);
});

test('a user can never read or change another user\'s notification', async () => {
    const booking = await book(player);
    await api(`/bookings/${booking.body.booking.id}/cancel`, admin, 'PATCH');
    const [mine] = (await inbox(player)).notifications;
    assert.equal((await api('/notifications')).status, 401);
    assert.equal((await api(`/notifications/${mine.id}/read`, competitor, 'PATCH')).status, 404);
    assert.equal((await inbox(competitor)).notifications.length, 0);
    assert.equal((await inbox(player)).unreadCount, 1);
    assert.equal((await api(`/notifications/${randomUUID()}/read`, player, 'PATCH')).status, 404);
    assert.equal((await api('/notifications/not-a-uuid/read', player, 'PATCH')).status, 404);
});

test('notifications start unread; marking read twice succeeds and the count changes once', async () => {
    for (const hour of [9, 10]) {
        const b = await book(player, hour);
        await api(`/bookings/${b.body.booking.id}/cancel`, admin, 'PATCH');
    }
    const before = await inbox(player);
    assert.equal(before.unreadCount, 2);
    assert.ok(before.notifications.every((n) => n.is_read === false));
    const id = before.notifications[0].id;
    const first = await api(`/notifications/${id}/read`, player, 'PATCH');
    const again = await api(`/notifications/${id}/read`, player, 'PATCH');
    assert.equal(first.status, 200);
    assert.equal(again.status, 200);
    assert.equal(first.body.unreadCount, 1);
    assert.equal(again.body.unreadCount, 1);
    const all = await api('/notifications/read-all', player, 'PATCH');
    assert.deepEqual([all.body.updated, all.body.unreadCount], [1, 0]);
});

test('admin deletion notifies only future pending/approved bookings; messages and own-deletion behave', async () => {
    const future = await book(player, 9, FUTURE);          // pending, future  -> notified
    const approved = await book(competitor, 11, FUTURE);   // approved, future -> notified
    await api(`/bookings/${approved.body.booking.id}/approve`, admin, 'PATCH');
    await book(third, 9, PAST);                            // finished         -> not notified
    const cancelled = await book(third, 12, FUTURE);       // cancelled        -> not notified
    await api(`/bookings/${cancelled.body.booking.id}/cancel`, third, 'PATCH');
    const beforeCompetitor = (await inbox(competitor)).notifications.length; // the approval notice
    assert.ok(future.body.booking.id);

    const result = await User.deleteUser(admin.user.id);
    // Only now is the account known to be gone; if deleteUser threw, afterEach
    // still cleans it up. (Registered before the assertions so a failing
    // assertion below cannot skip the "already deleted" bookkeeping either.)
    assert.ok(result, 'deleteUser removed the account');
    deletedIds.add(admin.user.id);
    assert.equal(result.notificationsSent, 2);

    // Court and bookings are gone, but the messages still read correctly.
    const p = await inbox(player);
    assert.equal(p.notifications.length, 1);
    assert.match(p.notifications[0].message, new RegExp(`${court.name}.*${FUTURE}.*9:00 AM - 10:00 AM.*deleted their account`));
    assert.equal((await inbox(competitor)).notifications.length, beforeCompetitor + 1);
    assert.equal((await inbox(third)).notifications.length, 0);
});

test('admin deletion boundary: a booking ending exactly now is excluded, one ending later is included', async () => {
    await book(player, 9, FUTURE);
    // The admin stays in the cleanup list: this test only probes inside a
    // transaction it rolls back, so afterEach deletes the account for real.
    // 09:00-10:00 Manila: at 10:00 sharp it has ended; one second earlier it has not.
    const exact = await pool.connect();
    try {
        await exact.query('BEGIN');
        const Notification = require('../src/models/Notification');
        assert.equal(await Notification.notifyOwnersOfDeletedAdminCourts(exact, admin.user.id, { now: new Date(`${FUTURE}T10:00:00+08:00`) }), 0);
        assert.equal(await Notification.notifyOwnersOfDeletedAdminCourts(exact, admin.user.id, { now: new Date(`${FUTURE}T09:59:59+08:00`) }), 1);
    } finally {
        await exact.query('ROLLBACK'); // leave no trace; the real deletion happens next
        exact.release();
    }
});

test('an in-flight player cancellation is not reported as an admin account deletion', async () => {
    const mine = await book(player, 9, FUTURE);
    await book(competitor, 10, FUTURE);
    // Stand in for the player's cancel request: updated, not yet committed.
    const cancelling = await pool.connect();
    let committed = false;
    try {
        await cancelling.query('BEGIN');
        await cancelling.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [mine.body.booking.id]);
        let finished = false;
        const deletion = User.deleteUser(admin.user.id).then((r) => { finished = true; return r; });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(finished, false, 'deletion waits on the row lock instead of reading stale state');
        await cancelling.query('COMMIT');
        committed = true;
        const result = await deletion;
        deletedIds.add(admin.user.id);
        assert.equal(result.notificationsSent, 1, 'only the still-active booking is reported');
    } finally {
        if (!committed) await cancelling.query('ROLLBACK'); // never leave the deletion blocked
        cancelling.release();
    }
    assert.equal((await inbox(player)).notifications.length, 0, 'self-cancelling player gets no deletion notice');
    assert.equal((await inbox(competitor)).notifications.length, 1);
});

test('a court and booking created while the admin is being deleted are still notified', async () => {
    // Stand in for "admin creates a court + a player books it" committing around
    // the deletion: insert the court (this takes a share lock on the admin's
    // user row via the foreign key) and a booking, uncommitted.
    const creating = await pool.connect();
    let committed = false;
    try {
        await creating.query('BEGIN');
        const newCourt = await creating.query(
            `INSERT INTO courts (admin_id, name, address, location, hourly_rate_php)
             VALUES ($1, $2, 'Test only', 'Davao', 300) RETURNING id`,
            [admin.user.id, `Racing ${randomUUID()}`]
        );
        await creating.query(
            `INSERT INTO bookings (court_id, booked_by, booking_date, start_hour, status)
             VALUES ($1, $2, $3, 9, 'pending')`,
            [newCourt.rows[0].id, competitor.user.id, FUTURE]
        );
        let finished = false;
        const deletion = User.deleteUser(admin.user.id).then((r) => { finished = true; return r; });
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(finished, false, 'deletion waits for the account lock instead of reading early');
        await creating.query('COMMIT');
        committed = true;
        const result = await deletion;
        deletedIds.add(admin.user.id);
        assert.equal(result.notificationsSent, 1, 'the late booking was seen and reported');
    } finally {
        if (!committed) await creating.query('ROLLBACK'); // never leave the deletion blocked
        creating.release();
    }
    assert.equal((await inbox(competitor)).notifications.length, 1);
});

test('paging reaches an unread notification older than the first page', async () => {
    // 55 rows, one per minute; only the OLDEST is unread.
    await pool.query(
        `INSERT INTO notifications (recipient_id, type, message, is_read, created_at)
         SELECT $1, 'booking_cancelled', 'message ' || n, n <> 1, NOW() - make_interval(mins => 60 - n)
           FROM generate_series(1, 55) AS n`,
        [player.user.id]
    );
    const first = (await api('/notifications?limit=50', player)).body;
    assert.equal(first.notifications.length, 50);
    assert.equal(first.hasMore, true);
    assert.equal(first.unreadCount, 1);
    assert.ok(first.notifications.every((n) => n.is_read));
    const last = first.notifications[49].id;
    const second = (await api(`/notifications?limit=50&before=${last}`, player)).body;
    assert.equal(second.notifications.length, 5);
    assert.equal(second.hasMore, false);
    assert.equal(second.notifications.at(-1).is_read, false, 'the old unread notification is reachable');
    // Another user's id as a cursor reveals nothing; a malformed one is rejected.
    assert.deepEqual((await api(`/notifications?before=${last}`, competitor)).body.notifications, []);
    assert.equal((await api('/notifications?before=nope', player)).status, 400);
});

test('deleting a player removes that player\'s own notifications', async () => {
    const booking = await book(player);
    await api(`/bookings/${booking.body.booking.id}/cancel`, admin, 'PATCH');
    assert.equal((await pool.query('SELECT 1 FROM notifications WHERE recipient_id = $1', [player.user.id])).rowCount, 1);
    const deletion = await api('/auth/me', player, 'DELETE', { password });
    if (deletion.status === 200) deletedIds.add(player.user.id); // only once it is really gone
    assert.equal(deletion.status, 200);
    assert.equal((await pool.query('SELECT 1 FROM notifications WHERE recipient_id = $1', [player.user.id])).rowCount, 0);
});
