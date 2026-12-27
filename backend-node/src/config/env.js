// =============================================================================
// Startup configuration check (PR-52 / NFR-03)
// =============================================================================
// Fail at boot with the NAME of what is wrong, not later at the first login or
// query. Values are never included in a message: they may be secrets.
//
// Only NODE_ENV=development relaxes the secret rules. Anything else, including
// an unset NODE_ENV or any Vercel deployment, is strict.

const { corsProblems } = require('./cors');

const REQUIRED = ['DATABASE_URL', 'JWT_SECRET', 'JWT_EXPIRES_IN', 'PORT'];
const PLACEHOLDER = /change[_-]?(me|this)|placeholder|your[_-]?secret|example/i;
const PLACEHOLDER_DB_PASSWORDS = ['pickle_rick_pw', 'placeholder', 'password'];
const MIN_SECRET_BYTES = 32;

/** Returns a list of problems, empty when the configuration is usable. */
function configProblems(env, { needsPort = true } = {}) {
  const problems = [];
  const value = (name) => (env[name] || '').trim();
  const strict = value('NODE_ENV') !== 'development' || Boolean(env.VERCEL);

  for (const name of REQUIRED) {
    if (name === 'PORT' && !needsPort) continue;
    if (!value(name)) problems.push(`${name} is missing`);
  }

  if (needsPort && value('PORT')) {
    const port = Number(value('PORT'));
    if (!/^\d+$/.test(value('PORT')) || port < 1 || port > 65535) problems.push('PORT must be a number from 1 to 65535');
  }

  // A unit is required: the token library reads a bare "3600" as milliseconds.
  if (value('JWT_EXPIRES_IN') && !/^[1-9]\d*\s*[smhdwy]$/.test(value('JWT_EXPIRES_IN'))) {
    problems.push('JWT_EXPIRES_IN must be a duration with a unit, such as 12h or 7d');
  }

  if (value('DATABASE_URL')) {
    let url = null;
    try {
      url = new URL(value('DATABASE_URL'));
    } catch {
      // reported below
    }
    if (!url || !['postgres:', 'postgresql:'].includes(url.protocol)) {
      problems.push('DATABASE_URL must be a postgres:// or postgresql:// URL');
    } else if (strict && PLACEHOLDER_DB_PASSWORDS.includes(url.password)) {
      problems.push('DATABASE_URL still has a placeholder password');
    }
  }

  const secret = value('JWT_SECRET');
  if (strict && secret) {
    if (PLACEHOLDER.test(secret)) problems.push('JWT_SECRET is a placeholder or default value');
    else if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) problems.push(`JWT_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
    else if (new Set(secret).size < 8) problems.push('JWT_SECRET is too repetitive');
  }

  problems.push(...corsProblems(env, { strict }));

  return problems;
}

function assertConfig(env = process.env, options) {
  const problems = configProblems(env, options);
  if (problems.length) throw new Error(`Invalid configuration: ${problems.join('; ')}. See backend-node/.env.example.`);
}

module.exports = { configProblems, assertConfig };
