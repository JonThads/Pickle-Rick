// =============================================================================
// Court controller
// =============================================================================
// Covers BR-04, BR-05, FR-02, UC-03.

const Court = require('../models/Court');
const Booking = require('../models/Booking');

/**
 * POST /api/courts  (admin only - see courtRoutes.js)
 */

async function createCourt(req, res, next) {
    try {
        const { name, address, location, hourlyRatePhp, approvalType } = req.body;

        if (!name || !address || !location || hourlyRatePhp == null) {
            return res.status(400).json({ error: 'name, address, location, and hourlyRatePhp are required' });
        }
        if (approvalType && !['auto', 'manual'].includes(approvalType)) {
            return res.status(400).json({ error: 'approvalType must be either "auto" or "manual"' });
        }

        const court = await Court.createCourt({
            adminId: req.user.id, // taken from the verified JWT, never from the request body
            name, 
            address, 
            location, 
            hourlyRatePhp, 
            approvalType: approvalType || 'manual', // BR-04: configurable per court, manual by default
        });
        res.status(201).json({ court });

    } catch (error) {
        next(error);
    }
}

/**
 * GET /api/courts/mine  (admin only)
 * BR-05: "a list of all courts managed by a specific admin"
 */

async function listMyCourts(req, res, next) {
    try {
        const courts = await Court.findCourtsByAdmin(req.user.id);
        res.json({ courts });
    } catch (error) {
        next(error);
    }
}

/**
 * PR-136: fold the stored location spellings into one entry per city.
 * Case and surrounding spaces are ignored when grouping. The displayed
 * spelling is the most used one; ties go to the alphabetically first spelling
 * so the answer never changes between requests. Result is sorted A-Z.
 * Pure function so it can be unit tested without a database.
 */
