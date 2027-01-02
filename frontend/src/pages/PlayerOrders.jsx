import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import OrderCard from '../components/OrderCard.jsx';
import { createRequestGate } from '../utils/courtSearch.js';

const MUTED = { color: 'var(--color-ink-muted)' };

/**
 * PR-22 (BR-07, FR-16, FR-19): the player's own orders, newest first, so they
 * know what is waiting for pickup and where. The server picks the player from
 * the login token; no player id is ever sent.
 */
export default function PlayerOrders() {
  const { user, token } = useAuth();
  if (user.role !== 'player') return <Navigate to="/admin" replace />;
  return <Orders key={user.id} token={token} />;
}

function Orders({ token }) {
  const [orders, setOrders] = useState(null); // null until the first answer
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const gate = useRef(createRequestGate()).current;

  const load = useCallback(async () => {
    const run = gate.start();
    setLoading(true);
    try {
      const data = await api.listMyOrders(token);
      if (!gate.isCurrent(run)) return;
      setOrders(data.orders);
      setError(null);
    } catch (err) {
      if (!gate.isCurrent(run)) return;
      setError(err.message);
    }
    setLoading(false);
  }, [token, gate]);

  useEffect(() => {
    load();
    return () => gate.invalidate();
  }, [load, gate]);

  return (
    <div className="page">
      <Link to="/player" className="label-tag">← Back to dashboard</Link>
      <div className="order-head" style={{ marginTop: '0.5rem' }}>
        <h2>My orders</h2>
        <button type="button" className="secondary" disabled={loading} onClick={load}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      <p style={MUTED}>Pick up and pay for placed orders at the court you ordered from.</p>

      {error && <p role="alert" className="error-banner">Couldn't load your orders ({error}). Use Refresh to try again.</p>}
      {!orders && !error && <p style={MUTED}>Loading orders…</p>}
      {orders?.length === 0 && (
        <p style={MUTED}>No orders yet. Open a court's shop from your <Link to="/player">dashboard</Link> to buy something.</p>
      )}
      {orders?.length > 0 && (
        <ul className="order-list" aria-label="My orders">
          {orders.map((order) => <OrderCard key={order.id} order={order} title={order.court_name} />)}
        </ul>
      )}
    </div>
  );
}
