// =============================================================================
// Health model (PR-83)
// =============================================================================
// Just SQL: the one query the readiness probe runs.

const pool = require('../config/db');

// Statement timeout for the readiness query only (PR-83).
const READINESS_STATEMENT_TIMEOUT_MS = 2000;

/**
 * Run `SELECT 1` against the database. Resolves on success, rejects on any
 * failure (connection timeout, statement timeout, network error).
 *
 * `isCancelled` lets the caller say "the HTTP deadline already passed". If the
 * connection only arrives after that, it is handed straight back to the pool
 * instead of running a query nobody is waiting for.
 *
 * The statement timeout uses SET LOCAL inside a transaction, so it disappears
 * at COMMIT/ROLLBACK and can never leak into ordinary queries that later
 * reuse this pooled connection.
 */
async function checkConnection(isCancelled = () => false) {
  const client = await pool.connect(); // bounded by connectionTimeoutMillis
  let broken = false;
  try {
    if (isCancelled()) return;
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${READINESS_STATEMENT_TIMEOUT_MS}`);
    await client.query('SELECT 1');
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = true; // connection is unusable; make the pool discard it
    }
    throw err;
  } finally {
    // Passing true destroys the connection rather than returning it to the pool.
    client.release(broken);
  }
}

module.exports = { checkConnection, READINESS_STATEMENT_TIMEOUT_MS };
