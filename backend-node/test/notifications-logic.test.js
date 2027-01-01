// PR-33 / FR-13: notification logic tests that run WITHOUT PostgreSQL.
//
// The database pool is replaced by a small in-memory fake that understands
// only the statements these code paths issue, including BEGIN/COMMIT/ROLLBACK
// snapshots. That lets the real models and controllers be exercised offline
// for recipients, rollback, duplicate prevention, ownership and the deletion
// time boundary.
//
// LIMIT: the SQL text itself is never executed here. The fake mirrors what the
// SQL is meant to do, so these tests prove the JavaScript flow (which calls
// run, in which transaction, with what parameters). The real SQL is covered by
// notifications.test.js, which needs the Compose stack.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// ---- in-memory database ------------------------------------------------------
const TZ_OFFSET_HOURS = 8; // Asia/Manila, the module's default BOOKING_TIME_ZONE
let db;
let failInsertAfter; // number of notification inserts allowed before one throws
let insertCalls;
let released;
let seq;
let afterAffectedSelect; // optional hook, see runStatement
let sqlLog; // every statement issued, in order
let listStatements = 0; // page+count statements run (QA M2: must be exactly one per listing)

function resetDb() {
    seq = 0;
    afterAffectedSelect = null;
    sqlLog = [];
    insertCalls = 0;
    failInsertAfter = Infinity;
    released = 0;
    db = { courts: [], bookings: [], notifications: [], users: [] };
}
// Real UUID shape (the controller rejects anything else); the prefix is only for readability in failures.
const id = (_prefix) => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const clone = (value) => JSON.parse(JSON.stringify(value));

function hour12(h) {
    const hh = ((h % 24) + 24) % 24;
    return `${hh % 12 === 0 ? 12 : hh % 12}:00 ${hh < 12 ? 'AM' : 'PM'}`;
}
// Mirrors the message built by Notification.createForBookings' SQL.
function buildMessage(booking, event, reason) {
    const court = db.courts.find((c) => c.id === booking.court_id);
    return `Your booking at ${court.name} on ${booking.booking_date}, ${hour12(booking.start_hour)}` +
        ` - ${hour12(booking.start_hour + 1)} was ${event}.` + (reason ? ` Reason: ${reason}.` : '');
}
// Scheduled end as an absolute instant (booking date/hour are Manila wall time).
function endInstant(booking) {
    const [y, m, d] = booking.booking_date.split('-').map(Number);
    return Date.UTC(y, m - 1, d, booking.start_hour + 1) - TZ_OFFSET_HOURS * 3600 * 1000;
}

