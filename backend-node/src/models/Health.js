// =============================================================================
// Health model (PR-83)
// =============================================================================
// Just SQL: the one query the readiness probe runs.

const pool = require('../config/db');

// Statement timeout for the readiness query only (PR-83).
const READINESS_STATEMENT_TIMEOUT_MS = 2000;

// Hard cap on how long one shared database check may live. Matches the
// controller's overall readiness deadline; it guarantees a stalled check is
// torn down even if new probes keep joining it.
const READINESS_MAX_CHECK_MS = 5000;

// The single database check currently in flight (or null). Concurrent /ready
// requests share it, so a flood of probes during a database slowdown costs the
// shared pool at most ONE connection instead of one per request.
let inflight = null;

// Swallows late 'error' events on a client we have already given up on. An
// EventEmitter with no 'error' listener throws, which would kill the process.
function ignoreClientError() {}

/**
 * Run one real readiness check: `SELECT 1` against the database.
 * Returns `{ promise, abort }`; see checkConnection() for the contract.
 */
function startCheck() {
  let client = null;
  let cancelled = false;
  let released = false;
  let failReject;
  let onClientError = null;

  // Rejects when the checked-out client emits 'error' (e.g. the connection
  // drops mid-query), so that failure is routed into the normal 503 path.
  const failure = new Promise((_, reject) => {
    failReject = reject;
  });
  failure.catch(() => {}); // never an unhandled rejection

  // Idempotent release: the pool must see exactly one release() per client.
  // `destroy` = true makes the pool discard the connection rather than reuse it.
  function release(destroy) {
    if (!client || released) return;
    released = true;
    // A healthy connection goes back with no listener of ours: the pool watches
    // idle clients itself, and anything left here would pile up on every reuse.
    if (onClientError) client.removeListener('error', onClientError);
    if (destroy) {
      // A discarded client is never reused, so keep a no-op listener to stop a
      // late error event from becoming an uncaught exception.
      client.on('error', ignoreClientError);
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

  // Stops further SQL and destroys the checked-out connection (if any).
  function abort() {
    cancelled = true;
    release(true);
  }

  // Throws if the check was aborted, so no further SQL is issued.
  function assertActive() {
    if (cancelled) throw new Error('readiness check cancelled');
  }

  async function body() {
    const acquired = await pool.connect(); // bounded by connectionTimeoutMillis
    client = acquired;
    // Listen for errors for as long as we hold the client (the pool's own
    // handler only covers idle clients).
    onClientError = () => {
      abort();
      failReject(new Error('readiness connection error')); // detail discarded
    };
    client.on('error', onClientError);

    // Connection arrived after the check was aborted: hand it straight back.
    if (cancelled) {
      release(false);
      throw new Error('readiness check cancelled');
    }

    let broken = false;
    try {
      assertActive();
      await client.query('BEGIN');
      assertActive();
      // SET LOCAL lasts only until COMMIT/ROLLBACK, so the 2 s limit can never
      // leak into ordinary queries that later reuse this pooled connection.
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

  const timer = setTimeout(abort, READINESS_MAX_CHECK_MS);
  const promise = Promise.race([body(), failure]).finally(() => clearTimeout(timer));
  return { promise, abort };
}

/**
 * Start (or join) a readiness check.
 *
 * Returns `{ promise, cancel }`.
 *  - `promise` resolves on success and rejects on any failure (connection
 *    timeout, statement timeout, network error, client error or cancellation).
 *  - `cancel()` is called by the controller when that request's HTTP deadline
 *    expires. The shared check is only torn down once every request waiting on
 *    it has cancelled (or the hard cap is hit). Safe to call repeatedly.
 */
function checkConnection() {
  if (!inflight) {
    const op = { waiters: 0, ...startCheck() };
    inflight = op;
    const clear = () => {
      if (inflight === op) inflight = null;
    };
    op.promise.then(clear, clear);
  }

  const op = inflight;
  op.waiters += 1;
  let left = false;

  return {
    promise: op.promise,
    cancel() {
      if (left) return;
      left = true;
      op.waiters -= 1;
      if (op.waiters <= 0) {
        if (inflight === op) inflight = null; // later probes start fresh
        op.abort();
      }
    },
  };
}

module.exports = { checkConnection, READINESS_STATEMENT_TIMEOUT_MS, READINESS_MAX_CHECK_MS };
