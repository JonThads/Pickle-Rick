import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import CourtCard from '../components/CourtCard.jsx';
import CalendarPicker from '../components/CalendarPicker.jsx';
import Avatar from '../components/Avatar.jsx';
import PlayerSlots from '../components/PlayerSlots.jsx';
import CourtLinePattern from '../components/CourtLinePattern.jsx';
import PickleballWatermark from '../components/PickleballWatermark.jsx';
import Toast from '../components/Toast.jsx';
import NotificationsPanel from '../components/NotificationsPanel.jsx';
import { todayKey } from '../utils/date.js';
import {
  canWithdraw,
  isOutcomeUncertain,
  MEMBERSHIP_CHANNEL,
  SLOT_MEMBERSHIP_UNCONFIRMED,
  isOwnMembershipChange,
  markOutgoingWithdrawn,
  membershipChangeMessage,
  stripRosterForBooking,
  withdrawConfirmation,
  withdrawLabel,
} from '../utils/pasaloWithdraw.js';
import {
  buildCityOptions,
  createRequestGate,
  matchCityOption,
  normalizeCity,
  sameCity,
  slotSeatCount,
} from '../utils/courtSearch.js';

// Maps raw API error strings to short, player-friendly copy. Unknown
// messages pass through unchanged so nothing is ever hidden.
function friendlyError(message) {
  if (!message) return message;
  if (message.includes('duplicate entry')) {
    return "You've already requested this slot. Wait for the booking owner to respond.";
  }
  if (message.includes('maximum of 8 players')) {
    return 'This booking is full (8/8 players), so no more players can be added.';
  }
  return message;
}

function errorTitle(message) {
  if (!message) return undefined;
  if (message.includes('duplicate entry') || message.includes('already requested')) return 'Already requested';
  if (message.includes('maximum of 8 players')) return 'Booking is full';
  return 'Something went wrong';
}

// "Approved" and "Pending" both read as wax-seal stamps; "Cancelled" reads
// as the hazard-red stamp - same wax-seal-vs-hazard split used on the
// Admin slot-approvals cards.
const STAMP_CLASS = {
  approved: 'stamp stamp-wax',
  pending: 'stamp stamp-wax',
  cancelled: 'stamp stamp-hazard',
};

