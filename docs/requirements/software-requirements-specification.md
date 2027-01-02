# Software Requirements Specification (SRS)

*(IEEE 830 / ISO 29148 aligned)*
*Pickle Rick*

## Introduction

### Purpose

- To build a program to act as a GitHub Portfolio Project.
- For the author to learn full-stack development using Node.JS, Python,
  Rest API, GitHub Actions CI/CD, Performance Testing using k6, API
  Testing using Postman (Manual and Automation), and automation testing
  using Playwright using TypeScript.
- To build a program that is both a Pickleball Court Management System
  for Admins and a Pickleball Reservation System for Users. Pickle Rick —
  the app — solves both problems into one solution.

### Scope

This project is only for local deployment.

### Definitions & Acronyms

- **Pickle Rick** — the name of the program.
- **Player** — refers to the players using the program for bookings and
  reservations.
- **Admin** — refers to the employees with the highest level of access and
  account.
- **Court** — refers to the physical courts assigned to a specific Admin;
  also the part of the system where bookings are placed by a specific User.
- **Item** — refers to an item that is available for purchase on a
  specific court.
- **Booking** — refers to the specific timeslot that can be reserved by a
  User on a specific Court.

## Overall Description

### User Classes

- Admin
- Player

### Operating Environment

- Web-based
- Node.JS
- Docker
- Python
- RestAPI
- GitHub Actions

## Functional Requirements

