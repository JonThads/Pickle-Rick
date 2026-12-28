// PR-136 / FR-14 / FR-03 / FR-06: case-insensitive city matching and a
// cross-city booking, driven through the REAL Court and Booking models and the
// REAL controllers. Only the pg pool is replaced by a small in-memory fake, so
// these run without PostgreSQL. The fake recognises each statement by its shape
// and applies the bound parameters the way PostgreSQL would; if a model query
// is reworded so it no longer matches, the fake throws and the test fails
// (nothing is silently accepted). The real-database matching is also covered by
// the Postman and Playwright suites in GitHub Actions.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const src = (...p) => require.resolve(path.join('..', 'src', ...p));

// ---- in-memory fake of the pg pool ----------------------------------------
const db = { courts: [], bookings: [], log: [] };

// btrim(value, chars): strip any of `chars` from both ends (PostgreSQL semantics).
function btrim(value, chars) {
    const set = new Set([...chars]);
    const cs = [...String(value)];
    while (cs.length && set.has(cs[0])) cs.shift();
    while (cs.length && set.has(cs[cs.length - 1])) cs.pop();
    return cs.join('');
}

function runQuery(sql, params = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    db.log.push({ text, params });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
    if (/^SELECT id FROM courts WHERE id = \$1 FOR UPDATE$/.test(text)) return { rows: [] };

    // Court.findCourtsByLocation
    if (/FROM courts WHERE lower\(btrim\(location, \$2::text\)\) = lower\(btrim\(\$1::text, \$2::text\)\)/.test(text)) {
        const [wanted, chars] = params;
        const key = btrim(wanted, chars).toLowerCase();
        return { rows: db.courts.filter((c) => btrim(c.location, chars).toLowerCase() === key) };
    }
    // Court.findLocationCounts
    if (/SELECT btrim\(location, \$1::text\) AS location, COUNT\(\*\)::int AS court_count FROM courts/.test(text)) {
        const counts = new Map();
        for (const c of db.courts) {
            const city = btrim(c.location, params[0]);
            if (city !== '') counts.set(city, (counts.get(city) || 0) + 1);
        }
        return { rows: [...counts].map(([location, court_count]) => ({ location, court_count })) };
    }
    // Court.findCourtById
    if (/^SELECT \* FROM courts WHERE id = \$1$/.test(text)) {
        return { rows: db.courts.filter((c) => c.id === params[0]) };
    }
    // Booking.findBookingsForCourtOnDate
    if (/^SELECT \* FROM bookings WHERE court_id = \$1 AND booking_date = \$2/.test(text)) {
        return { rows: db.bookings.filter((b) => b.court_id === params[0] && b.booking_date === params[1]) };
    }
    // Booking.createBooking (guarded insert, as under the court lock)
    if (/^INSERT INTO bookings/.test(text)) {
        const [courtId, bookedBy, bookingDate, startHour, status] = params;
        const clash = db.bookings.some((b) => b.court_id === courtId && b.booking_date === bookingDate
            && b.start_hour === startHour && (b.status === 'approved' || (b.booked_by === bookedBy && b.status === 'pending')));
        if (clash) return { rows: [] };
        const row = { id: `b${db.bookings.length + 1}`, court_id: courtId, booked_by: bookedBy,
            booking_date: bookingDate, start_hour: startHour, status };
        db.bookings.push(row);
        return { rows: [row] };
    }
    throw new Error(`fake pool: unrecognised SQL: ${text}`);
}

const fakePool = {
    query: async (sql, params) => runQuery(sql, params),
    connect: async () => ({ query: async (sql, params) => runQuery(sql, params), release() {} }),
    on() {},
};
require.cache[src('config', 'db.js')] = { id: src('config', 'db.js'), filename: src('config', 'db.js'), loaded: true, exports: fakePool };
// Booking requires Notification, which is not exercised by createBooking.
require.cache[src('models', 'Notification.js')] = {
    id: src('models', 'Notification.js'), filename: src('models', 'Notification.js'), loaded: true, exports: {},
};

const courtController = require('../src/controllers/courtController');
const bookingController = require('../src/controllers/bookingController');

function call(handler, req) {
    return new Promise((resolve, reject) => {
        const res = { headers: {}, statusCode: 200,
            set(k, v) { this.headers[k] = v; return this; },
            status(code) { this.statusCode = code; return this; },
            json(body) { resolve({ status: this.statusCode, body }); } };
        handler(req, res, reject);
    });
}

