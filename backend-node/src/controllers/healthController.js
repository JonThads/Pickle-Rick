// =============================================================================
// Health controller (PR-83)
// =============================================================================
// /health  - liveness: the process is up. Never touches the database.
// /ready   - readiness: the database answers SELECT 1 within the deadline.
// Both return { status, version, commit, env } and never expose credentials,
// connection strings, stack traces or raw database errors.

const { version } = require('../../package.json');
const Health = require('../models/Health');

// Overall readiness deadline, measured from when the request reaches us.
const READINESS_DEADLINE_MS = 5000;

// Evaluated per call so the fallbacks are easy to reason about and test.
function metadata(status) {
  return {
    status,
    version,
    commit: process.env.VERCEL_GIT_COMMIT_SHA || 'unknown',
    env: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
  };
}

function live(req, res) {
  res.status(200).json(metadata('ok'));
}

async function ready(req, res) {
  const startedAt = Date.now();
  let timer;

  // The model hands back a cancel() so an expired deadline can stop further
  // SQL and destroy a stalled checked-out connection (no pool exhaustion).
  const attempt = Health.checkConnection();

  // Exactly one response is ever sent: whichever of "query finished" and
  // "deadline hit" happens first wins, the other is ignored.
  const deadline = new Promise((resolve) => {
    const remaining = Math.max(0, READINESS_DEADLINE_MS - (Date.now() - startedAt));
    timer = setTimeout(() => {
      attempt.cancel();
      resolve('timeout');
    }, remaining);
  });

  const check = attempt.promise.then(
    () => 'ok',
    () => 'error' // raw error deliberately discarded: no disclosure
  );

  const outcome = await Promise.race([check, deadline]);
  clearTimeout(timer);

  if (res.headersSent) return;
  if (outcome === 'ok') {
    return res.status(200).json(metadata('ready'));
  }
  return res.status(503).json(metadata('unavailable'));
}

module.exports = { live, ready, READINESS_DEADLINE_MS };