function runStatement(sql, params, state) {
    sqlLog.push(sql);
    const rows = (list) => ({ rows: list, rowCount: list.length });
    if (/^\s*SELECT id FROM courts/.test(sql)) return rows([]);
    if (/^\s*SELECT id FROM users WHERE id = \$1 FOR UPDATE/.test(sql)) return rows([]); // account lock
    if (/SELECT \*\s+FROM courts/.test(sql)) return rows(state.courts.filter((c) => c.id === params[0]));
    if (/UPDATE bookings SET status = 'approved'/.test(sql)) {
        const hit = state.bookings.filter((b) => b.id === params[0] && b.court_id === params[1] && b.status === 'pending');
        hit.forEach((b) => { b.status = 'approved'; });
        return rows(clone(hit));
    }
    if (/UPDATE bookings\s+SET status = 'cancelled'\s+WHERE court_id/.test(sql)) {
        const [court, date, hour, except] = params;
        const hit = state.bookings.filter((b) => b.court_id === court && b.booking_date === date &&
            b.start_hour === hour && b.id !== except && b.status === 'pending');
        hit.forEach((b) => { b.status = 'cancelled'; });
        return rows(clone(hit));
    }
    if (/UPDATE bookings SET status = 'cancelled'\s+WHERE id = \$1 AND status <> 'cancelled'/.test(sql)) {
        const hit = state.bookings.filter((b) => b.id === params[0] && b.status !== 'cancelled');
        hit.forEach((b) => { b.status = 'cancelled'; });
        return rows(clone(hit));
    }
    if (/SELECT \* FROM bookings WHERE id/.test(sql) || /SELECT \*\s+FROM bookings\s+WHERE id/.test(sql)) {
        return rows(clone(state.bookings.filter((b) => b.id === params[0])));
    }
    if (/INSERT INTO bookings/.test(sql)) {
        const [court_id, booked_by, booking_date, start_hour, status] = params;
        const row = { id: id('b'), court_id, booked_by, booking_date, start_hour, status };
        state.bookings.push(row);
        return rows([clone(row)]);
    }
    if (/INSERT INTO notifications/.test(sql)) {
        insertCalls += 1;
        if (insertCalls > failInsertAfter) throw Object.assign(new Error('injected notification failure'), { code: 'XX000' });
        const [ids, type, event, reason, onlyStatuses] = params;
        let created = 0;
        for (const bookingId of ids) {
            const booking = state.bookings.find((b) => b.id === bookingId);
            if (!booking) continue;
            // AND ($5 IS NULL OR b.status = ANY($5)): status re-checked at insert time
            if (onlyStatuses && !onlyStatuses.includes(booking.status)) continue;
            // unique (booking_id, type) + ON CONFLICT DO NOTHING
            if (state.notifications.some((n) => n.booking_id === bookingId && n.type === type)) continue;
            state.notifications.push({
                id: id('n'), recipient_id: booking.booked_by, booking_id: bookingId, type,
                message: buildMessage(booking, event, reason), is_read: false, created_at: ++seq,
            });
            created += 1;
        }
        return { rows: [], rowCount: created };
    }
    if (/SELECT b\.id\s+FROM bookings b/.test(sql)) {
        const [adminId, , now] = params;
        const nowMs = now ? new Date(now).getTime() : Date.now();
        const mine = state.courts.filter((c) => c.admin_id === adminId).map((c) => c.id);
        const selected = state.bookings.filter((b) => mine.includes(b.court_id) && b.booked_by !== adminId &&
            ['pending', 'approved'].includes(b.status) && endInstant(b) > nowMs).map((b) => ({ id: b.id }));
        // Test hook: lets a test commit a concurrent change right after this
        // (unlocked) read, i.e. the exact window the review found.
        if (afterAffectedSelect) afterAffectedSelect(selected);
        return rows(selected);
    }
    if (/DELETE FROM notifications WHERE recipient_id/.test(sql)) {
        const before = state.notifications.length;
        state.notifications = state.notifications.filter((n) => n.recipient_id !== params[0]);
        return { rows: [], rowCount: before - state.notifications.length };
    }
    if (/DELETE FROM bookings/.test(sql)) {
        const mine = state.courts.filter((c) => c.admin_id === params[0]).map((c) => c.id);
        const before = state.bookings.length;
        state.bookings = state.bookings.filter((b) => b.booked_by !== params[0] && !mine.includes(b.court_id));
        return { rows: [], rowCount: before - state.bookings.length };
    }
    if (/DELETE FROM courts/.test(sql)) {
        const before = state.courts.length;
        state.courts = state.courts.filter((c) => c.admin_id !== params[0]);
        return { rows: [], rowCount: before - state.courts.length };
    }
    if (/DELETE FROM users/.test(sql)) {
        const known = state.users.includes(params[0]);
        state.users = state.users.filter((u) => u !== params[0]);
        return { rows: known ? [{ id: params[0] }] : [], rowCount: known ? 1 : 0 };
    }
    // PR-20: account deletion locks orders and items and returns stock. This
    // fake holds no orders; checkout.test.js covers that against PostgreSQL.
    if (/^\s*SELECT id FROM (orders|items)\b/.test(sql) || /^\s*UPDATE items/.test(sql)) return { rows: [], rowCount: 0 };
    if (/^\s*DELETE FROM/.test(sql)) return { rows: [], rowCount: 0 }; // order_items, orders, booking_players, items
    if (/UPDATE notifications SET is_read = TRUE\s+WHERE id/.test(sql)) {
        const hit = state.notifications.filter((n) => n.id === params[0] && n.recipient_id === params[1]);
        hit.forEach((n) => { n.is_read = true; });
        return rows(clone(hit));
    }
    if (/UPDATE notifications SET is_read = TRUE\s+WHERE recipient_id/.test(sql)) {
        const hit = state.notifications.filter((n) => n.recipient_id === params[0] && !n.is_read);
        hit.forEach((n) => { n.is_read = true; });
        return { rows: [], rowCount: hit.length };
    }
    if (/SELECT COUNT\(\*\)::int AS count FROM notifications/.test(sql)) {
        return rows([{ count: state.notifications.filter((n) => n.recipient_id === params[0] && !n.is_read).length }]);
    }
    if (/^\s*WITH page AS/.test(sql)) {
        // Combined page + unread count in ONE statement (one snapshot). Same page
        // rules as below; every row carries the total unread count, and an empty
        // page still yields one row with a NULL id.
        listStatements += 1;
        const [recipient, limit, before] = params;
        const all = state.notifications.filter((n) => n.recipient_id === recipient);
        const unread = all.filter((n) => !n.is_read).length;
        let own = all.slice().sort((a, b) => b.created_at - a.created_at);
        if (before) {
            const cursor = own.find((n) => n.id === before);
            own = cursor ? own.filter((n) => n.created_at < cursor.created_at) : [];
        }
        const page = own.slice(0, limit);
        if (page.length === 0) return rows([{ id: null, unread_count: unread }]);
        return rows(clone(page).map((n) => ({ ...n, unread_count: unread })));
    }
    if (/FROM notifications\s+WHERE recipient_id/.test(sql)) {
        // params: [recipient, limit (+1 for hasMore), before-cursor id or null]
        const [recipient, limit, before] = params;
        let own = state.notifications.filter((n) => n.recipient_id === recipient).sort((a, b) => b.created_at - a.created_at);
        if (before) {
            // the cursor lookup is scoped to the recipient; an unknown cursor => empty page
            const cursor = own.find((n) => n.id === before);
            own = cursor ? own.filter((n) => n.created_at < cursor.created_at) : [];
        }
        return rows(clone(own.slice(0, limit)));
    }
    throw new Error(`fake db: unhandled SQL: ${sql.slice(0, 80)}`);
}

