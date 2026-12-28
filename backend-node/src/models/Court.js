// =============================================================================
// Court model
// =============================================================================

const pool = require('../config/db');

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
 * PR-136 / BR-02: list every court in a city. Players may search any city, so
 * the match ignores letter case and surrounding whitespace ("davao " finds
 * "Davao"). Uses the same trim set as findLocationCounts so discovery and
 * search always agree. The parameter is still bound ($1), never concatenated.
 */

async function findCourtsByLocation(location) {
  const result = await pool.query(
    `SELECT *
     FROM courts
     WHERE lower(btrim(location, E' \\t\\r\\n')) = lower(btrim($1::text, E' \\t\\r\\n'))
     ORDER BY created_at DESC`, [location]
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
    `SELECT btrim(location, E' \\t\\r\\n') AS location, COUNT(*)::int AS court_count
     FROM courts
     WHERE btrim(location, E' \\t\\r\\n') <> ''
     GROUP BY btrim(location, E' \\t\\r\\n')`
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

module.exports = { createCourt, findCourtsByAdmin, findCourtsByLocation, findLocationCounts, findCourtById };