function buildCityMap(rows) {
    const groups = new Map();
    for (const row of rows) {
        // String.trim() removes the same characters as the SQL trim set
        // (Court.TRIM_CHARS), so list and search never disagree.
        const spelling = String(row.location ?? '').trim();
        if (!spelling) continue; // blank locations are never offered
        const key = spelling.toLowerCase();
        const group = groups.get(key) || new Map();
        group.set(spelling, (group.get(spelling) || 0) + (Number(row.court_count) || 1));
        groups.set(key, group);
    }
    const canonical = new Map(); // lower-case key -> the one displayed spelling
    for (const [key, spellings] of groups) {
        const [best] = [...spellings.entries()].sort(
            (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
        );
        canonical.set(key, best[0]);
    }
    return canonical;
}

function buildCityList(rows) {
    return [...buildCityMap(rows).values()].sort(
        (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : 1)
    );
}

/**
 * PR-136 / FR-14: rewrite a court's stored location to the city's one displayed
 * spelling, so cards and headings match the picker ("  cEBU " shows as "Cebu").
 * `map` comes from buildCityMap; an unknown or blank value is just trimmed.
 */
function withCanonicalLocation(court, map) {
    const trimmed = String(court.location ?? '').trim();
    return { ...court, location: map.get(trimmed.toLowerCase()) || trimmed };
}

/**
 * GET /api/courts/locations  (any logged-in user)
 * PR-136: the cities that currently have courts, for the player's city picker.
 */

async function listLocations(req, res, next) {
    try {
        const rows = await Court.findLocationCounts();
        res.json({ locations: buildCityList(rows) });
    } catch (error) {
        next(error);
    }
}

/**
 * GET /api/courts?location=Davao  (any logged-in user)
 * PR-136 / FR-14: players may search any city; the profile location is only
 * their default. Matching ignores letter case and surrounding spaces, and each
 * returned court carries the city's one displayed spelling.
 */

async function listCourtsByLocation(req, res, next) {
    try {
        const { location } = req.query;
        // A repeated parameter (?location=a&location=b) arrives as an array.
        if (typeof location !== 'string' || !location.trim()) {
            return res.status(400).json({ error: 'location query parameter is required' });
        }

        const found = await Court.findCourtsByLocation(location.trim());
        const map = buildCityMap(await Court.findLocationCounts());
        res.json({ courts: found.map((c) => withCanonicalLocation(c, map)) });
    } catch (error) {
        next(error);
    }
}

/**
 * GET /api/courts/:courtId/availability?date=YYYY-MM-DD  (any logged-in role)
 * Powers the Player dashboard's calendar + hourly-slot booking flow.
 * Reshapes the raw booking rows into a per-hour status array. Rival PENDING
 * requesters stay anonymous (a Player only needs to know a slot is still
 * requestable).
 *
 * PR-136 privacy: because players can now search any city, a confirmed
 * booking's roster (names and photos) goes ONLY to its owner and approved
 * Pasalo members. Everyone else - unrelated players, pending and declined
 * requesters - gets `playerCount` (owner + approved members) and nothing that
 * identifies anyone. The filtering happens here on the server; the response
 * never carries the fields, so the browser cannot reveal them.
 */

async function getAvailability(req, res, next) {
    try {
        // Personalised per viewer: never let a shared cache replay it.
        res.set('Cache-Control', 'private, no-store');

        const { courtId } = req.params;
        const { date } = req.query;
        if (!date) {
            return res.status(400).json({ error: 'date query param (YYYY-MM-DD) is required' });
        }

        const court = await Court.findCourtById(courtId);
        if (!court) {
            return res.status(404).json({ error: 'Court not found' });
        }

        const bookings = await Booking.findBookingsForCourtOnDate(courtId, date);

        const detailed = await Booking.findBookingsForCourtOnDateDetailed(courtId, date);

        // PR-118: my own Pasalo requests on this day's approved bookings, so a
        // slot I already asked to join isn't offered as "Join (Pasalo)" again.
        const myJoinRequests = await Booking.findJoinRequestsByPlayerForBookings(
            req.user.id,
            detailed.filter((b) => b.status === 'approved').map((b) => b.id)
        );

        const slots = [];
        for (let startHour = 0; startHour < 24; startHour++) {
            const approved = detailed.find((b) => b.start_hour === startHour && b.status === 'approved');
            const myPendingBooking = bookings.find(
                (b) => b.start_hour === startHour && b.booked_by === req.user.id && b.status === 'pending'
            );

            if (approved) {
                const players = await Booking.findApprovedPlayersForBooking(approved.id);
                // The owner is one seat; approved members fill the rest.
                // Pending and declined requests never count.
                const playerCount = 1 + players.length;
                // "Mine" isn't just the owner - an approved Pasalo joiner is
                // just as confirmed for this slot, and must NOT see "Join
                // (Pasalo)" again (that re-request 409s on the unique
                // booking_players(booking_id, player_id) constraint).
                const isOwner = approved.booked_by === req.user.id;
                const isJoinedPlayer = players.some((p) => p.player_id === req.user.id);
                if (isOwner || isJoinedPlayer) {
                    slots.push({
                        startHour, status: 'mine-approved', bookingId: approved.id, playerCount,
                        ownerName: approved.owner_name, ownerPhotoUrl: approved.owner_photo_url, players,
                    });
                } else {
                    const myRequest = myJoinRequests.find((r) => r.booking_id === approved.id);
                    // A pending/disapproved request still occupies the unique
                    // (booking_id, player_id) row, so re-requesting would 409.
                    const status =
                        myRequest?.status === 'pending' ? 'mine-join-pending'
                        : myRequest?.status === 'disapproved' ? 'mine-join-disapproved'
                        : 'approved';
                    const slot = { startHour, status, bookingId: approved.id, playerCount };
                    // PR-138 (ARG-04): a player who backed out may ask again only
                    // while the booking has not started and has a free seat
                    // (the same rules the API enforces under its locks). When
                    // either fails, say so instead of offering a Join that 409s.
                    // First-time requests (no row) keep their existing behaviour.
                    if (myRequest?.status === 'withdrawn') {
                        const canRequestAgain =
                            playerCount < Booking.MAX_PLAYERS_PER_BOOKING &&
                            await Booking.isBeforeStart(undefined, approved.id);
                        slot.canRequestAgain = canRequestAgain;
                        if (!canRequestAgain) slot.status = 'mine-join-withdrawn';
                    }
                    // bookingId stays: Pasalo needs it to ask to join.
                    slots.push(slot);
                }
            } else if (myPendingBooking) {
                slots.push({ startHour, status: 'mine-pending' });
            } else if (bookings.some((b) => b.start_hour === startHour && b.status === 'pending')) {
                slots.push({ startHour, status: 'requestable' }); // manual court: others are pending too, you can still ask
            } else {
                slots.push({ startHour, status: 'available' });
            }
        }

        // PR-136: the court's city lets the UI show where the player is booking.
        const city = withCanonicalLocation(court, buildCityMap(await Court.findLocationCounts()));
        res.json({ court: { id: court.id, approvalType: court.approval_type, location: city.location }, slots });
    } catch (error) {
        next(error);
    }
}

module.exports = { createCourt, listMyCourts, listCourtsByLocation, listLocations, getAvailability, buildCityList, buildCityMap, withCanonicalLocation };
