// =============================================================================
// CORS allow-list (PR-80 / NFR-03)
// =============================================================================
// Only the origins in CORS_ORIGINS (comma-separated) may read API responses from
// a browser. A wildcard is never accepted. Outside development the variable is
// required (see env.js); in development it defaults to the local Vite server.

const LOCAL_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/** An exact http(s) origin in the form browsers send it, or null. */
function normalizeOrigin(entry) {
  let url;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  // No path, query, fragment or credentials, and no wildcard host.
  if (entry.replace(/\/$/, '').toLowerCase() !== url.origin || url.hostname.includes('*')) return null;
  return url.origin;
}

function entries(env) {
  return (env.CORS_ORIGINS || '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

/** Problems with CORS_ORIGINS, empty when usable. */
function corsProblems(env, { strict }) {
  const list = entries(env);
  if (!list.length) return strict ? ['CORS_ORIGINS is missing'] : [];
  if (list.some((entry) => !normalizeOrigin(entry))) {
    return ['CORS_ORIGINS must be a comma-separated list of origins such as https://app.example.com, with no wildcard or path'];
  }
  return [];
}

function allowedOrigins(env = process.env) {
  const list = entries(env);
  if (list.length) return list.map(normalizeOrigin).filter(Boolean);
  return env.NODE_ENV === 'development' && !env.VERCEL ? LOCAL_ORIGINS : [];
}

module.exports = { allowedOrigins, corsProblems, LOCAL_ORIGINS };