function makeClient() {
    let snapshot = null;
    return {
        async query(sql, params = []) {
            if (/^\s*BEGIN/.test(sql)) { snapshot = clone(db); return { rows: [], rowCount: 0 }; }
            if (/^\s*COMMIT/.test(sql)) { snapshot = null; return { rows: [], rowCount: 0 }; }
            if (/^\s*ROLLBACK/.test(sql)) { if (snapshot) db = snapshot; snapshot = null; return { rows: [], rowCount: 0 }; }
            return runStatement(sql, params, db);
        },
        release() { released += 1; },
    };
}
const fakePool = { query: (sql, params) => runStatement(sql, params, db), connect: async () => makeClient() };

// Replace config/db BEFORE any model loads (the real one needs the `pg` package).
const dbPath = require.resolve('../src/config/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
const Booking = require('../src/models/Booking');
const User = require('../src/models/User');
const Notification = require('../src/models/Notification');
const bookingController = require('../src/controllers/bookingController');
const notificationController = require('../src/controllers/notificationController');

// ---- helpers ---------------------------------------------------------------------
function call(handler, { params = {}, query = {}, body = {}, user }) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(payload) { resolve({ status: this.statusCode, body: payload }); },
        };
        handler({ params, query, body, user }, res, reject);
    });
}

let admin, otherAdmin, p1, p2, p3, court;
function addBooking(owner, status, hour = 9, date = '2026-12-30', onCourt = court) {
    const booking = { id: id('b'), court_id: onCourt.id, booked_by: owner, booking_date: date, start_hour: hour, status };
    db.bookings.push(booking);
    return booking;
}
const notesFor = (user) => db.notifications.filter((n) => n.recipient_id === user);

beforeEach(() => {
    resetDb();
    [admin, otherAdmin, p1, p2, p3] = ['admin', 'admin2', 'p1', 'p2', 'p3'].map((n) => id(n));
    db.users = [admin, otherAdmin, p1, p2, p3];
    court = { id: id('court'), admin_id: admin, name: 'Riverside Court' };
    db.courts.push(court);
});

