# Business Rules Document

*Pickle Rick*

## Booking Rules

- Bookings can be made anytime on a specific court.
- Bookings can only be made on a specific hour time slot on a specific
  court that is not yet tagged as "approved".
- If multiple consecutive hour time slots are booked by a specific player,
  those specific timeslots are joined into one booking in the UI. For
  example, 8 AM to 9 AM, 9 AM to 10 AM, and 10 AM to 11 AM booked by
  Player A should appear as one 8 AM–11 AM block.
- A Player's profile location is their home city. It is the default city
  of the court search, and a Player can return to it at any time. Players
  can search and book Courts in any city, so travelling Players can book,
  and searching or booking in another city never changes the profile
  location. Example: Player A's location is Cebu, so the search opens on
  Cebu Courts; while visiting Davao, Player A selects Davao and books a
  Davao Court, and their profile still says Cebu. If the home city has no
  Courts it stays selected with an empty state and another city can be
  chosen. City choices come from the locations of existing Courts, are
  shown once (letter case and surrounding spaces ignored), spelled
  consistently and sorted alphabetically. Court search ignores letter case
  and surrounding spaces. (Changed 2026-12-28, PR-136, by the CEO;
  replaces the earlier rule that Players could only see and book Courts in
  their own location.)
- On a booked hour, only the booking's owner and its approved "Pasalo"
  members can see who is playing (names and photos). Every other Player,
  including one with a pending or declined join request, sees only the
  number of players: the owner plus approved members, with pending and
  declined requests not counted (PR-136).
- On a Manually Approved Court, several players can each request the same
  hour timeslot and day. The requests stay Pending so the Court's Admin can
  decide which player's booking to approve; approving one cancels the others.
  A single player cannot request the same slot twice. Once a slot is
  approved, no further requests are accepted for it (clarified 2026-11-09,
  PR-135, by the project owner; supersedes the earlier "only one player may
  request" wording).

## Admin Rules

- Admins can add multiple courts that they manage.
- Admins can only add one court with a given Court Name — the same Admin
  cannot register two courts under the same name.
- Admins have the authority to approve bookings made on their court (for
  Manual Approval Courts).
- Admins can change inventory per Court.
- Admins can configure the hourly rate of a specific court, in "Php".

## "Pasalo" Rules

- When a Player makes a booking that is tagged as approved, other Players
  can come and join in that specific booking. From Player A's perspective,
  the Player has a "Pasalo" section on their Dashboard where they can
  Approve or Disapprove a "Pasalo" Request. Only a maximum of 8 players are
  allowed in that timeslot.
- A Player with a pending or approved "Pasalo" request can back out ("Withdraw
  request" / "Leave game") until the booking's scheduled start, exclusive, in
  the booking time zone (`BOOKING_TIME_ZONE`, default `Asia/Manila`). Only
  approved bookings allow it. A seat that is left is simply freed: pending
  requests stay and the owner chooses whom to approve (PR-138).
- A Player who backed out may ask again as a new pending request before the
  start, if the booking has room. A disapproved Player can neither ask again
  nor back out. Only the latest withdrawal time is kept (PR-138).

## Purchasing Rules

- Players can only purchase items that are available on a specific court.
  Each court has its own shop and its own cart; an out-of-stock item cannot
  be added (PR-21).
- Only the Court's Admin can cancel an order, and only while it is still
  `placed`. Cancelling returns its items to stock. A picked up order cannot
  be cancelled, and Players cannot cancel (PR-23).

## Account Deletion Rules

- A user can only delete their own account. There is no way for one user
  to delete another's, and no admin override.
- Deletion requires re-entering the account password, even though the user
  is already logged in. A logged-in session alone is not enough authority
  to destroy an account permanently.
- Deletion is permanent and immediate. There is no soft delete, no grace
  period, and no recovery — this matches what the "Delete account" panel
  in Profile Settings tells the user: *"This cancels all bookings and
  cannot be undone."*
- Deleting a **Player** removes their bookings, their "Pasalo" join
  requests, and their orders. Time slots those bookings occupied become
  free for other Players again.
- Deleting an **Admin** removes every Court they manage, and therefore
  also removes the inventory, bookings, and orders on those Courts —
  *including other Players' bookings*. An Admin deleting their account
  cancels other people's games, which is why the password re-prompt
  applies here especially.
- A deleted account's email address becomes available for registration
  again, since no record of the old account is kept.
- Any access token issued before deletion stops working the moment the
  account is gone, even if that token has not expired yet.

> Trade-off on record: because deletion is permanent, a deleted user's
> past bookings and orders no longer contribute to the Revenue/Profit
> metrics in the BRD. This is accepted for now — no purchasing endpoints
> or analytics service exist yet, so there is no revenue history to lose.
> Revisit this when `analytics-service-python` is built: preserving
> financial history across account deletion normally means anonymising the
> user rather than deleting the rows.

## UI Rules

- The UI should be intuitive, professional-looking, but artistic, since
  the inspiration for this web app is Pickle Rick from the show
  "Rick & Morty".