| ID | Description |
| --- | --- |
| FR-01 | Users can log in based on their assigned User Classes (Admin or Player). |
| FR-02 | Admins can configure their courts to be "Auto-Approval" or "Manual Approval". |
| FR-03 | If a Court is tagged as "Auto-Approval," any bookings by any player made onto that specific court are automatically approved at the end of the Player. |
| FR-04 | If a Court is tagged as "Manual Approval", any booking by any player made onto that specific court needs approval by the admin at the admin's dashboard. |
| FR-05 | Players should be able to purchase items based on a court's inventory. |
| FR-06 | Players are only allowed to book a court's specific time slot that is not yet tagged as approved for a specific day. |
| FR-07 | Players that are approved in a specific booking are shown as "Players" for that specific booking to the booking's owner and to its other approved players. Any other Player sees only the number of players in the booking (the owner plus approved players; pending and declined requests are not counted), with no names or photos. The restriction is enforced by the server, not only hidden in the interface (PR-136). |
| FR-14 | A Player's profile location is their home city and the default of the court search. A Player can choose any city from a list built from the locations of existing Courts (each city shown once, ignoring letter case and surrounding spaces, consistently spelled and sorted alphabetically), return to the home city with one control, and search and book Courts in any city without changing the profile location. Court search matches the city ignoring letter case and surrounding spaces. A home city without Courts stays selected with an empty state. Changing city clears the selected Court, its availability and unconfirmed slots, and a late response for an earlier city is ignored. The Court's city is shown before the Player confirms a slot (PR-136; BR "Booking Rules"; FR-03, FR-04 and FR-06 apply in every city). |
| FR-08 | When a booking is already made by Player A on a specific court, other Players can ask to join that specific booking, requesting approval by Player A. When approved by Player A, Players A & B are shown as "Players" for that specific booking. If not approved by Player A, Player B is not allowed to join. |
| FR-09 | The Admin Dashboard should indicate the admin's Total Revenue of all of its courts per month. |
| FR-10 | Admins should have an Inventory Page where they can add, remove, and update quantities of items. |
| FR-11 | Users should be able to log out of the program. |
| FR-12 | Users should be able to permanently delete their own account. Deletion requires re-entering the account password, and removes every record that belongs to that user (see the Account Deletion Rules in the Business Rules document for exactly what "belongs to" covers). |
| FR-13 | Players should receive in-app notifications about changes to their bookings that they did not make themselves. A notification is created, in the same database transaction as the change, when (a) an Admin manually approves a pending booking, (b) a booking is cancelled because the Admin approved a competing booking for the same slot, (c) an Admin cancels a Player's booking, or (d) an Admin deletes their account and a pending or approved booking on one of their Courts has not yet ended. A Player cancelling their own booking, and automatic approval on an "Auto-Approval" Court, create no notification. Each Player sees their own notifications only, with an unread count, and can mark them as read. A notification states the event, Court name, booking date, time slot and (for cancellations) the reason, and remains readable after the booking and Court are deleted. Notifications are in-app only: there is no email, push or other external delivery. Pasalo join-request notifications are a separate requirement. |
| FR-15 | A Player may withdraw a pending "Pasalo" request or leave an approved one (PATCH `/api/bookings/join-requests/:id/withdraw`, requester only) strictly before the booking's scheduled start in `BOOKING_TIME_ZONE`, judged after the booking and request locks are taken. The row is kept with status `withdrawn` and the latest `withdrawn_at`; a withdrawn Player may re-request (same row, pending again) before the start while the booking has room. Disapproved Players can neither withdraw nor re-request. Approval and withdrawal are serialized; capacity never exceeds 8 including the owner (PR-138). |
| FR-16 | Order viewing and pickup (BR-07, FR-05; PR-19; checkout is FR-17, cancellation FR-20). No payment is taken or recorded. Three authenticated endpoints, all answering 401 without a valid token and 403 for the wrong role: **GET `/api/orders/mine`** (Player; own orders from the verified JWT, a client-supplied player id is ignored); **GET `/api/courts/:courtId/orders`** (Admin who owns the court; 400 malformed id, 404 unknown court, 403 another admin's court); **PATCH `/api/orders/:id/status`** with `{"status": "picked_up"}` (Admin who owns the order's court, read from the stored order, never the body; extra fields ignored). Lists contain every status (`placed`, `picked_up`, `cancelled`), unfiltered and unpaginated, newest first (`created_at DESC, id DESC`), as `{"orders": [...]}`. Each order has `id`, `court_id`, `court_name`, `status`, `created_at`, `order_items` (`item_id`, `item_name`, `quantity`, `unit_price_php`) and `total_php`; the Admin list and the pickup reply (`{"order": {...}}`) add `player_name` and no other player data. Names are current; prices are the snapshot taken at purchase. PHP amounts are two-decimal strings and totals are summed in PostgreSQL (an order with no lines shows `[]` and `"0.00"`). Pickup checks, in order: authentication 401, role 403, id format 400, order exists 404, court ownership 403, requested status other than `placed`, `picked_up` or `cancelled` 400, order not `placed` or requested status `placed` 409. Only `placed` becomes `picked_up`, by one conditional update, so of two simultaneous pickups exactly one succeeds and the other gets 409; a `picked_up` or `cancelled` order cannot be changed (409), and pickup changes only `orders.status`. |
| FR-17 | Checkout (BR-07, FR-05; PR-20, backend only). No payment is taken or recorded. **POST `/api/orders`** (Player) with an `Idempotency-Key: <uuid>` header and `{"courtId", "items": [{"itemId", "quantity"}]}`; other fields, including prices, are ignored. One transaction locks the items, creates the order at the current server price and reduces stock, or changes nothing. 201 for a new order; 200 with the existing order when the same key and cart are sent again; 409 for a reused key with a different cart or for too little stock; 400 invalid key or cart, or an item of another court; 404 unknown court or item. Deleting a player returns the stock of their `placed` orders. An item on any order line cannot be deleted (409). |
| FR-18 | Court shop (BR-07, FR-05; PR-21). A Player opens a court's shop from its court card (`/player/courts/:courtId/shop`; an Admin is sent to their dashboard). It lists only that court's items with name, details, photo, PHP price and remaining quantity; an out-of-stock item cannot be added, and no quantity can exceed the stock shown. The cart is kept in the browser per Player and per court, with a running total computed in whole centavos. "Review order" reloads price and stock, corrects the cart and says what changed, then shows the full order for confirmation. After ordering, the server's own lines and total are shown. If the reply is lost, the cart is locked and the same checkout (same Idempotency-Key, also after a reload) is offered again, so one confirmation never creates two orders. Each cart carries its Idempotency-Key from the moment it is saved, so tabs confirming the same cart also create one order; a cart the browser cannot save, or that changed in another tab, is not sent. **GET `/api/courts/:courtId/items`** also returns `court` (`id`, `name`, `location`). Creating or updating an item refuses (400) a price that is not a number from 0 to 99999999.99, a quantity that is not a whole number from 0 to 2147483647, and a photo that is not one of this app's own uploads; the shop hides an older item without a usable price and never loads an outside photo. |
| FR-19 | Player order history (BR-07; PR-22). "My orders" (`/player/orders`, linked from the Player Dashboard and after ordering) lists the logged-in Player's own orders from FR-16, newest first, each with its Court, time, items, quantities, unit price paid, total in PHP and status: Placed, Picked up or Cancelled. Amounts are shown exactly as the server sends them, so a later price change never alters a past order. A Player without orders sees an empty state. |
| FR-20 | Order fulfilment and cancellation (BR-07, FR-10; PR-23). The Admin Court Detail page lists that Court's orders with the Player's name, items, total and status, filtered by status and opening on those to pick up. For a `placed` order the owning Admin can choose "Mark picked up" or, after a confirmation, "Cancel order": PATCH `/api/orders/:id/status` with `{"status": "cancelled"}`, under the same checks as pickup (FR-16). Cancelling sets the status and returns every line's quantity to `items.quantity` in one transaction, exactly once even when it races a pickup or another cancellation. A `picked_up` order cannot be cancelled and no order can return to `placed` (409). Returned stock that would exceed the column's limit is refused (409) and changes nothing. Players cannot cancel. |

## Non-Functional Requirements

| ID | Description |
| --- | --- |
| NFR-01 | The system should be able to handle multiple requests simultaneously. |
| NFR-02 | The system should follow Clean Code Principles. |
| NFR-03 | The system should be secure enough that it can be publicly published in GitHub with no security and privacy issues. |

## Constraint

- Local Deployment
- GitHub Portfolio Project
