import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import OrderCard from './OrderCard.jsx';
import { createRequestGate } from '../utils/courtSearch.js';

const MUTED = { color: 'var(--color-ink-muted)' };
const FILTERS = [
  { status: 'placed', label: 'To pick up', empty: 'No orders are waiting for pickup.' },
  { status: 'picked_up', label: 'Picked up', empty: 'No orders have been picked up yet.' },
  { status: 'cancelled', label: 'Cancelled', empty: 'No cancelled orders.' },
  { status: null, label: 'All', empty: 'No orders yet.' },
];

/**
 * PR-23 (BR-07, FR-20, UC-09): the counter-side view of one court's orders.
 * The server owns every rule (court ownership, only `placed` can change, stock
 * return); this only offers the actions that can succeed.
 * `onStockReturned` runs after a cancellation so the inventory can be reloaded.
 */
export default function CourtOrders({ courtId, onStockReturned }) {
  const { token } = useAuth();
  const [orders, setOrders] = useState(null); // null until the first answer
  const [filter, setFilter] = useState(FILTERS[0]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const gate = useRef(createRequestGate()).current;

  const load = useCallback(async () => {
    const run = gate.start();
    setLoading(true);
    try {
      const data = await api.listCourtOrders(courtId, token);
      if (!gate.isCurrent(run)) return;
      setOrders(data.orders);
      setLoadError(null);
    } catch (err) {
      if (!gate.isCurrent(run)) return;
      setLoadError(err.message);
    }
    setLoading(false);
  }, [courtId, token, gate]);

  useEffect(() => {
    setOrders(null);
    load();
    return () => gate.invalidate();
  }, [load, gate]);

  async function change(order, status) {
    if (status === 'cancelled' && !window.confirm(
      `Cancel ${order.player_name}'s order of ₱${order.total_php}? Its items go back into stock. This cannot be undone.`
    )) return;
    setBusyId(order.id);
    setActionError(null);
    try {
      await api.updateOrderStatus(order.id, status, token);
    } catch (err) {
      // Only a refusal (4xx) proves nothing changed; a lost reply or 5xx does not.
      const refused = err.status >= 400 && err.status < 500;
      setActionError(refused
        ? `The order was not updated: ${err.message}`
        : 'We could not confirm the update. Use Refresh orders and check its status before trying again.');
    }
    setBusyId(null);
    // Reload after a failure too: the order may have changed elsewhere, or the
    // change may have been saved although its reply was lost.
    load();
    if (status === 'cancelled') onStockReturned?.();
  }

  const shown = orders?.filter((order) => filter.status === null || order.status === filter.status) ?? [];

  return (
    <section aria-label="Orders">
      <div className="order-head section-divider" style={{ marginTop: '2.5rem', paddingTop: '2rem' }}>
        <h3>Orders</h3>
        <button type="button" className="secondary" disabled={loading} onClick={load}>
          {loading ? 'Loading…' : 'Refresh orders'}
        </button>
      </div>

      <div className="segmented" role="group" aria-label="Filter orders by status">
        {FILTERS.map((option) => (
          <button
            key={option.label}
            type="button"
            className={option === filter ? 'active' : ''}
            aria-pressed={option === filter}
            onClick={() => setFilter(option)}
          >
            {option.label}
          </button>
        ))}
      </div>

      {loadError && <p role="alert" className="error-banner">Couldn't load orders ({loadError}). Use Refresh orders to try again.</p>}
      {actionError && <p role="alert" className="error-banner">{actionError}</p>}
      {!orders && !loadError && <p style={MUTED}>Loading orders…</p>}
      {orders && shown.length === 0 && <p style={MUTED}>{filter.empty}</p>}
      {shown.length > 0 && (
        <ul className="order-list" aria-label="Court orders">
          {shown.map((order) => (
            <OrderCard key={order.id} order={order} title={order.player_name}>
              {order.status === 'placed' && (
                <div className="shop-actions">
                  <button type="button" disabled={busyId !== null} onClick={() => change(order, 'picked_up')}>Mark picked up</button>
                  <button type="button" className="danger" disabled={busyId !== null} onClick={() => change(order, 'cancelled')}>Cancel order</button>
                </div>
              )}
            </OrderCard>
          ))}
        </ul>
      )}
    </section>
  );
}
