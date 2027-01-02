import React from 'react';

// Every order status the server can send, in words a player or admin reads.
const STATUS = {
  placed: { label: 'Placed', stamp: 'stamp-wax' },
  picked_up: { label: 'Picked up', stamp: 'stamp-court' },
  cancelled: { label: 'Cancelled', stamp: 'stamp-hazard' },
};

/**
 * One shop order (PR-22, BR-07): who or where, its lines, total and status.
 * All amounts come from the server as text: `unit_price_php` is the price paid
 * at purchase, not the item's price today, and totals are never recomputed here.
 * `children`: the actions the viewer may take (PR-23, admin only).
 */
export default function OrderCard({ order, title, children }) {
  const status = STATUS[order.status] ?? { label: order.status, stamp: 'stamp-wax' };
  return (
    <li className="card order-card">
      <div className="order-head">
        <div>
          <strong>{title}</strong>
          <p className="label-tag" style={{ margin: '0.2rem 0 0' }}>
            <time dateTime={order.created_at}>{new Date(order.created_at).toLocaleString()}</time>
          </p>
        </div>
        <span className={`stamp stamp-flat ${status.stamp}`}>{status.label}</span>
      </div>
      {order.order_items.map((line) => (
        <p key={line.item_id} className="shop-line">
          <span>{line.quantity} × {line.item_name}</span>
          <span className="label-tag">₱{line.unit_price_php} each</span>
        </p>
      ))}
      <p className="shop-total"><span>Total</span><strong>₱{order.total_php}</strong></p>
      {children}
    </li>
  );
}
