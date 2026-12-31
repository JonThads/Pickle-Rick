# Cart state and checkout rules (PR-18)

Decided by the CEO on 2026-12-31. Traces: BR-07, FR-05. Not implemented yet (PR-19 to PR-23).

## Decision: the cart lives in the player's browser

The cart is kept in React state and `localStorage`, separately per player and per court.
There is no `carts` table and no cart endpoint.

**Why:** buying for pickup at one court is a short, single-session task. A server cart would add
a schema change, endpoints and stale-cart cleanup for a need the app does not have.

**Accepted trade-off:** the cart does not follow a player to another device and is lost if browser
storage is cleared.

**What the browser cart is not:** it reserves no stock and its prices are not trusted. Checkout
reads price and stock on the server.

**Revisit if:** players need one cart across devices, the app needs abandoned-cart data, or stock
must be held before checkout.

## Checkout rules

- **Payment:** the app takes and records no payment. Online payment is on the backburner, as the
  site is not planned to be published publicly.
- **Duplicate submission:** submitting the same checkout twice creates only one order.
- **Cancellation:** only the court's admin can cancel, and only an order still `placed`. Cancelling
  returns the stock. A `picked_up` order cannot be cancelled. Players cannot cancel yet.
- **Deleting a player:** stock from their uncollected orders is returned.
- **Deleting an item:** an item that has been ordered cannot be deleted; its quantity can be set to 0.

## Left for later

- Item cost is not recorded on orders until the profit model is decided (PR-24), so earlier orders
  will have no profit figure.
- The k6 test (PR-133) is replaced for now by an automated test in which two players buy the last
  item at once. PR-133 stays open.
