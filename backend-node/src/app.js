// =============================================================================
// Express app setup
// =============================================================================
// Split from server.js on purpose: `app.js` builds and configures the app,
// `server.js` actually starts it listening. Keeping them separate makes it
// possible to import `app` directly in tests later (e.g. with supertest)
// without opening a real network port.

const express = require('express');
const cors = require('cors');
const path = require('path');

const authRoutes = require('./routes/authRoutes');
const courtRoutes = require('./routes/courtRoutes');
const bookingRoutes = require('./routes/bookingRoutes');
const itemRoutes = require('./routes/itemRoutes');
const orderRoutes = require('./routes/orderRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const healthRoutes = require('./routes/healthRoutes');
const errorHandler = require('./middleware/errorHandler');
const { allowedOrigins } = require('./config/cors');
const { client, metricsMiddleware } = require('./metrics'); 

const app = express();

// PR-80: only the configured frontend origins may call this API from a browser.
app.use(cors({ origin: allowedOrigins() }));
app.use(express.json()); // parse JSON request bodies into req.body

// Must be registered before any route to measure Failed and 404 Requests
app.use(metricsMiddleware);

// Uploaded profile photos - written here by middleware/upload.js.
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// PR-83: /health (liveness) and /ready (database readiness). Mounted without
// a path prefix so the endpoints stay unversioned and unauthenticated.
app.use(healthRoutes);

// Prometheus scrape endpoint. Must come before the 404 handler below,
// or Prometheus scrapes a 404 body every 5s instead of real metrics.
app.get('/metrics', async (req, res) => {
  res.set('Content-Type', client.register.contentType);
  res.end(await client.register.metrics());
});

app.use('/api/auth', authRoutes);
app.use('/api/courts', courtRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/notifications', notificationRoutes); // PR-33 / FR-13
app.use('/api/courts/:courtId/items', itemRoutes);
app.use('/api', orderRoutes); // PR-19 / BR-07, FR-05: /orders/mine, /courts/:courtId/orders, /orders/:id/status

app.use('/api/orders', orderRoutes.checkoutParseError); // PR-20: 401/403 before 400

// 404 handler for any route that didn't match above.
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Error handler MUST be registered last.
app.use(errorHandler);

module.exports = app;
