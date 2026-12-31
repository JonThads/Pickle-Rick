// =============================================================================
// Order model
// =============================================================================
// Shop orders (BR-07, FR-05): the `orders` header plus its `order_items` lines.
// SQL only - every rule (who may see or change what, which status moves are
// allowed) lives in controllers/orderController.js. Checkout (creating orders)
// is PR-20 and cancellation is PR-23, so this model only reads orders and
// performs the one placed -> picked_up update.

const pool = require('../config/db');

// Why one query with a LATERAL subquery instead of a JOIN on order_items:
// a plain JOIN repeats the order header once per line and drops orders that have
// no lines. LATERAL aggregates each order's lines separately, and LEFT JOIN keeps
// an empty order (it gets order_items [] and total "0.00").
//
// Why the totals and prices are text: node-pg returns NUMERIC as a string, but
// json_build_object would turn it into a JSON number, and JSON.parse would then
// drop trailing zeros (12.50 -> 12.5). Casting to text in PostgreSQL keeps
// "12.50" exactly, and SUM happens in NUMERIC so no float rounding (NFR-02).
//
// Why only unit_price_php comes from order_items but item_name/court_name are
// current: the price is the snapshot taken at purchase (past orders must not
// change when an item is repriced); names are shown as they are today.
//
// `playerColumns` is the only difference between the two response shapes: the
// admin shape adds the player's name and nothing else about the player.
function selectOrders(playerColumns) {
  return `
    SELECT o.id,
           o.court_id,
           c.name AS court_name,
           o.status,
           o.created_at,
           ${playerColumns}
           COALESCE(l.lines, '[]'::json) AS order_items,
           COALESCE(l.total, 0)::numeric(30, 2)::text AS total_php
    FROM orders o
    JOIN courts c ON c.id = o.court_id
    JOIN users  u ON u.id = o.player_id
    LEFT JOIN LATERAL (
      SELECT json_agg(
               json_build_object(
                 'item_id',        oi.item_id,
                 'item_name',      i.name,
                 'quantity',       oi.quantity,
                 'unit_price_php', oi.unit_price_php::text
               )
               ORDER BY i.name, oi.id          -- stable line order
             ) AS lines,
             SUM(oi.quantity * oi.unit_price_php) AS total
      FROM order_items oi
      JOIN items i ON i.id = oi.item_id
      WHERE oi.order_id = o.id
    ) l ON TRUE`;
}

const PLAYER_SHAPE = selectOrders('');
const ADMIN_SHAPE = selectOrders('u.full_name AS player_name,');

// Newest first; id breaks ties so two orders with the same timestamp always
// come back in the same order.
const NEWEST_FIRST = 'ORDER BY o.created_at DESC, o.id DESC';

/** One player's own orders, all statuses (player shape: no player_name). */
async function findOrdersByPlayer(playerId) {
  const result = await pool.query(
    `${PLAYER_SHAPE} WHERE o.player_id = $1 ${NEWEST_FIRST}`,
    [playerId]
  );
  return result.rows;
}

/** All orders of one court, all statuses (admin shape). */
async function findOrdersByCourt(courtId) {
  const result = await pool.query(
    `${ADMIN_SHAPE} WHERE o.court_id = $1 ${NEWEST_FIRST}`,
    [courtId]
  );
  return result.rows;
}

/** One order in the admin shape, or null. */
async function findOrderById(id) {
  const result = await pool.query(`${ADMIN_SHAPE} WHERE o.id = $1`, [id]);
  return result.rows[0] || null;
}

/**
 * placed -> picked_up, atomically. The WHERE clause carries the expected
 * status and court, so the check and the write are one statement: when two
 * pickups race, PostgreSQL makes the second wait for the first's row lock,
 * re-evaluates `status = 'placed'` on the new row version, and updates
 * nothing. Returns the updated order (admin shape, read after the update so it
 * is never stale), or null when no row was changed.
 */
async function markPickedUp(id, courtId) {
  const updated = await pool.query(
    `UPDATE orders SET status = 'picked_up'
     WHERE id = $1 AND court_id = $2 AND status = 'placed'
     RETURNING id`,
    [id, courtId]
  );
  if (updated.rowCount === 0) return null;
  // picked_up is final (no endpoint can change it), so this read cannot see a
  // different status than the one just written.
  return findOrderById(id);
}

module.exports = { findOrdersByPlayer, findOrdersByCourt, findOrderById, markPickedUp };