// ---- approval ----------------------------------------------------------------------
test('approval notifies the approved player and every cancelled competitor, once each', async () => {
    const winner = addBooking(p1, 'pending');
    addBooking(p2, 'pending');
    addBooking(p3, 'pending');
    const result = await call(bookingController.approveBooking, { params: { id: winner.id }, user: { id: admin, role: 'admin' } });
    assert.equal(result.status, 200);
    assert.equal(db.notifications.length, 3);
    assert.deepEqual(notesFor(p1).map((n) => n.type), ['booking_approved']);
    assert.deepEqual(notesFor(p2).map((n) => n.type), ['booking_cancelled']);
    assert.deepEqual(notesFor(p3).map((n) => n.type), ['booking_cancelled']);
    assert.ok(db.notifications.every((n) => n.is_read === false), 'notifications start unread');
});

test('messages state event, court, date, slot and reason', async () => {
    const winner = addBooking(p1, 'pending', 23);
    addBooking(p2, 'pending', 23);
    await call(bookingController.approveBooking, { params: { id: winner.id }, user: { id: admin, role: 'admin' } });
    assert.equal(notesFor(p1)[0].message, 'Your booking at Riverside Court on 2026-12-30, 11:00 PM - 12:00 AM was approved.');
    assert.match(notesFor(p2)[0].message, /cancelled\. Reason: .*approved another player's booking/);
    assert.match(notesFor(p2)[0].message, /Riverside Court on 2026-12-30, 11:00 PM/);
});

test('repeating an approval returns 409 and creates no second notification', async () => {
    const winner = addBooking(p1, 'pending');
    addBooking(p2, 'pending');
    const actor = { id: admin, role: 'admin' };
    assert.equal((await call(bookingController.approveBooking, { params: { id: winner.id }, user: actor })).status, 200);
    const repeat = await call(bookingController.approveBooking, { params: { id: winner.id }, user: actor });
    assert.equal(repeat.status, 409);
    assert.equal(db.notifications.length, 2);
});

test('approving a competitor that was already cancelled returns 409 and notifies nobody new', async () => {
    const winner = addBooking(p1, 'pending');
    const loser = addBooking(p2, 'pending');
    const actor = { id: admin, role: 'admin' };
    await call(bookingController.approveBooking, { params: { id: winner.id }, user: actor });
    const late = await call(bookingController.approveBooking, { params: { id: loser.id }, user: actor });
    assert.equal(late.status, 409);
    assert.equal(db.notifications.length, 2);
    assert.equal(db.bookings.find((b) => b.id === winner.id).status, 'approved');
});

test('notification write failure rolls back approval, cancellations and earlier notifications', async () => {
    const winner = addBooking(p1, 'pending');
    addBooking(p2, 'pending');
    addBooking(p3, 'pending');
    failInsertAfter = 1; // the approved player's insert succeeds, the competitors' insert throws
    await assert.rejects(Booking.approveBookingAndCancelOthers(winner.id, court.id), /injected notification failure/);
    assert.deepEqual(db.bookings.map((b) => b.status), ['pending', 'pending', 'pending']);
    assert.equal(db.notifications.length, 0, 'no partial notification survives');
    assert.equal(released, 1, 'connection returned to the pool');
});

test('automatic approval at booking creation creates no notification', async () => {
    const created = await Booking.createBooking({
        courtId: court.id, bookedBy: p1, bookingDate: '2026-12-30', startHour: 9, status: 'approved',
    });
    assert.equal(created.status, 'approved');
    assert.equal(db.notifications.length, 0);
});

// ---- cancellation ----------------------------------------------------------------------
test('admin cancelling a player booking notifies that player; repeating adds nothing', async () => {
    const booking = addBooking(p1, 'approved');
    const actor = { id: admin, role: 'admin' };
    const first = await call(bookingController.cancelBooking, { params: { id: booking.id }, user: actor });
    assert.equal(first.status, 200);
    assert.equal(first.body.booking.status, 'cancelled');
    assert.equal(notesFor(p1).length, 1);
    assert.match(notesFor(p1)[0].message, /was cancelled\. Reason: cancelled by the court admin\./);
    const second = await call(bookingController.cancelBooking, { params: { id: booking.id }, user: actor });
    assert.equal(second.status, 200);
    assert.equal(db.notifications.length, 1);
});

test('a player cancelling their own booking creates no notification', async () => {
    const booking = addBooking(p1, 'pending');
    const result = await call(bookingController.cancelBooking, { params: { id: booking.id }, user: { id: p1, role: 'player' } });
    assert.equal(result.status, 200);
    assert.equal(db.notifications.length, 0);
});

test('another player cannot cancel (403) and nothing is written', async () => {
    const booking = addBooking(p1, 'pending');
    const result = await call(bookingController.cancelBooking, { params: { id: booking.id }, user: { id: p2, role: 'player' } });
    assert.equal(result.status, 403);
    assert.equal(db.notifications.length, 0);
    assert.equal(db.bookings[0].status, 'pending');
});

test('admin cancel failure rolls the cancellation back', async () => {
    const booking = addBooking(p1, 'approved');
    failInsertAfter = 0;
    await assert.rejects(Booking.cancelBooking(booking.id, { notifyOwner: true }), /injected/);
    assert.equal(db.bookings[0].status, 'approved');
    assert.equal(db.notifications.length, 0);
});

// ---- account deletion ------------------------------------------------------------------
const NOW = new Date('2026-12-30T09:00:00+08:00'); // 09:00 Manila on the booking date

test('admin deletion notifies only pending/approved bookings still in the future', async () => {
    const date = '2026-12-30';
    addBooking(p1, 'approved', 9, date);   // ends 10:00 > 09:00  -> ongoing, included
    addBooking(p2, 'pending', 14, date);   // future, included
    addBooking(p3, 'approved', 8, date);   // ends exactly 09:00  -> excluded
    addBooking(p3, 'approved', 6, date);   // finished            -> excluded
    addBooking(p1, 'cancelled', 15, date); // already cancelled   -> excluded
    addBooking(admin, 'pending', 16, date); // admin's own booking -> excluded
    const result = await User.deleteUser(admin, { now: NOW });
    assert.equal(result.notificationsSent, 2);
    assert.equal(notesFor(p1).length, 1);
    assert.equal(notesFor(p2).length, 1);
    assert.equal(notesFor(p3).length, 0);
    assert.match(notesFor(p2)[0].message, /deleted their account/);
    assert.equal(db.bookings.length, 0, 'bookings are deleted');
    assert.ok(notesFor(p1)[0].message.includes('Riverside Court'), 'message stays readable after court/booking deletion');
});

test('admin deletion in the final minute-boundary: end one hour later than now is included', async () => {
    addBooking(p1, 'approved', 9, '2026-12-30');
    const result = await User.deleteUser(admin, { now: new Date('2026-12-30T09:59:59+08:00') });
    assert.equal(result.notificationsSent, 1);
});

test('deleting an account removes that user\'s own notifications', async () => {
    const booking = addBooking(p1, 'approved');
    await call(bookingController.cancelBooking, { params: { id: booking.id }, user: { id: admin, role: 'admin' } });
    assert.equal(notesFor(p1).length, 1);
    const result = await User.deleteUser(p1, { now: NOW });
    assert.equal(result.notificationsRemoved, 1);
    assert.equal(notesFor(p1).length, 0);
});

test('a notification failure during admin deletion rolls the whole deletion back', async () => {
    addBooking(p1, 'approved', 14, '2026-12-30');
    failInsertAfter = 0;
    await assert.rejects(User.deleteUser(admin, { now: NOW }), /injected/);
    assert.equal(db.users.includes(admin), true);
    assert.equal(db.courts.length, 1);
    assert.equal(db.bookings.length, 1);
    assert.equal(db.notifications.length, 0);
});

test('deleting an unknown user rolls back and returns null', async () => {
    addBooking(p1, 'approved', 14, '2026-12-30');
    assert.equal(await User.deleteUser(id('ghost'), { now: NOW }), null);
    assert.equal(db.notifications.length, 0);
});

// ---- API: list / mark read / ownership ------------------------------------------------------
async function seedTwoUsers() {
    const first = addBooking(p1, 'approved', 9);
    const second = addBooking(p2, 'approved', 10);
    for (const b of [first, second]) {
        await call(bookingController.cancelBooking, { params: { id: b.id }, user: { id: admin, role: 'admin' } });
    }
    return { mine: notesFor(p1)[0], theirs: notesFor(p2)[0] };
}

test('listing returns only the caller\'s notifications with an unread count; empty is zero', async () => {
    await seedTwoUsers();
    const mine = await call(notificationController.listMyNotifications, { user: { id: p1 } });
    assert.equal(mine.body.notifications.length, 1);
    assert.equal(mine.body.unreadCount, 1);
    assert.equal(mine.body.notifications[0].unread_count, undefined);
    const none = await call(notificationController.listMyNotifications, { user: { id: p3 } });
    assert.deepEqual(none.body, { notifications: [], unreadCount: 0, hasMore: false });
});

test('QA M2: the page and the unread count come from ONE statement (one snapshot), repeatably', async () => {
    await seedTwoUsers();
    for (let i = 0; i < 2; i += 1) {
        const start = sqlLog.length;
        listStatements = 0;
        const mine = await call(notificationController.listMyNotifications, { user: { id: p1 } });
        const issued = sqlLog.slice(start).filter((s) => /notifications/.test(s.sql || s));
        assert.equal(listStatements, 1, 'a single combined statement');
        assert.equal(issued.length, 1, 'no second query that could see a different snapshot');
        assert.equal(mine.body.notifications.length, 1);
        assert.equal(mine.body.unreadCount, 1);
    }
    // An empty page must still carry the (zero) count, never undefined.
    const none = await call(notificationController.listMyNotifications, { user: { id: p3 } });
    assert.equal(none.body.unreadCount, 0);
    assert.deepEqual(none.body.notifications, []);
    // Unread rows exist but the cursor page is empty: the count is still reported.
    const first = await call(notificationController.listMyNotifications, { user: { id: p1 } });
    const past = await call(notificationController.listMyNotifications,
        { user: { id: p1 }, query: { before: first.body.notifications[0].id } });
    assert.deepEqual(past.body.notifications, []);
    assert.equal(past.body.unreadCount, 1, 'count survives an empty page');
});

test('a user can never read or change another user\'s notification', async () => {
    const { theirs } = await seedTwoUsers();
    const attempt = await call(notificationController.markNotificationRead, { params: { id: theirs.id }, user: { id: p1 } });
    assert.equal(attempt.status, 404);
    assert.equal(db.notifications.find((n) => n.id === theirs.id).is_read, false);
    const missing = await call(notificationController.markNotificationRead, { params: { id: id('n') }, user: { id: p1 } });
    assert.equal(missing.status, 404);
    const malformed = await call(notificationController.markNotificationRead, { params: { id: 'not-a-uuid' }, user: { id: p1 } });
    assert.equal(malformed.status, 404);
});

test('marking read succeeds, and marking again succeeds without changing the unread count', async () => {
    const { mine } = await seedTwoUsers();
    const first = await call(notificationController.markNotificationRead, { params: { id: mine.id }, user: { id: p1 } });
    assert.equal(first.status, 200);
    assert.equal(first.body.notification.is_read, true);
    assert.equal(first.body.unreadCount, 0);
    const again = await call(notificationController.markNotificationRead, { params: { id: mine.id }, user: { id: p1 } });
    assert.equal(again.status, 200);
    assert.equal(again.body.unreadCount, 0);
    assert.equal(notesFor(p2)[0].is_read, false, 'other user unaffected');
});

test('mark-all-read only touches the caller', async () => {
    await seedTwoUsers();
    const result = await call(notificationController.markAllNotificationsRead, { user: { id: p1 } });
    assert.deepEqual(result.body, { updated: 1, unreadCount: 0 });
    assert.equal(await Notification.countUnread(p2), 1);
});

// ---- review fixes: concurrent cancellation vs. account deletion --------------------------------
test('admin deletion locks the booking rows it reports, after locking the courts', async () => {
    addBooking(p1, 'approved', 14, '2026-12-30');
    await User.deleteUser(admin, { now: NOW });
    const courtLock = sqlLog.findIndex((s) => /FROM courts WHERE admin_id = \$1 FOR UPDATE/.test(s));
    const select = sqlLog.findIndex((s) => /SELECT b\.id\s+FROM bookings b/.test(s));
    assert.ok(courtLock >= 0 && select > courtLock, 'court lock comes first (same order as approval)');
    assert.match(sqlLog[select], /FOR UPDATE OF b/, 'affected booking rows are row-locked');
});

test('admin deletion locks the account row before the courts and before choosing recipients', async () => {
    addBooking(p1, 'approved', 14, '2026-12-30');
    await User.deleteUser(admin, { now: NOW });
    const userLock = sqlLog.findIndex((s) => /FROM users WHERE id = \$1 FOR UPDATE/.test(s));
    const courtLock = sqlLog.findIndex((s) => /FROM courts WHERE admin_id = \$1 FOR UPDATE/.test(s));
    const select = sqlLog.findIndex((s) => /SELECT b\.id\s+FROM bookings b/.test(s));
    assert.ok(userLock >= 0, 'the account row is locked');
    assert.ok(userLock < courtLock && courtLock < select, 'order: account, courts, affected bookings');
});

test('a failed deletion still rolls back after the account lock was taken', async () => {
    addBooking(p1, 'approved', 14, '2026-12-30');
    failInsertAfter = 0;
    await assert.rejects(User.deleteUser(admin, { now: NOW }), /injected/);
    assert.equal(db.bookings.length, 1, 'booking untouched');
    assert.equal(released, 1, 'connection released');
    // Repeat use: the same deletion succeeds once the fault is gone, exactly once.
    failInsertAfter = Infinity;
    const result = await User.deleteUser(admin, { now: NOW });
    assert.equal(result.notificationsSent, 1);
    assert.equal(notesFor(p1).length, 1);
});

test('a booking the player cancels after the deletion read is not reported as an admin deletion', async () => {
    const booking = addBooking(p1, 'approved', 14, '2026-12-30');
    addBooking(p2, 'pending', 15, '2026-12-30');
    // The player's own cancellation commits in the window after the select
    // (the race the reviews found). The insert must re-check status and skip it.
    afterAffectedSelect = () => {
        db.bookings.find((b) => b.id === booking.id).status = 'cancelled';
        afterAffectedSelect = null;
    };
    const result = await User.deleteUser(admin, { now: NOW });
    assert.equal(result.notificationsSent, 1, 'only the still-active booking is reported');
    assert.equal(notesFor(p1).length, 0, 'the self-cancelling player gets no admin-deletion notice');
    assert.equal(notesFor(p2).length, 1);
});

test('createForBookings with onlyStatuses skips other statuses; repeating adds nothing', async () => {
    const live = addBooking(p1, 'pending', 9);
    const gone = addBooking(p2, 'cancelled', 10);
    const client = await fakePool.connect();
    const opts = { type: Notification.TYPE_CANCELLED, event: 'cancelled' };
    assert.equal(await Notification.createForBookings(client, [live.id, gone.id], { ...opts, onlyStatuses: ['pending', 'approved'] }), 1);
    assert.equal(await Notification.createForBookings(client, [live.id], { ...opts, onlyStatuses: ['pending'] }), 0);
    // Without the filter (approval's already-cancelled competitors) it still writes.
    assert.equal(await Notification.createForBookings(client, [gone.id], opts), 1);
});

// ---- review fixes: every unread notification is reachable ----------------------------------------
function seedNotifications(recipient, count) {
    // created_at ascends with the index, so index 0 is the OLDEST (and the only unread one).
    for (let i = 0; i < count; i += 1) {
        db.notifications.push({
            id: id('n'), recipient_id: recipient, booking_id: id('b'), type: 'booking_cancelled',
            message: `message ${i}`, is_read: i !== 0, created_at: ++seq,
        });
    }
}

test('paging reaches an old unread notification beyond the first 50, with no repeats or gaps', async () => {
    seedNotifications(p1, 120);
    const first = await call(notificationController.listMyNotifications, { user: { id: p1 } });
    assert.equal(first.body.notifications.length, 50);
    assert.equal(first.body.hasMore, true);
    assert.equal(first.body.unreadCount, 1, 'count covers all rows');
    assert.ok(first.body.notifications.every((n) => n.is_read), 'the unread one is NOT on page 1');

    const seen = [...first.body.notifications];
    let page = first;
    while (page.body.hasMore) {
        const before = page.body.notifications[page.body.notifications.length - 1].id;
        page = await call(notificationController.listMyNotifications, { query: { before }, user: { id: p1 } });
        assert.equal(page.status, 200);
        seen.push(...page.body.notifications);
    }
    assert.equal(seen.length, 120);
    assert.equal(new Set(seen.map((n) => n.id)).size, 120, 'no notification repeated');
    assert.equal(seen[seen.length - 1].is_read, false, 'the oldest, unread one is reachable');
    assert.equal(page.body.hasMore, false);
});

test('page size is clamped, an exactly-full last page claims no more, and an empty inbox is empty', async () => {
    seedNotifications(p1, 100);
    const big = await call(notificationController.listMyNotifications, { query: { limit: '1000' }, user: { id: p1 } });
    assert.equal(big.body.notifications.length, 100, 'limit capped at 100');
    assert.equal(big.body.hasMore, false, 'exactly 100 rows is not "more"');
    const small = await call(notificationController.listMyNotifications, { query: { limit: '1' }, user: { id: p1 } });
    assert.equal(small.body.notifications.length, 1, 'limit of 1 honoured');
    assert.equal(small.body.hasMore, true);
    assert.deepEqual(
        (await call(notificationController.listMyNotifications, { user: { id: p3 } })).body,
        { notifications: [], unreadCount: 0, hasMore: false }
    );
});

test('malformed or structured limit/before are 400 before any query runs (repeatable)', async () => {
    seedNotifications(p1, 3);
    const bads = [
        { limit: '10abc' }, { limit: '1e3' }, { limit: '-5' }, { limit: '0' }, { limit: '' },
        { limit: ['5', '6'] }, { limit: { a: '1' } },
        { before: ['x'] }, { before: { a: 'b' } },
    ];
    // Twice over: a rejected request must leave no state behind and behave the same again.
    for (let round = 0; round < 2; round += 1) {
        for (const query of bads) {
            const res = await call(notificationController.listMyNotifications, { query, user: { id: p1 } });
            assert.equal(res.status, 400, `rejects ${JSON.stringify(query)}`);
        }
    }
    const ok = await call(notificationController.listMyNotifications, { query: { limit: '2' }, user: { id: p1 } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.notifications.length, 2);
});

test('a malformed cursor is 400; another user\'s notification id reveals nothing', async () => {
    seedNotifications(p1, 3);
    seedNotifications(p2, 3);
    const bad = await call(notificationController.listMyNotifications, { query: { before: 'nope' }, user: { id: p1 } });
    assert.equal(bad.status, 400);
    const theirs = db.notifications.find((n) => n.recipient_id === p2).id;
    const probe = await call(notificationController.listMyNotifications, { query: { before: theirs }, user: { id: p1 } });
    assert.equal(probe.status, 200);
    assert.deepEqual(probe.body.notifications, [], 'reveals nothing about another user\'s data');
});

test('account deletion chosen as a deadlock victim is run again and notifies once', async () => {
    let aborted = 0;
    afterAffectedSelect = () => {
        if (aborted++ === 0) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    };
    const result = await User.deleteUser(admin, { now: NOW });
    assert.equal(aborted, 2, 'the transaction ran a second time');
    assert.ok(result);
    const types = db.notifications.map((n) => n.booking_id);
    assert.equal(new Set(types).size, types.length, 'no duplicate notifications');
});

test('a deletion that keeps deadlocking gives up and reports the error', async () => {
    let attempts = 0;
    afterAffectedSelect = () => {
        attempts += 1;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    };
    await assert.rejects(User.deleteUser(admin, { now: NOW }), /deadlock/);
    assert.equal(attempts, 3);
});
