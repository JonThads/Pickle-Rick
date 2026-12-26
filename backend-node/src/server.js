// =============================================================================
// Server entry point
// =============================================================================
require('dotenv').config();

// PR-52: check the configuration before anything reads it.
const { assertConfig } = require('./config/env');

try {
  assertConfig(process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const app = require('./app');

const PORT = process.env.PORT;

app.listen(PORT, () => {
  console.log(`🥒 Pickle Rick backend listening on http://localhost:${PORT}`);
});
