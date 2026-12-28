// =============================================================================
// Court search helpers for the Player dashboard (PR-136)
// =============================================================================
// Framework-free so they can be tested with `node --test` (no React, no DOM).
//
// PR-136 / FR-14: the profile location is only the player's HOME city - the
// default search. Players may search and book in any city, and doing so never
// changes the profile.

/** Trim a city name; anything that is not a string becomes ''. */
export function normalizeCity(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Cities are the same when they differ only in letter case or surrounding spaces. */
export function sameCity(a, b) {
  const x = normalizeCity(a).toLowerCase();
  return x !== '' && x === normalizeCity(b).toLowerCase();
}

/**
 * Options for the city picker: the cities the server listed, plus the player's
 * home city when no court exists there yet (decision 1: the home city stays
 * selectable so its empty state can be shown). One entry per city however it
 * was spelled - the server's spelling wins over the profile's - sorted A-Z.
 */
export function buildCityOptions(locations, home) {
  const options = [];
  const add = (name) => {
    const city = normalizeCity(name);
    if (city && !options.some((o) => sameCity(o, city))) options.push(city);
  };
  (Array.isArray(locations) ? locations : []).forEach(add);
  add(home);
  return options.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : 1));
}

/** The option that spells `city` (so the <select> value matches), else `city` trimmed. */
export function matchCityOption(options, city) {
  return options.find((o) => sameCity(o, city)) ?? normalizeCity(city);
}

/**
 * Players shown as "n/8" on a slot. Outsiders only receive `playerCount`
 * (owner + approved members); owners and members also get the roster, whose
 * length + 1 (the owner) is the same number. Unknown -> null (show nothing).
 */
export function slotSeatCount(slot) {
  if (Number.isInteger(slot?.playerCount)) return slot.playerCount;
  if (Array.isArray(slot?.players)) return slot.players.length + 1;
  return null;
}

/**
 * A "latest request wins" gate. start() hands out an id for a new request;
 * only the most recent id is current, and invalidate() makes every request
 * already in flight stale (city change, court change, account switch,
 * unmount). A reply whose id is no longer current must be ignored, so a slow
 * answer for city A can never replace the results for city B (A -> B -> A too:
 * the first A reply is stale even though the city is A again).
 */
export function createRequestGate() {
  let latest = 0;
  return {
    start: () => ++latest,
    isCurrent: (id) => id === latest,
    invalidate: () => { latest += 1; },
    // The id that is current right now, without starting a request. A booking /
    // Pasalo action records it when it begins and may refresh the screen only
    // while it is still current (the view - session, city, court, date - did
    // not change while the action was in flight).
    token: () => latest,
  };
}