function formatHour(hour) {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}${hour < 12 ? 'AM' : 'PM'}`;
}

// Postgres DATE columns come back from the API as full timestamps
// ("2026-08-04T00:00:00.000Z") - only the first 10 characters are the
// calendar date we actually want to show.
function dateOnly(value) {
  return value ? String(value).slice(0, 10) : value;
}

const SLOT_LABELS = {
  available: 'Book',
  requestable: 'Request',
  approved: 'Join (Pasalo)',
  'mine-pending': 'Requested',
  'mine-join-pending': 'Requested',
  'mine-join-disapproved': 'Declined',
  // PR-138 (ARG-04): backed out and cannot ask again (started or full); the
  // server decides this, so no Join is offered that would be refused.
  'mine-join-withdrawn': 'Withdrawn',
  'mine-approved': 'Booked',
  // PR-138 (M4): membership unknown until the server answers; no Join offered.
  [SLOT_MEMBERSHIP_UNCONFIRMED]: 'Checking…',
};

const slotKey = (courtId, date, hour) => `${courtId}|${date}|${hour}`;

// Seat cap per booking (owner + approved members); mirrors the backend rule.
const MAX_PLAYERS = 8;

/**
 * Business Rules doc: "consecutive hour time slots booked by a specific
 * player... joined into one booking in the UI." The API still returns one
 * row per hour (schema.sql's own comment calls merging "a presentation-
 * layer job") - this groups runs of consecutive hours for the same
 * court/date/status into a single visual block.
 */
function groupConsecutiveBookings(bookings) {
  const sorted = [...bookings].sort((a, b) => {
    if (a.court_id !== b.court_id) return a.court_id.localeCompare(b.court_id);
    if (a.booking_date !== b.booking_date) return a.booking_date.localeCompare(b.booking_date);
    return a.start_hour - b.start_hour;
  });

  const blocks = [];
  for (const booking of sorted) {
    const last = blocks[blocks.length - 1];
    const isConsecutive =
      last &&
      last.court_id === booking.court_id &&
      last.booking_date === booking.booking_date &&
      last.status === booking.status &&
      last.endHour === booking.start_hour;

    if (isConsecutive) {
      last.endHour = booking.start_hour + 1;
      last.hours.push(booking.start_hour);
      last.ids.push(booking.id);
      last.hourRosters.push({ hour: booking.start_hour, players: booking.players || [] });
    } else {
      blocks.push({
        court_id: booking.court_id,
        court_name: booking.court_name,
        booking_date: booking.booking_date,
        status: booking.status,
        startHour: booking.start_hour,
        endHour: booking.start_hour + 1,
        hours: [booking.start_hour],
        ids: [booking.id],
        // PR-119: the 8-player cap and Pasalo approvals are per hour (each
        // hour is its own booking row), so the roster is kept per hour
        // instead of unioned - a union could read "9/8" even though no
        // single hour exceeds 8.
        hourRosters: [{ hour: booking.start_hour, players: booking.players || [] }],
      });
    }
  }
  return blocks;
}

export default function PlayerDashboard() {
  const { user, token } = useAuth();
  // PR-136 / FR-14: the profile location is the HOME city - the default
  // search. Browsing or booking elsewhere never touches the profile.
  const homeCity = normalizeCity(user?.location);
  // Anywhere the home city is shown it uses the picker's spelling ('Cebu', not the
  // profile's 'cEBU'), like every other city label. Looked up after the options state below.
  // Everything below belongs to one login session; a different account (or a
  // login in another tab) resets it.
  const sessionKey = `${user?.id ?? ''}|${token ?? ''}`;

  const [city, setCity] = useState(homeCity);
  const [cityOptions, setCityOptions] = useState(() => buildCityOptions([], homeCity));
  const homeCityLabel = homeCity ? matchCityOption(cityOptions, homeCity) : '';
  const [locationsError, setLocationsError] = useState(null);
  const [courts, setCourts] = useState([]);
  const [courtsLoading, setCourtsLoading] = useState(Boolean(homeCity));
  const [courtsError, setCourtsError] = useState(null);
  const [error, setError] = useState(null);

  const [selectedCourt, setSelectedCourt] = useState(null);
  const [bookingDate, setBookingDate] = useState(todayKey());
  const [showCalendar, setShowCalendar] = useState(false);
  const [slots, setSlots] = useState([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState(null);
  const [expandedHour, setExpandedHour] = useState(null);

  const [bookings, setBookings] = useState([]);
  const [incoming, setIncoming] = useState([]);
  const [outgoing, setOutgoing] = useState([]);
  // PR-138: ids of requests being withdrawn (ref blocks double clicks at once,
  // state re-renders the disabled button).
  const withdrawingRef = useRef(new Set());
  const [withdrawing, setWithdrawing] = useState(() => new Set());
  // PR-138 (QA M5): the same protection for booking / Join (Pasalo) clicks,
  // keyed by start hour, so a double click sends one request and shows progress.
  const slotBusyRef = useRef(new Set());
  const [slotBusy, setSlotBusy] = useState(() => new Set());
  // The court and date on screen RIGHT NOW. Async code started in an earlier
  // render reads this, not its own stale closure (QA M6).
  const latestViewRef = useRef({ selectedCourt: null, bookingDate: null });
  latestViewRef.current = { selectedCourt, bookingDate };
  // For a retry of the city list.
  const [locationsTry, setLocationsTry] = useState(0);
  const [courtsTry, setCourtsTry] = useState(0);

  // One "latest wins" gate per kind of request (see utils/courtSearch.js).
  // `account` covers data that belongs to the login session; `courtsGate` and
  // `slotsGate` additionally go stale whenever the city / court / date change.
  const gates = useRef(null);
  if (!gates.current) {
    gates.current = {
      account: createRequestGate(),
      locations: createRequestGate(),
      courts: createRequestGate(),
      slots: createRequestGate(),
      // `lists`: latest "my bookings / Pasalo" reload wins.
      lists: createRequestGate(),
      // `view`: the screen a booking / Pasalo action started on (session, city,
      // court, date). It is invalidated whenever any of them changes, so an
      // action that completes later cannot refresh a different court's slots.
      view: createRequestGate(),
    };
  }
  const { account: accountGate, locations: locationsGate, courts: courtsGate, slots: slotsGate, lists: listsGate, view: viewGate } = gates.current;

  // New session (first load, account switch, login in another tab): drop the
  // previous account's state and ignore anything still in flight for it.
  useEffect(() => {
    const accountId = accountGate.start();
    viewGate.invalidate();
    setCity(homeCity);
    setCourts([]);
    setCourtsError(null);
    setSelectedCourt(null);
    setSlots([]);
    setSlotsError(null);
    setExpandedHour(null);
    setShowCalendar(false);
    setBookings([]);
    setIncoming([]);
    setOutgoing([]);
    setError(null);
    const listsId = listsGate.start();
    loadBookings(accountId, listsId);
    loadJoinRequests(accountId, listsId);
    return () => accountGate.invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // City list (decision 4: the server trims, de-duplicates and sorts; the
  // home city is added when it has no courts so it stays selectable).
  useEffect(() => {
    const id = locationsGate.start();
    setLocationsError(null);
    setCityOptions(buildCityOptions([], homeCity));
    api.listCourtLocations()
      .then(({ locations }) => {
        if (!locationsGate.isCurrent(id)) return;
        setCityOptions(buildCityOptions(locations, homeCity));
      })
      .catch((err) => {
        if (locationsGate.isCurrent(id)) setLocationsError(err.message);
      });
    return () => locationsGate.invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, locationsTry]);

  // Courts for the chosen city. The cleanup makes the reply to any earlier
  // city stale, so A -> B -> A can never show B's (or the first A's) courts.
  useEffect(() => {
    setCourts([]);
    setCourtsError(null);
    if (!city) {
      setCourtsLoading(false);
      return undefined;
    }
    const id = courtsGate.start();
    setCourtsLoading(true);
    api.listCourts(city)
      .then(({ courts }) => {
        if (!courtsGate.isCurrent(id)) return;
        setCourts(courts);
        setCourtsLoading(false);
      })
      .catch((err) => {
        if (!courtsGate.isCurrent(id)) return;
        setCourtsError(err.message);
        setCourtsLoading(false);
      });
    return () => courtsGate.invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [city, sessionKey, courtsTry]);

  // A reply is applied only if the login session is unchanged (accountId) and
  // no newer reload of the same lists started since (listsId).
  const listReplyCurrent = (accountId, listsId) =>
    accountGate.isCurrent(accountId) && listsGate.isCurrent(listsId);

  async function loadBookings(accountId, listsId) {
    try {
      const { bookings } = await api.listMyBookings();
      if (listReplyCurrent(accountId, listsId)) setBookings(bookings);
    } catch (err) {
      if (listReplyCurrent(accountId, listsId)) setError(err.message);
    }
  }

  async function loadJoinRequests(accountId, listsId) {
    try {
      const [{ joinRequests: inc }, { joinRequests: out }] = await Promise.all([
        api.listIncomingJoinRequests(),
        api.listOutgoingJoinRequests(),
      ]);
      if (!listReplyCurrent(accountId, listsId)) return;
      setIncoming(inc);
      setOutgoing(out);
    } catch (err) {
      if (listReplyCurrent(accountId, listsId)) setError(err.message);
    }
  }

  // Availability for the selected court + date. Each call takes a fresh id, so
  // only the newest reply is applied; the effect cleanup (court / date / city
  // / account change) makes every reply still in flight stale.
  async function loadSlots() {
    // Read the view from the ref: this may be called from an action begun in an
    // older render, and must load what is on screen now.
    const { selectedCourt: court, bookingDate: date } = latestViewRef.current;
    if (!court) {
      slotsGate.invalidate();
      setSlotsLoading(false);
      return;
    }
    const id = slotsGate.start();
    setSlotsLoading(true);
    setSlotsError(null);
    try {
      const { slots } = await api.getCourtAvailability(court.id, date);
      if (!slotsGate.isCurrent(id)) return;
      setSlots(slots);
    } catch (err) {
      if (slotsGate.isCurrent(id)) setSlotsError(err.message);
    } finally {
      if (slotsGate.isCurrent(id)) setSlotsLoading(false);
    }
  }

  useEffect(() => {
    // Court or date changed: actions started on the previous view are stale.
    viewGate.invalidate();
    setSlots([]);
    setExpandedHour(null);
    setSlotsLoading(false);
    setSlotsError(null);
    loadSlots();
    return () => slotsGate.invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCourt, bookingDate]);

  function handleSelectCourt(court) {
    setSelectedCourt((prev) => (prev?.id === court.id ? null : court));
    setBookingDate(todayKey());
  }

  // Decision 3: changing city clears the selected court, its availability, the
  // open hour and (with them) any unconfirmed slot. The court/slot effects'
  // cleanups also invalidate the requests still in flight for the old city.
  function handleCityChange(next) {
    const nextCity = normalizeCity(next);
    if (nextCity === city) return;
    viewGate.invalidate(); // a pending booking / Pasalo action must not refresh the new city
    setCity(nextCity);
    setSelectedCourt(null);
    setSlots([]);
    setExpandedHour(null);
    setShowCalendar(false);
    setBookingDate(todayKey());
  }

  // What an action looked like when it started: the login session and the view
  // (city / court / date). A booking or Pasalo reply may come back after the
  // player changed either; `ctx` lets it notice and skip what no longer fits.
  const captureActionContext = () => ({ account: accountGate.token(), view: viewGate.token() });

  async function refreshAfterAction(ctx, { alwaysReloadSlots = false } = {}) {
    // Another account is signed in now: nothing here belongs to it.
    if (!accountGate.isCurrent(ctx.account)) return;
    const listsId = listsGate.start();
    const tasks = [loadBookings(ctx.account, listsId), loadJoinRequests(ctx.account, listsId)];
    // Availability only if the same court and date are still on screen. This
    // closure is from the render the action began in, so without the check it
    // would reload the OLD court's slots over the newly selected one (PR-136).
    // Exception: after leaving a game the slots must be reloaded for whatever
    // is on screen, because the invalidation above dropped any reply in flight.
    if (alwaysReloadSlots || viewGate.isCurrent(ctx.view)) tasks.push(loadSlots());
    await Promise.all(tasks);
  }

  async function handleSlotClick(slot) {
    // Already-confirmed/requested slots don't trigger a new API call -
    // clicking just expands an inline panel showing who's playing (or, for
    // a still-pending request, a reminder that it's awaiting approval).
    if (['mine-pending', 'mine-approved', 'mine-join-pending', 'mine-join-disapproved', 'mine-join-withdrawn', SLOT_MEMBERSHIP_UNCONFIRMED].includes(slot.status)) {
      setExpandedHour((h) => (h === slot.startHour ? null : slot.startHour));
      return;
    }

    // One request per slot at a time (QA M5): the ref blocks a second click at
    // once; the state shows progress and disables the button.
    const busyKey = slotKey(selectedCourt?.id, bookingDate, slot.startHour);
    if (slotBusyRef.current.has(busyKey)) return;
    slotBusyRef.current.add(busyKey);
    setSlotBusy(new Set(slotBusyRef.current));

    setError(null);
    const ctx = captureActionContext();
    try {
      if (slot.status === 'approved') {
        await api.requestToJoin(slot.bookingId);
      } else {
        await api.createBooking({ courtId: selectedCourt.id, bookingDate, startHour: slot.startHour });
      }
      await refreshAfterAction(ctx);
    } catch (err) {
      // A different account must not see the previous account's error.
      if (accountGate.isCurrent(ctx.account)) {
        setError(err.message);
        refreshAfterAction(ctx); // the slot may have changed under us (full, started)
      }
    } finally {
      slotBusyRef.current.delete(busyKey);
      setSlotBusy(new Set(slotBusyRef.current));
    }
  }

  async function handleRespond(joinRequestId, approve, requestedAt) {
    const ctx = captureActionContext();
    try {
      // requestedAt binds the decision to the request the owner actually saw.
      await api.respondToJoinRequest(joinRequestId, approve, requestedAt);
      await refreshAfterAction(ctx);
    } catch (err) {
      if (accountGate.isCurrent(ctx.account)) {
        setError(err.message);
        refreshAfterAction(ctx); // a stale (409) decision: show the current list
      }
    }
  }

  // PR-138 (FR-15, UC-05-04): withdraw a pending request / leave an approved
  // game. Confirmation first; cancelling it sends nothing. `withdrawing` holds
  // the request ids in flight so a double click cannot submit twice.
  async function handleWithdraw(req) {
    if (withdrawingRef.current.has(req.id)) return;
    if (!window.confirm(withdrawConfirmation(req.status, req))) return;
    withdrawingRef.current.add(req.id);
    setWithdrawing(new Set(withdrawingRef.current));
    setError(null);
    const ctx = captureActionContext();
    try {
      await api.withdrawJoinRequest(req.id, req.requested_at);
      if (accountGate.isCurrent(ctx.account)) {
        // Privacy (AC-07, QA M6): any availability reply still in flight was
        // asked for while this player was a member and may carry names and
        // photos. Invalidate it so it can never be applied after departure.
        slotsGate.invalidate();
        // Then drop the roster locally at once, so names and photos are gone
        // even if the reload below is slow or fails. The server already
        // refuses them to a former member.
        setExpandedHour(null);
        setBookings((list) => list.filter((b) => b.id !== req.booking_id));
        setSlots((list) => stripRosterForBooking(list, req.booking_id, req.status === 'approved' ? 1 : 0, MAX_PLAYERS));
        // QA M1: show "withdrawn" and drop the button now, so a failed reload
        // cannot leave an actionable request that the server will refuse.
        setOutgoing((list) => markOutgoingWithdrawn(list, req.id));
        announceMembershipChange(req.booking_id); // M3: other tabs drop their roster
      }
      // loadSlots reads the court/date on screen now, so a reload happens even
      // when the player moved to another view while the request was running.
      await refreshAfterAction(ctx, { alwaysReloadSlots: true });
    } catch (err) {
      // e.g. the start time passed, or the owner changed the request first.
      if (accountGate.isCurrent(ctx.account)) {
        setError(err.message);
        if (isOutcomeUncertain(err)) {
          // ARG-01: the server may have committed the departure although the
          // reply was lost. Hide names and photos until an availability reply
          // proves this player is still a member; a failed reload therefore
          // leaves the safe count-only view, never the old roster.
          slotsGate.invalidate();
          setExpandedHour(null);
          setSlots((list) => stripRosterForBooking(list, req.booking_id, 0, MAX_PLAYERS, true));
          announceMembershipChange(req.booking_id);
        }
        // Show the true state; the slot reload restores the roster only if
        // membership is confirmed.
        refreshAfterAction(ctx, { alwaysReloadSlots: true });
      }
    } finally {
      withdrawingRef.current.delete(req.id);
      setWithdrawing(new Set(withdrawingRef.current));
    }
  }

  // M3 (AC-07): tell the other tabs of this account that membership changed.
  const channelRef = useRef(null);
  function announceMembershipChange(bookingId) {
    channelRef.current?.postMessage(membershipChangeMessage(user?.id, bookingId));
  }

  // Latest handler in a ref so the channel listener never uses a stale closure.
  const onMembershipChangeRef = useRef(null);
  onMembershipChangeRef.current = (bookingId) => {
    // Drop any roster reply in flight and hide cached names/photos now; the
    // reload then shows what the server allows (count only for a former member).
    slotsGate.invalidate();
    setExpandedHour(null);
    setSlots((list) => stripRosterForBooking(list, bookingId, 0, MAX_PLAYERS, true));
    refreshAfterAction(captureActionContext(), { alwaysReloadSlots: true });
  };

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const channel = new BroadcastChannel(MEMBERSHIP_CHANNEL);
    channelRef.current = channel;
    channel.onmessage = (e) => {
      if (isOwnMembershipChange(e.data, user?.id)) onMembershipChangeRef.current(e.data.bookingId);
    };
    return () => { channelRef.current = null; channel.close(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // M3: returning to a tab revalidates availability, so a roster cached while
  // the tab was in the background is replaced by what the server allows now.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        refreshAfterAction(captureActionContext(), { alwaysReloadSlots: true });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  const myBookingBlocks = useMemo(() => groupConsecutiveBookings(bookings), [bookings]);
  const expandedSlot = slots.find((s) => s.startHour === expandedHour);

  return (
    <div className="page">
      <span className="label-tag">PLAYER DASHBOARD</span>
      <div className="order-head">
        <h2>Find a court</h2>
        <Link className="button-link" to="/player/orders">My orders</Link>
      </div>

      {/* PR-33 / FR-13: unread indicator + list; loads with the dashboard. */}
      <NotificationsPanel />

      <Toast title={errorTitle(error)} message={friendlyError(error)} onClose={() => setError(null)} />

      {/* PR-136: pick any city; the profile location is only the default. */}
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end', maxWidth: 520, marginBottom: '0.5rem' }}>
        <label style={{ flex: 1, minWidth: 180 }}>
          City
          <select
            value={city ? matchCityOption(cityOptions, city) : ''}
            onChange={(e) => handleCityChange(e.target.value)}
          >
            {!city && <option value="">Choose a city</option>}
            {cityOptions.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="secondary"
          onClick={() => handleCityChange(homeCity)}
          disabled={!homeCity || sameCity(city, homeCity)}
          title={homeCity ? `Back to ${homeCityLabel}` : 'Set your location in Profile to have a home city'}
        >
          Use home city
        </button>
      </div>
      {!homeCity && !city && (
        <p style={{ color: 'var(--color-ink-muted)' }}>Choose a city to see its courts. You can save a home city in your profile.</p>
      )}
      {locationsError && (
        <p role="alert" style={{ color: 'var(--color-ink-muted)' }}>
          Couldn't load the city list ({locationsError}).{' '}
          <button type="button" className="secondary" onClick={() => setLocationsTry((n) => n + 1)}>Try again</button>
        </p>
      )}
      <div style={{ marginBottom: '1rem' }} />


      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        {courts.map((court, i) => (
          <div key={court.id}>
            <CourtCard
              court={court}
              locationLabel={matchCityOption(cityOptions, court.location)}
              onBook={() => handleSelectCourt(court)}
              shopPath={`/player/courts/${court.id}/shop`}
              selected={selectedCourt?.id === court.id}
              motif={i % 2 === 0 ? 'pickleball' : 'pickle'}
            />

            {selectedCourt?.id === court.id && (
              /* PR-116: overflow: visible overrides .motif-card's clipping -
                 the calendar popover opens below the date button and would
                 otherwise be cut off at the card edge. The court-line SVG is
                 sized 100% of the card, so it can't spill anyway. */
              <div className="card motif-card" style={{ marginTop: '0.5rem', padding: 0, overflow: 'visible' }}>
                <div style={{ padding: '1.25rem', position: 'relative' }}>
                  <CourtLinePattern lines="both" />
                  {/* PR-136: say where the booking is before any slot is confirmed. */}
                  <p className="label-tag" style={{ position: 'relative', margin: '0 0 0.75rem' }}>
                    Booking at {court.name} in {matchCityOption(cityOptions, court.location)}
                    {homeCity && !sameCity(court.location, homeCity) ? ` (not your home city, ${homeCityLabel})` : ''}
                  </p>
                  <div style={{ position: 'relative', display: 'inline-block', marginBottom: '1rem' }}>
                    <button type="button" className="secondary" onClick={() => setShowCalendar((s) => !s)}>
                      {bookingDate}
                    </button>
                    {showCalendar && (
                      <CalendarPicker
                        value={bookingDate}
                        onSelect={setBookingDate}
                        onClose={() => setShowCalendar(false)}
                      />
                    )}
                  </div>

                {slotsLoading && <p style={{ position: 'relative', color: 'var(--color-ink-muted)' }}>Loading availability…</p>}
                {slotsError && (
                  <p role="alert" style={{ position: 'relative', color: 'var(--color-ink-muted)' }}>
                    Couldn't load availability ({slotsError}).{' '}
                    <button type="button" className="secondary" onClick={loadSlots}>Try again</button>
                  </p>
                )}
                <div className="slot-grid" style={{ position: 'relative' }}>
                  {slots.map((slot) => {
                    // PR-136: outsiders get only `playerCount` (owner + approved
                    // members), never names; owners/members also get the roster.
                    const seatCount = slotSeatCount(slot);
                    const busy = slotBusy.has(slotKey(court.id, bookingDate, slot.startHour));
                    return (
                      <button
                        type="button"
                        key={slot.startHour}
                        className={`slot-button ${slot.status}`}
                        disabled={busy}
                        aria-busy={busy}
                        onClick={() => handleSlotClick(slot)}
                      >
                        {formatHour(slot.startHour)}
                        <br />
                        <span style={{ fontSize: '0.72rem' }}>{busy ? 'Working…' : SLOT_LABELS[slot.status]}</span>
                        {seatCount != null && (
                          <>
                            <br />
                            <span style={{ fontSize: '0.65rem' }}>{seatCount}/8</span>
                          </>
                        )}
                      </button>
                    );
                  })}
                </div>

                {expandedSlot && (
                  <div className="accordion-body" style={{ borderTop: '1px solid var(--color-border)', marginTop: '1rem', paddingTop: '1rem' }}>
                    <p className="label-tag" style={{ marginBottom: '0.5rem' }}>
                      {formatHour(expandedSlot.startHour)} - {{
                        'mine-pending': 'awaiting admin approval',
                        'mine-join-pending': 'awaiting approval from the booking owner',
                        'mine-join-disapproved': 'the booking owner declined your request',
                        'mine-join-withdrawn': 'you backed out, and asking again is closed (full or already started)',
                        [SLOT_MEMBERSHIP_UNCONFIRMED]: 'confirming your membership with the server',
                      }[expandedSlot.status] || 'players in this booking'}
                    </p>
                    {expandedSlot.status === 'mine-approved' && (
                      <PlayerSlots
                        owner={{ full_name: expandedSlot.ownerName, photo_url: expandedSlot.ownerPhotoUrl }}
                        players={expandedSlot.players}
                      />
                    )}
                  </div>
                )}
                </div>
              </div>
            )}
          </div>
        ))}
        {courtsLoading && <p style={{ color: 'var(--color-ink-muted)' }}>Loading courts…</p>}
        {courtsError && (
          <p role="alert" style={{ color: 'var(--color-ink-muted)' }}>
            Couldn't load courts in {city} ({courtsError}).{' '}
            <button type="button" className="secondary" onClick={() => setCourtsTry((n) => n + 1)}>Try again</button>
          </p>
        )}
        {/* Decision 1: a home city without courts stays selected, with this
            empty state, and another city can be chosen. */}
        {city && !courtsLoading && !courtsError && courts.length === 0 && (
          <p style={{ color: 'var(--color-ink-muted)' }}>No courts in {city} yet. Choose another city above.</p>
        )}
      </div>

      <h2 className="section-divider" style={{ marginTop: '2.5rem', paddingTop: '2rem' }} id="my-bookings">My bookings</h2>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        {myBookingBlocks.map((block) => (
          <div key={block.ids.join('-')} className="card motif-card" style={{ padding: '1rem' }}>
            <PickleballWatermark size={60} opacity={0.13} />
            <span className={STAMP_CLASS[block.status] || 'stamp stamp-wax'}>{block.status}</span>
            <p style={{ margin: '0.5rem 0 0.35rem' }}>
              {block.court_name} · {dateOnly(block.booking_date)} · {block.hours.map(formatHour).join(' - ')}
            </p>
            <span className="label-tag">{block.hours.length} hour{block.hours.length > 1 ? 's' : ''}</span>
            {block.status === 'approved' && (
              <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                {block.hourRosters.map((roster) => (
                  <div key={roster.hour}>
                    <span className="label-tag">{formatHour(roster.hour)}</span>
                    <PlayerSlots owner={{ full_name: user.full_name, photo_url: user.photo_url }} players={roster.players} />
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {myBookingBlocks.length === 0 && <p style={{ color: 'var(--color-ink-muted)' }}>No bookings yet.</p>}
      </div>

      <h2 className="section-divider" style={{ marginTop: '2.5rem', paddingTop: '2rem' }} id="pasalo">Incoming Pasalo requests</h2>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
        {incoming.map((req) => (
          <div key={req.id} className="card" style={{ display: 'flex', alignItems: 'center', gap: '1rem', padding: '1rem' }}>
            <Avatar name={req.requester_name} photoUrl={req.requester_photo_url} />
            <div style={{ flex: 1 }}>
              <strong>{req.requester_name}</strong>
              <p className="label-tag" style={{ margin: '0.2rem 0 0' }}>
                {req.court_name} · {dateOnly(req.booking_date)} · {formatHour(req.start_hour)}
              </p>
            </div>
            <button type="button" onClick={() => handleRespond(req.id, true, req.requested_at)}>Approve</button>
            <button type="button" className="danger" onClick={() => handleRespond(req.id, false, req.requested_at)}>Reject</button>
          </div>
        ))}
        {incoming.length === 0 && <p style={{ color: 'var(--color-ink-muted)' }}>No pending requests.</p>}
      </div>

      <h2 style={{ marginTop: '2.5rem' }}>My Pasalo requests</h2>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
        {outgoing.map((req) => (
          <div key={req.id} className="card" style={{ padding: '1rem' }}>
            <span className="label-tag">{req.status}</span>
            <p style={{ margin: '0.25rem 0 0' }}>
              {req.court_name} · {dateOnly(req.booking_date)} · {formatHour(req.start_hour)}
            </p>
            {canWithdraw(req) && (
              <button
                type="button"
                className="secondary"
                style={{ marginTop: '0.5rem' }}
                disabled={withdrawing.has(req.id)}
                onClick={() => handleWithdraw(req)}
              >
                {withdrawing.has(req.id) ? 'Working…' : withdrawLabel(req.status)}
              </button>
            )}
          </div>
        ))}
        {outgoing.length === 0 && <p style={{ color: 'var(--color-ink-muted)' }}>You haven't asked to join anyone's booking.</p>}
      </div>

      <nav className="mobile-tabbar">
        <a className="tab active" href="#">Find</a>
        <a className="tab" href="#my-bookings">Bookings</a>
        <a className="tab" href="#pasalo">Pasalo</a>
        <Link className="tab" to="/profile">Profile</Link>
      </nav>
    </div>
  );
}
