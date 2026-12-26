// =============================================================================
// Health model (PR-83)
// =============================================================================
// Just SQL: the one query the readiness probe runs.

const pool = require('../config/db');

// Statement timeout for the readiness query only (PR-83).
const READINESS_STATEMENT_TIMEOUT_MS = 2000;

/**
 * Start a readiness check: `SELECT 1` against the database.
 *
 * Returns `{ promise, cancel }`.
 *  - `promise` resolves on success and rejects on any failure (connection
 *    timeout, statement timeout, network error, or cancellation).
 *  - `cancel()` is called by the controller when the HTTP deadline expires. It
 *    stops any further SQL from being issued and DESTROYS the checked-out
 *    connection (instead of waiting for a stalled BEGIN/query/ROLLBACK to
 *    settle), so repeated stalled probes can never pin connections in the
 *    shared pool. It is safe to call more than once, or after completion.
 *
 * The statement timeout uses SET LOCAL inside a transaction, so it disappears
 * at COMMIT/ROLLBACK and can never leak into ordinary queries that later
 * reuse this pooled connection.
 */
function checkConnection() {
  let client = null;
  let cancelled = false;
  let released = false;

  // Idempotent release: the pool must see exactly one release() per client.
  // `destroy` = true makes the pool discard the connection rather than reuse it.
  function release(destroy) {
    if (!client || released) return;
    released = true;
    if (destroy) {
      // A stalled socket may not close on a polite end(); tear it down so any
      // pending query rejects promptly. Guarded because it is a pg internal.
      try {
        client.connection?.stream?.destroy();
      } catch (e) {
        /* best effort */
      }
    }
    try {
      client.release(destroy);
    } catch (e) {
      /* already released/removed: nothing more to do */
    }
  }

  function cancel() {
    cancelled = true;
    release(true);
  }

  // Throws if the deadline already passed, so no further SQL is issued.
  function assertActive() {
    if (cancelled) throw new Error('readiness check cancelled');
  }

  async function run() {
    const acquired = await pool.connect(); // bounded by connectionTimeoutMillis
    client = acquired;
    // Connection arrived after the deadline: hand it straight back, no query.
    if (cancelled) {
      release(false);
      throw new Error('readiness check cancelled');
    }

    let broken = false;
    try {
      assertActive();
      await client.query('BEGIN');
      assertActive();
      await client.query(`SET LOCAL statement_timeout = ${READINESS_STATEMENT_TIMEOUT_MS}`);
      assertActive();
      await client.query('SELECT 1');
      assertActive();
      await client.query('COMMIT');
    } catch (err) {
      if (!cancelled) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          broken = true; // connection is unusable; make the pool discard it
        }
      }
      throw err;
    } finally {
      release(broken || cancelled);
    }
  }

  return { promise: run(), cancel };
}

module.exports = { checkConnection, READINESS_STATEMENT_TIMEOUT_MS };
