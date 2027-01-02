// =============================================================================
// Order model
// =============================================================================
// Shop orders (BR-07, FR-05): the `orders` header plus its `order_items` lines.
// SQL only - every rule (who may see or change what, which status moves are
// allowed) lives in controllers/orderController.js. This model reads orders,
// creates them at checkout (PR-20) and ends a placed order as picked up (PR-19)
// or cancelled (PR-23).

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

/** One order in the admin shape, or null. `db` lets a transaction read its own row. */
async function findOrderById(id, db = pool) {
  const result = await db.query(`${ADMIN_SHAPE} WHERE o.id = $1`, [id]);
  return result.rows[0] || null;
}

/**
 * placed -> picked_up or cancelled, atomically. The WHERE clause carries the expected
 * status and court, so the check and the write are one statement: when two
 * changes race, PostgreSQL makes the second wait for the first's row lock,
 * re-evaluates `status = 'placed'` on the new row version, and updates
 * nothing. Returns the updated order (admin shape), or null when no row was
 * changed.
 *
 * The reply is read before COMMIT (PR-20): the updated row stays locked until
 * then, so the player deleting their account cannot remove it in between.
 *
 * PR-23: cancelling returns the stock in the same transaction. Only the request
 * that changed the status reaches that step, so stock is returned exactly once.
 * Lock order is order, then items by id, as in account deletion and checkout.
 */
async function settleOrder(id, courtId, status) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE orders SET status = $3
       WHERE id = $1 AND court_id = $2 AND status = 'placed'
       RETURNING id`,
      [id, courtId, status]
    );
    if (updated.rowCount > 0 && status === 'cancelled') {
      await client.query(
        `SELECT id FROM items
         WHERE id IN (SELECT item_id FROM order_items WHERE order_id = $1)
         ORDER BY id FOR UPDATE`,
        [id]
      );
      // Summed per item: an UPDATE ... FROM applies only one of several lines.
      await client.query(
        `UPDATE items i SET quantity = i.quantity + l.quantity
         FROM (SELECT item_id, SUM(quantity) AS quantity FROM order_items
               WHERE order_id = $1 GROUP BY item_id) l
         WHERE i.id = l.item_id`,
        [id]
      );
    }
    const order = updated.rowCount > 0 ? await findOrderById(id, client) : null;
    await client.query('COMMIT');
    return order;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// The checkout reply (player shape: no player_name).
async function readPlayerOrder(client, id) {
  const result = await client.query(`${PLAYER_SHAPE} WHERE o.id = $1`, [id]);
  return result.rows[0];
}

// True when a stored order is the same cart, whatever the line order.
async function isSameCart(client, order, courtId, lines) {
  if (order.court_id !== courtId) return false;
  const { rows } = await client.query(
    'SELECT item_id, quantity FROM order_items WHERE order_id = $1',
    [order.id]
  );
  const wanted = new Map(lines.map(l => [l.itemId, l.quantity]));
  return rows.length === wanted.size && rows.every(r => wanted.get(r.item_id) === r.quantity);
}

/**
 * PR-20: checkout in one transaction. `lines` = [{ itemId, quantity }] with
 * lowercase, distinct ids. Returns { outcome, order?, item? }; only the
 * 'created' outcome writes anything. The order is read before the transaction
 * ends, while the account lock still stops it from being deleted.
 *
 * Lock order is account, court, items (by id). Account deletion takes the same
 * order, so the two wait for each other instead of deadlocking.
 */
async function checkout({ playerId, courtId, checkoutKey, lines }) {
  const client = await pool.connect();
  const stop = async (result) => {
    await client.query('ROLLBACK');
    return result;
  };

  try {
    await client.query('BEGIN');

    // Serialises this player's checkouts (so a double submission is seen by the
    // second one) and blocks account deletion until we finish.
    const player = await client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [playerId]);
    if (player.rowCount === 0) return await stop({ outcome: 'no-account' });

    // A repeat is answered before stock is looked at: it buys nothing new.
    // FOR SHARE: the court's admin deleting their account removes this order,
    // and must wait until the reply has been read.
    const previous = await client.query(
      'SELECT id, court_id FROM orders WHERE player_id = $1 AND checkout_key = $2 FOR SHARE',
      [playerId, checkoutKey]
    );
    if (previous.rowCount > 0) {
      const same = await isSameCart(client, previous.rows[0], courtId, lines);
      if (!same) return await stop({ outcome: 'key-reused' });
      return await stop({ outcome: 'replayed', order: await readPlayerOrder(client, previous.rows[0].id) });
    }

    const court = await client.query('SELECT id FROM courts WHERE id = $1 FOR KEY SHARE', [courtId]);
    if (court.rowCount === 0) return await stop({ outcome: 'unknown-court' });

    // FOR UPDATE before reading the quantity: a second buyer waits here and
    // then sees the true remaining stock. ORDER BY keeps two carts with the
    // same items from deadlocking.
    const locked = await client.query(
      `SELECT id, court_id, name, quantity, price_php FROM items
       WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [lines.map(l => l.itemId)]
    );
    if (locked.rowCount !== lines.length) return await stop({ outcome: 'unknown-item' });
    if (locked.rows.some(item => item.court_id !== courtId)) return await stop({ outcome: 'wrong-court' });

    const wanted = new Map(lines.map(l => [l.itemId, l.quantity]));
    const short = locked.rows.find(item => item.quantity < wanted.get(item.id));
    if (short) return await stop({ outcome: 'out-of-stock', item: short.name });

    const order = await client.query(
      'INSERT INTO orders (court_id, player_id, checkout_key) VALUES ($1, $2, $3) RETURNING id',
      [courtId, playerId, checkoutKey]
    );
    const orderId = order.rows[0].id;
    for (const item of locked.rows) {
      // The price comes from the locked row, never from the client.
      await client.query(
        'INSERT INTO order_items (order_id, item_id, quantity, unit_price_php) VALUES ($1, $2, $3, $4)',
        [orderId, item.id, wanted.get(item.id), item.price_php]
      );
      await client.query('UPDATE items SET quantity = quantity - $2 WHERE id = $1', [item.id, wanted.get(item.id)]);
    }

    const created = await readPlayerOrder(client, orderId);
    await client.query('COMMIT');
    return { outcome: 'created', order: created };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  findOrdersByPlayer,
  findOrdersByCourt,
  findOrderById,
  settleOrder,
  checkout,
};
