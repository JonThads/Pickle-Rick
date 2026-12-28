// PR-136 / FR-14 / FR-03 / FR-04 / FR-06: city list, normalized search and the
// hidden roster. Model modules are stubbed through the require cache, so these
// run without PostgreSQL (the DB-backed normalization is covered by the
// Postman/Playwright suites against the running stack).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const modelPath = (name) => require.resolve(path.join('..', 'src', 'models', name));
const state = { locationRows: [], searched: [], approvedPlayers: [], detailed: [], joinRequests: [] };

require.cache[modelPath('Court')] = {
    id: modelPath('Court'), filename: modelPath('Court'), loaded: true,
    exports: {
        findLocationCounts: async () => state.locationRows,
        findCourtsByLocation: async (location) => { state.searched.push(location); return []; },
        findCourtById: async (id) => ({ id, approval_type: 'auto', location: 'Davao City' }),
    },
};
require.cache[modelPath('Booking')] = {
    id: modelPath('Booking'), filename: modelPath('Booking'), loaded: true,
    exports: {
        findBookingsForCourtOnDate: async () => state.detailed,
        findBookingsForCourtOnDateDetailed: async () => state.detailed,
        findApprovedPlayersForBooking: async () => state.approvedPlayers,
        findJoinRequestsByPlayerForBookings: async () => state.joinRequests,
    },
};
const controller = require('../src/controllers/courtController');

function call(handler, req) {
    return new Promise((resolve, reject) => {
        const res = { headers: {}, statusCode: 200,
            set(k, v) { this.headers[k] = v; return this; },
            status(code) { this.statusCode = code; return this; },
            json(body) { resolve({ status: this.statusCode, body, headers: this.headers }); } };
        handler(req, res, reject);
    });
}

test('buildCityList: trims, merges case variants, drops blanks, sorts, deterministic spelling', () => {
    const list = controller.buildCityList([
        { location: 'davao', court_count: 1 },
        { location: 'Davao', court_count: 3 },   // most used spelling wins
        { location: '  Cebu ', court_count: 1 },
        { location: 'cebu', court_count: 1 },    // tie -> alphabetically first ("Cebu" < "cebu")
        { location: '   ', court_count: 2 },
        { location: null, court_count: 1 },
        { location: 'Alabang', court_count: 1 },
    ]);
    assert.deepEqual(list, ['Alabang', 'Cebu', 'Davao']);
});

test('GET /courts/locations returns the folded list', async () => {
    state.locationRows = [{ location: 'Manila', court_count: 1 }, { location: 'MANILA', court_count: 1 }];
    const result = await call(controller.listLocations, { user: { id: 'p1' } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { locations: ['MANILA'] });
});

test('GET /courts?location= trims input and rejects blank or repeated values', async () => {
    state.searched = [];
    const ok = await call(controller.listCourtsByLocation, { query: { location: '  davao  ' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(state.searched, ['davao']);
    for (const location of [undefined, '', '   ', ['a', 'b']]) {
        const bad = await call(controller.listCourtsByLocation, { query: { location } });
        assert.equal(bad.status, 400);
    }
    assert.equal(state.searched.length, 1, 'rejected requests never reach the database');
});

test('search results and availability show the picker\'s one spelling of the city', async () => {
    state.locationRows = [{ location: 'Cebu', court_count: 2 }, { location: 'cEBU', court_count: 1 }];
    const model = require('../src/models/Court');
    const original = model.findCourtsByLocation;
    model.findCourtsByLocation = async () => [
        { id: 1, location: 'Cebu' }, { id: 2, location: '  cEBU  ' }, { id: 3, location: ' Cebu ' },
    ];
    try {
        const r = await call(controller.listCourtsByLocation, { query: { location: 'cebu' } });
        assert.deepEqual(r.body.courts.map((c) => c.location), ['Cebu', 'Cebu', 'Cebu']);
    } finally { model.findCourtsByLocation = original; }
});

test('non-breaking-space padding is trimmed like the SQL trim set (one city, found by search)', () => {
    assert.deepEqual(controller.buildCityList([
        { location: ' Cebu ', court_count: 1 }, { location: 'Cebu', court_count: 1 },
    ]), ['Cebu']);
    const { TRIM_CHARS } = jest_free_trim();
    for (const ch of [' ', ' ', '﻿', '　']) assert.ok(TRIM_CHARS.includes(ch));
    // every character String.trim() removes is in the SQL set
    for (let c = 0; c < 0x10000; c++) {
        const ch = String.fromCharCode(c);
        if (ch.trim() === '') assert.ok(TRIM_CHARS.includes(ch), `missing U+${c.toString(16)}`);
    }
});

// The real model needs a pool; evaluate only its two constant declarations.
function jest_free_trim() {
    const src = require('node:fs').readFileSync(modelPath('Court'), 'utf8');
    const m = src.match(/const TRIM_CODE_POINTS = [\s\S]*?const TRIM_CHARS = [^\n]*;/);
    return { TRIM_CHARS: new Function(`${m[0]}; return TRIM_CHARS;`)() };
}

function availabilityFor(userId) {
    state.detailed = [{ id: 'b1', start_hour: 9, status: 'approved', booked_by: 'owner',
        owner_name: 'Olive Owner', owner_photo_url: '/uploads/owner.png' }];
    state.approvedPlayers = [
        { join_request_id: 'j1', player_id: 'm1', full_name: 'Mia Member', photo_url: '/uploads/m1.png' },
        { join_request_id: 'j2', player_id: 'm2', full_name: 'Max Member', photo_url: null },
    ];
    return call(controller.getAvailability, { params: { courtId: 'c1' }, query: { date: '2026-12-30' }, user: { id: userId } });
}
const slot9 = (result) => result.body.slots.find((s) => s.startHour === 9);

test('availability: owner and approved members keep the roster; count is owner + approved', async () => {
    for (const viewer of ['owner', 'm1', 'm2']) {
        const slot = slot9(await availabilityFor(viewer));
        assert.equal(slot.status, 'mine-approved');
        assert.equal(slot.playerCount, 3);
        assert.equal(slot.ownerName, 'Olive Owner');
        assert.equal(slot.players.length, 2);
    }
});

test('availability: unrelated, pending and declined viewers get a count and no identities', async () => {
    const cases = [['stranger', []], ['pending', [{ booking_id: 'b1', status: 'pending' }]],
        ['declined', [{ booking_id: 'b1', status: 'disapproved' }]]];
    for (const [viewer, requests] of cases) {
        state.joinRequests = requests;
        const result = await availabilityFor(viewer);
        const slot = slot9(result);
        assert.equal(slot.playerCount, 3, viewer);
        assert.equal(slot.bookingId, 'b1', 'Pasalo still needs the booking id');
        for (const field of ['players', 'ownerName', 'ownerPhotoUrl']) {
            assert.ok(!(field in slot), `${viewer}: ${field} must be absent`);
        }
        const wire = JSON.stringify(result.body);
        for (const secret of ['Olive', 'Mia', 'Max', 'owner.png', 'm1.png', 'm1', 'm2']) {
            assert.ok(!wire.includes(secret), `${viewer}: response leaks ${secret}`);
        }
        assert.equal(result.headers['Cache-Control'], 'private, no-store');
    }
    assert.equal(state.joinRequests.length, 1);
    state.joinRequests = [];
});

test('availability: repeated calls give the same hidden answer; court city is included', async () => {
    const first = await availabilityFor('stranger');
    const second = await availabilityFor('stranger');
    assert.deepEqual(first.body, second.body);
    assert.equal(first.body.court.location, 'Davao City');
    assert.equal(slot9(first).status, 'approved');
});