beforeEach(() => {
    db.log = [];
    db.bookings = [];
    db.courts = [
        { id: 'c-davao', name: 'Davao Dinks', location: 'Davao City', approval_type: 'auto', created_at: 1 },
        { id: 'c-davao-2', name: 'Davao Drives', location: '  davao city ', approval_type: 'manual', created_at: 2 },
        { id: 'c-cebu', name: 'Cebu Courts', location: 'Cebu', approval_type: 'auto', created_at: 3 },
    ];
});

test('search ignores letter case and surrounding spaces (including non-breaking spaces)', async () => {
    for (const typed of ['davao city', 'DAVAO CITY', '  Davao City  ', 'dAvAo cItY']) {
        const result = await call(courtController.listCourtsByLocation, { query: { location: typed } });
        assert.equal(result.status, 200, typed);
        assert.deepEqual(result.body.courts.map((c) => c.id).sort(), ['c-davao', 'c-davao-2'], typed);
        // both spellings are shown as the one spelling the city picker offers
        assert.equal(new Set(result.body.courts.map((c) => c.location)).size, 1, typed);
    }
});

test('search is exact on the city: no partial or cross-city matches, unknown city is empty', async () => {
    const partial = await call(courtController.listCourtsByLocation, { query: { location: 'Davao' } });
    assert.deepEqual(partial.body.courts, []);
    const none = await call(courtController.listCourtsByLocation, { query: { location: 'Manila' } });
    assert.equal(none.status, 200);
    assert.deepEqual(none.body.courts, []);
});

test('search binds the typed city as a parameter, never into the SQL text', async () => {
    const hostile = "x'; DROP TABLE courts; --";
    await call(courtController.listCourtsByLocation, { query: { location: hostile } });
    const search = db.log.find((q) => q.text.includes('lower(btrim(location'));
    assert.ok(search, 'the search query ran');
    assert.ok(!search.text.includes('DROP'), 'input is not concatenated into SQL');
    assert.equal(search.params[0], hostile);
    assert.equal(db.courts.length, 3);
});

test('city list offers each city once even though courts store different spellings', async () => {
    const result = await call(courtController.listLocations, { user: { id: 'p1' } });
    assert.deepEqual(result.body, { locations: ['Cebu', 'Davao City'] });
});

test('a Cebu player books a Davao court; the profile location is never touched', async () => {
    const req = (body, id = 'cebu-player') => ({ user: { id, role: 'player' }, body });
    // search and book in a city other than the player's home city
    const found = await call(courtController.listCourtsByLocation, { query: { location: 'davao city' } });
    assert.ok(found.body.courts.some((c) => c.id === 'c-davao'));

    const booked = await call(bookingController.createBooking,
        req({ courtId: 'c-davao', bookingDate: '2026-12-30', startHour: 9 }));
    assert.equal(booked.status, 201);
    assert.equal(booked.body.booking.status, 'approved', 'auto-approval court behaves as before');
    assert.equal(booked.body.booking.booked_by, 'cebu-player');
    assert.equal(db.bookings.length, 1);

    // nothing in the whole search + book flow reads or writes users/location
    assert.ok(!db.log.some((q) => /\busers\b/i.test(q.text)), 'no statement touches users');
});

test('cross-city booking keeps existing rules: manual approval, duplicate and taken slot', async () => {
    const book = (courtId, id, hour = 10) => call(bookingController.createBooking,
        { user: { id, role: 'player' }, body: { courtId, bookingDate: '2026-12-30', startHour: hour } });

    const pending = await book('c-davao-2', 'traveller');
    assert.equal(pending.status, 201);
    assert.equal(pending.body.booking.status, 'pending');

    const repeat = await book('c-davao-2', 'traveller');          // repeated use
    assert.equal(repeat.status, 409);
    assert.equal(db.bookings.length, 1, 'repeat creates no second row');

    assert.equal((await book('c-davao', 'traveller', 11)).status, 201);
    const taken = await book('c-davao', 'someone-else', 11);      // slot already approved
    assert.equal(taken.status, 409);

    const missing = await book('no-such-court', 'traveller');
    assert.equal(missing.status, 404);
});
