import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import Toast from '../components/Toast.jsx';
import PickleballWatermark from '../components/PickleballWatermark.jsx';
import PickleWatermark from '../components/PickleWatermark.jsx';
import { createRequestGate } from '../utils/courtSearch.js';
import {
  cartStorageKey,
  createCartStore,
  isCheckoutUncertain,
  ownPhoto,
  priceCart,
  quantityOf,
  reconcile,
  sellableItems,
  setQuantity,
} from '../utils/shopCart.js';

const PHOTO_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const MUTED = { color: 'var(--color-ink-muted)' };

/**
 * PR-21 (BR-07, FR-05, FR-18): one court's shop. Players can only buy what this
 * court sells, so there is no catalogue across courts. The cart's rules live in
 * utils/shopCart.js; the server decides price and stock at checkout.
 */
export default function CourtShop() {
  const { courtId } = useParams();
  const { user, token } = useAuth();
  if (user.role !== 'player') return <Navigate to="/admin" replace />;
  // The key gives every player and court its own page state, like its own cart.
  return <Shop key={`${user.id}:${courtId}`} courtId={courtId} playerId={user.id} token={token} />;
}

function Shop({ courtId, playerId, token }) {
  const store = useMemo(
    () => createCartStore(localStorage, cartStorageKey(playerId, courtId)),
    [playerId, courtId]
  );
  const [cart, setCart] = useState(() => store.read());
  const [court, setCourt] = useState(null);
  const [items, setItems] = useState(null); // null until the first answer
  const [loadError, setLoadError] = useState(null);
  const [changes, setChanges] = useState([]);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [placedOrder, setPlacedOrder] = useState(null);
  const gate = useRef(createRequestGate()).current;
  const panelRef = useRef(null);

  /** Loads price and stock, then fits the cart to them. Returns the cart, or null on failure. */
  const load = useCallback(async () => {
    const run = gate.start();
    try {
      const data = await api.listItems(courtId, token);
      if (!gate.isCurrent(run)) return null;
      const sellable = sellableItems(data.items);
      setCourt(data.court);
      setItems(sellable);
      setLoadError(null);
      let current = store.read();
      // An unanswered checkout must be repeated exactly as it was sent.
      if (!current.pending) {
        const fitted = reconcile(current.lines, sellable);
        if (fitted.changes.length > 0) {
          current = store.edit(fitted.lines);
          setChanges(fitted.changes);
        }
      }
      setCart(current);
      return current;
    } catch (err) {
      if (gate.isCurrent(run)) setLoadError(err.message);
      return null;
    }
  }, [courtId, token, store, gate]);

  useEffect(() => {
    load();
    // Another tab of this player changed or ordered the same cart.
    function onStorage(event) {
      if (event.key !== null && event.key !== store.storageKey) return;
      setReviewing(false);
      // Shown only after it is fitted to current stock, which may differ from
      // the stock on this page. Meanwhile the old cart cannot be ordered: its
      // key no longer matches the stored one.
      load();
    }
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      gate.invalidate();
    };
  }, [load, store, gate]);

  // The panel's content is replaced at each step; move keyboard and screen
  // reader focus to it, otherwise focus is lost with the pressed button.
  useEffect(() => {
    if (reviewing || placedOrder) panelRef.current?.focus();
  }, [reviewing, placedOrder]);

  /** `step` is +1 or -1. It is applied to the stored cart, not to the number on
      screen, which may be older than a change made in another tab. */
  function changeQuantity(item, step) {
    let current = store.read();
    let notes = [];
    if (!current.pending) {
      const wanted = setQuantity(current.lines, item, quantityOf(current.lines, item.id) + step);
      const fitted = reconcile(wanted, items);
      current = store.edit(fitted.lines);
      notes = fitted.changes;
    }
    setCart(current);
    setChanges(notes);
    setPlacedOrder(null);
  }

  async function review() {
    setBusy(true);
    setChanges([]);
    setPlacedOrder(null);
    // Fresh prices and stock, so the total shown is the one that is charged.
    const current = await load();
    setBusy(false);
    if (current && !current.pending && current.lines.length > 0) setReviewing(true);
  }

  async function placeOrder() {
    const { cart: checkout, problem } = store.beginCheckout(cart.key);
    if (problem) {
      setReviewing(false);
      setError(problem === 'changed'
        ? 'Your cart changed in another tab. Please check it and review the order again.'
        : 'Your browser could not save the cart, so the order was not sent. Free some browser storage or leave private mode, then try again.');
      load();
      return;
    }
    setCart(checkout);
    setBusy(true);
    setError(null);
    try {
      const { order } = await api.checkout(courtId, checkout, token);
      // Only a real order may clear the cart; anything else is an unknown result.
      if (!order?.id || !Array.isArray(order.order_items)) throw new Error('No order in the reply');
      setCart(store.finishCheckout(checkout.key, true));
      setChanges([]);
      setPlacedOrder(order);
    } catch (err) {
      if (!isCheckoutUncertain(err)) {
        setCart(store.finishCheckout(checkout.key, false));
        setError(err.message);
      }
      // Otherwise the checkout stays pending and the panel offers to try again.
    }
    setReviewing(false);
    setBusy(false);
    load(); // stock changed, or the cart no longer fits it
  }

  function discardPending() {
    const sure = window.confirm(
      'Your last order may already have been placed. Start over only if you are sure it was not, or you could buy the same items twice.'
    );
    if (!sure) return;
    // Only the cart shown here; a new key, because this is a new order.
    if (store.read().key === cart.key) store.edit(cart.lines);
    load();
  }

  const { rows, total } = priceCart(cart.lines, items ?? []);
  const locked = busy || reviewing || cart.pending;

  return (
    <div className="page">
      <Link to="/player" className="label-tag">← Back to dashboard</Link>
      <h2 style={{ marginTop: '0.5rem' }}>{court ? `${court.name} shop` : 'Court shop'}</h2>
      <p style={MUTED}>
        {court && `${court.location} · `}Order now and pick up at this court. No payment is taken in the app.
      </p>

      <Toast title="Order not placed" message={error} onClose={() => setError(null)} />

      {loadError && (
        <p role="alert" style={MUTED}>
          Couldn't load the shop ({loadError}).{' '}
          <button type="button" className="secondary" onClick={load}>Try again</button>
        </p>
      )}
      {!items && !loadError && <p style={MUTED}>Loading items…</p>}
      {items?.length === 0 && <p style={MUTED}>This court has no items for sale yet.</p>}

      {items && (
        <div className="shop-layout">
          <ul className="inventory-grid shop-items" aria-label="Items for sale">
            {items.map((item, i) => (
              <ShopItem
                key={item.id}
                item={item}
                index={i}
                inCart={quantityOf(cart.lines, item.id)}
                locked={locked}
                onStep={(step) => changeQuantity(item, step)}
              />
            ))}
          </ul>

          <section className="card shop-cart" aria-label="Cart" ref={panelRef} tabIndex={-1}>
            {changes.length > 0 && (
              <ul role="status" className="shop-changes">
                {changes.map((change, i) => <li key={i}>{change}</li>)}
              </ul>
            )}
            {cart.pending ? (
              <PendingPanel lines={cart.lines} items={items} busy={busy} onRetry={placeOrder} onDiscard={discardPending} />
            ) : placedOrder ? (
              <PlacedPanel order={placedOrder} onDone={() => setPlacedOrder(null)} />
            ) : (
              <>
                <h3>{reviewing ? 'Confirm your order' : 'Your cart'}</h3>
                {rows.length === 0 && <p style={MUTED}>Your cart is empty.</p>}
                {rows.map((row) => (
                  <OrderLine key={row.itemId} name={row.item.name} quantity={row.quantity} price={Number(row.item.price_php).toFixed(2)} total={row.lineTotal} />
                ))}
                <p className="shop-total"><span>Total</span><strong>₱{total}</strong></p>
                {reviewing ? (
                  <>
                    <p style={MUTED}>Pick up and pay at {court?.name}.</p>
                    <div className="shop-actions">
                      <button type="button" disabled={busy} onClick={placeOrder}>Place order</button>
                      <button type="button" className="secondary" disabled={busy} onClick={() => setReviewing(false)}>Back to cart</button>
                    </div>
                  </>
                ) : (
                  <button type="button" disabled={busy || rows.length === 0} onClick={review}>
                    {busy ? 'Checking stock…' : 'Review order'}
                  </button>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function ShopItem({ item, index, inCart, locked, onStep }) {
  const soldOut = item.quantity < 1;
  const photo = ownPhoto(item.photo_url);
  return (
    <li className={`card motif-card shop-item${soldOut ? ' sold-out' : ''}`}>
      <div className="item-photo-slot" style={photo ? { backgroundImage: `url(${PHOTO_BASE}${photo})` } : undefined}>
        {!photo && 'Item photo'}
      </div>
      <div className="shop-item-body">
        {index % 2 === 0
          ? <PickleWatermark size={40} opacity={0.14} corner="bottom-right" />
          : <PickleballWatermark size={56} opacity={0.15} />}
        <strong>{item.name}</strong>
        {item.details && <p style={{ ...MUTED, margin: '0.2rem 0', fontSize: '0.85rem' }}>{item.details}</p>}
        <p className="label-tag" style={{ margin: '0.2rem 0 0.6rem' }}>
          ₱{Number(item.price_php).toFixed(2)} · {soldOut ? 'Out of stock' : `${item.quantity} left`}
        </p>
        {inCart === 0 ? (
          <button type="button" disabled={locked || soldOut} aria-label={`Add ${item.name} to cart`} onClick={() => onStep(1)}>
            {soldOut ? 'Out of stock' : 'Add to cart'}
          </button>
        ) : (
          <div className="shop-stepper">
            <button type="button" className="secondary" disabled={locked} aria-label={`Remove one ${item.name}`} onClick={() => onStep(-1)}>−</button>
            <span aria-label={`${item.name} in cart`}>{inCart}</span>
            <button type="button" className="secondary" disabled={locked || inCart >= item.quantity} aria-label={`Add one more ${item.name}`} onClick={() => onStep(1)}>+</button>
          </div>
        )}
      </div>
    </li>
  );
}

function OrderLine({ name, quantity, price, total }) {
  return (
    <p className="shop-line">
      <span>{quantity} × {name} <span className="label-tag">₱{price} each</span></span>
      <span>₱{total}</span>
    </p>
  );
}

function PendingPanel({ lines, items, busy, onRetry, onDiscard }) {
  const names = new Map(items.map((item) => [item.id, item.name]));
  return (
    <div role="status">
      <h3>{busy ? 'Placing your order…' : 'We could not confirm your order'}</h3>
      {lines.map((line) => (
        <p key={line.itemId} className="shop-line">
          <span>{line.quantity} × {names.get(line.itemId) ?? 'Item no longer listed'}</span>
        </p>
      ))}
      {!busy && (
        <>
          <p style={MUTED}>It may already have been placed. Trying again is safe: it will not create a second order.</p>
          <div className="shop-actions">
            <button type="button" onClick={onRetry}>Try again</button>
            <button type="button" className="secondary" onClick={onDiscard}>Start over</button>
          </div>
        </>
      )}
    </div>
  );
}

/** Shows the server's own lines and total: this is what was actually ordered. */
function PlacedPanel({ order, onDone }) {
  return (
    <div role="status">
      <h3>Order placed</h3>
      {order.order_items.map((line) => (
        <p key={line.item_id} className="shop-line">
          <span>{line.quantity} × {line.item_name}</span>
          <span className="label-tag">₱{line.unit_price_php} each</span>
        </p>
      ))}
      <p className="shop-total"><span>Total</span><strong>₱{order.total_php}</strong></p>
      <p style={MUTED}>Pick up and pay at {order.court_name}.</p>
      <div className="shop-actions">
        <Link className="button-link" to="/player/orders">My orders</Link>
        <button type="button" className="secondary" onClick={onDone}>Continue shopping</button>
      </div>
    </div>
  );
}
