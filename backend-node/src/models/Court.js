// =============================================================================
// Court model
// =============================================================================

const pool = require('../config/db');

// PR-136 / FR-14: the one definition of "surrounding whitespace" for city names.
// It is the set JavaScript's String.trim() removes, so the SQL below (which gets
// it as a bound parameter) and the controller's JS trimming always agree - a
// location padded with non-breaking spaces is offered AND found.
const TRIM_CODE_POINTS = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];
const TRIM_CHARS = String.fromCodePoint(...TRIM_CODE_POINTS);

/**
 * Create a court (UC-03: Admin Court Management). Every court belongs to
 * exactly one admin, so `adminId` always comes from the logged-in user's
 * token, never from the request body - a player-facing form should never
 * be able to say "make me an admin's court".
 */

async function createCourt({ adminId, name, address, location, hourlyRatePhp, approvalType }) {
  const result = await pool.query(
    `INSERT INTO courts (admin_id, name, address, location, hourly_rate_php, approval_type)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [adminId, name, address, location, hourlyRatePhp, approvalType]
  );
  return result.rows[0];
}

/**
 * List every court owned by one admin (BR-05: "list of all courts managed
 * by a specific admin").
 */

async function findCourtsByAdmin(adminId) {
  const result = await pool.query(
    `SELECT *
     FROM courts
     WHERE admin_id = $1
     ORDER BY created_at DESC`, [adminId]
  );

  return result.rows;
}

/**
 * PR-136 / FR-14: list every court in a city. Players may search any city, so
 * the match ignores letter case and surrounding whitespace ("davao " finds
 * "Davao"). Uses the same trim set (TRIM_CHARS) as findLocationCounts so
 * discovery and search always agree. Every value is bound, never concatenated.
 */

async function findCourtsByLocation(location) {
  const result = await pool.query(
    `SELECT *
     FROM courts
     WHERE lower(btrim(location, $2::text)) = lower(btrim($1::text, $2::text))
     ORDER BY created_at DESC`, [location, TRIM_CHARS]
  );

  return result.rows;
}

/**
 * PR-136: every stored spelling of every court location with how many courts
 * use it (trimmed, blanks excluded). The controller folds case variants into
 * one city; this stays plain SQL.
 */

async function findLocationCounts() {
  const result = await pool.query(
    `SELECT btrim(location, $1::text) AS location, COUNT(*)::int AS court_count
     FROM courts
     WHERE btrim(location, $1::text) <> ''
     GROUP BY btrim(location, $1::text)`,
    [TRIM_CHARS]
  );

  return result.rows;
}


async function findCourtById(id) {
  const result = await pool.query(
    `SELECT *
     FROM courts
    WHERE id = $1`, [id]
  );

  return result.rows[0] || null;
}

module.exports = { TRIM_CHARS, createCourt, findCourtsByAdmin, findCourtsByLocation, findLocationCounts, findCourtById };
