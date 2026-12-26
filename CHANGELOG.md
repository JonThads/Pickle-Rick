# Changelog

## Unreleased

_History backfilled from Git through `1a5c86e`; subsequent completed changes accumulate here until the next tagged release._

### Added

- In-app booking notifications ([PR-33](https://pickle-rick.atlassian.net/browse/PR-33), including requirement gate [PR-32](https://pickle-rick.atlassian.net/browse/PR-32)): new FR-13 in the SRS (cross-referenced from UC-05-03 and UC-06); a `notifications` table with recipient, type, message, read state, timestamp and listing indexes; `GET /api/notifications` with unread count and `PATCH /api/notifications/:id/read` / `read-all` (own notifications only); and a notifications indicator, list and mark-as-read on the Player dashboard. Players are notified, in the same transaction as the change, when an admin approves their booking, when a competing approval or an admin cancels it, and when an admin deletes their account while the booking is pending/approved and not yet finished. A player's own cancellation and automatic approval notify no one. Messages are self-contained, so they survive deletion of the booking and court. Existing databases need the new table: see "Upgrading an existing database" in the README. Tests: `backend-node/test/notifications-logic.test.js` (offline, in-memory fake), `notifications.test.js` (needs the Compose stack) and a Postman `Notifications - PR-33` folder. Not run when written: the Postgres-backed tests, Newman and the frontend build (no database or dependencies on the authoring host).
- Review fixes for PR-33. (1) Race: an admin deleting their account now row-locks (`FOR UPDATE OF b`) the bookings it reports, after the court locks, and the notification insert re-checks each booking is still pending/approved, so a player who cancels their own booking at the same moment is no longer told the admin's deletion cancelled it. (2) Paging: `GET /api/notifications` now returns `hasMore` and accepts `?before=<notification id>`, and the dashboard has a "Load older notifications" button, so an old unread notification beyond the first 50 is reachable; marking read updates the list in place and takes the unread count from the server's reply. (3) `notifications.test.js` only treats an account as deleted after the deletion succeeds, so a failing test no longer leaves disposable accounts behind. New tests: lock order and the cancel-during-deletion race, paging over 120 notifications, cursor validation and ownership (offline in `notifications-logic.test.js`; the real-lock and 55-row paging versions are in `notifications.test.js` and need the Compose stack), and two Postman requests. Not run: the Postgres-backed tests, Newman and the frontend build (no database, Docker or installed dependencies here).

- Second review fixes for PR-33 (Argus security review and QA review, both NO-GO). (1) Cross-account exposure between browser tabs: the dashboard's notifications now run in a per-login-session controller (`frontend/src/utils/notificationsController.js`) whose requests carry that session's own token instead of whatever `localStorage` holds, and `AuthContext` listens for the `storage` event so a login, logout or account switch in another tab drops the old user at once and re-identifies from the new token. A response that arrives after the session changed is discarded. (2) Stale list responses undoing mark-as-read: a list or older-page response is applied only if no list load or mark-as-read (single or all) started or finished since it was requested, so an old GET can no longer restore read items or the old unread count. (3) Account deletion race: `User.deleteUser` now row-locks the account (`SELECT ... FOR UPDATE`) before locking courts and choosing recipients, so a court and booking created concurrently cannot be deleted without a notification (lock order: account, courts, bookings; a rare deadlock with the admin's own booking on another court is aborted by PostgreSQL and rolls back cleanly). (4) README upgrade note no longer says a player's own cancellation fails without the table. Tests: eight frontend tests with deliberately reordered responses and a two-tab account switch (`node --test frontend/src/utils/notificationsController.test.js`), lock-order and rollback-then-retry tests in `notifications-logic.test.js`, and a real-lock court-creation race in `notifications.test.js`. Not run: the Postgres-backed tests, Newman, the frontend build and a real two-tab browser check (no database, Docker or installed dependencies here); the React wiring in `NotificationsPanel.jsx` and `AuthContext.jsx` is covered only by the controller tests.

- Third review fixes for PR-33 (Argus security review and QA review, both NO-GO). (1) Cross-tab session race: the first "who am I?" lookup on page load now shares one generation counter with cross-tab `storage` events, login and logout (`frontend/src/utils/authSession.js`, used by `AuthContext.jsx`), so a late answer for an old token can no longer replace the displayed user while the notification panel holds the newer token, and a late failure can no longer delete a newer token. (2) Failed refresh: when a refresh fails while a list is on screen (including "No notifications yet"), the panel keeps the list but shows a warning, a "!" badge and a "Try again" button instead of staying silent (`refreshError` in `notificationsController.js`). (3) `GET /api/notifications` now answers `400` for a `limit` that is not entirely digits, is below 1, or is repeated/structured (e.g. `limit[]=1`), and for a non-string `before`, before any database query; previously `10abc` was read as 10 and `-5` as 1. Limits above 100 are still capped. Tests: new `frontend/src/utils/authSession.test.js` (delayed success and failure across an account switch, login/logout during a lookup, repeats), extra failed-refresh cases in `notificationsController.test.js`, and a repeated malformed-parameter test in `notifications-logic.test.js`; the old `limit=-5` expectation was replaced. Run offline here: 9 auth-session, 19 controller and 28 backend logic tests plus the syntax and Postman collection checks. Not run: the Postgres-backed tests, Newman, the frontend build and a real two-tab browser check (no database, Docker or installed dependencies); the React wiring in `AuthContext.jsx` and `NotificationsPanel.jsx` is covered only through these modules.

### Changed

- Approving a booking now only works on a pending booking: repeating an approval, or approving a competitor that was already cancelled, returns `409` instead of succeeding again, which prevents duplicate notifications. Cancelling now runs in one transaction that changes only a not-yet-cancelled booking; repeating a cancel is still `200` but changes and notifies nothing ([PR-33](https://pickle-rick.atlassian.net/browse/PR-33)).
- Commit `frontend/package-lock.json` and install the frontend with `npm ci` in the Development pipeline and its Docker image, so every build uses the same dependency versions ([PR-121](https://pickle-rick.atlassian.net/browse/PR-121)).
- Renumber the Admin booking approval use case from UC-05-02 to UC-05-03 so it no longer shares an ID with the Player flow, remove the explanatory footnote, and update references in documents, code comments, the Postman collection and the test case spreadsheet. No behavior changes ([PR-59](https://pickle-rick.atlassian.net/browse/PR-59)).
- Refresh the test case spreadsheet before Playwright Codegen work: add 18 cases (registration, duplicate email, account deletion, profile, inventory module, player-location courts, full-booking Pasalo, admin cancel, and the PR-12/13/15 regressions under their modules), correct stale wording and the PR-14-era `COURT-02-001` FAIL (now PASS), and fill Status, Remarks and Automation Script for every row. The suite was re-run headed on an isolated stack (33/33 passed, database empty afterwards); two cases are FAIL for the location defect found by API probe ([PR-135](https://pickle-rick.atlassian.net/browse/PR-135), [PR-136](https://pickle-rick.atlassian.net/browse/PR-136)); see the [audit evidence](docs/verification/2026-11-09-PR-135-test-case-audit.md).
- Clarify the Business Rules: several players may hold Pending requests for one Manual Approval slot and the Admin chooses which to approve, resolving the conflict recorded in the PR-17 audit ([PR-135](https://pickle-rick.atlassian.net/browse/PR-135)).
- Record the user-approved eight-stage implementation workflow, including
  branch cleanup, review, parallel validation instructions, and gated promotion.
  Require a fresh task-specific Docker volume for each fix/implementation and
  removal of only that task's volumes after successful promotion to `main`.

- Audit booking constraint comments against the schema, distinguish approved-slot protection from pending-request guards, and preserve the unresolved initial-booking policy without changing behavior ([PR-17](https://pickle-rick.atlassian.net/browse/PR-17)); see the [audit evidence](docs/verification/2026-11-04-PR-17-booking-comments.md).
- Organize documentation by purpose, index the reading order, archive historical plans, and require changelog updates with every completed change set ([PR-134](https://pickle-rick.atlassian.net/browse/PR-134)).
- Bind local development service ports to localhost to limit exposure on the local network ([PR-120](https://pickle-rick.atlassian.net/browse/PR-120)).

### Added

- Add unauthenticated `GET /health` (liveness) and `GET /ready` (database readiness) endpoints returning `status`, `version`, `commit` and `env`, with a 2 s pool connection timeout, a 2 s readiness-only statement timeout and a 5 s readiness deadline; extend the Postman Health assertion and add a Readiness smoke request ([PR-83](https://pickle-rick.atlassian.net/browse/PR-83)). When the readiness deadline expires, the check is now cancelled: no further SQL is issued and a stalled checked-out connection is destroyed and released exactly once, so repeated stalled probes cannot exhaust the shared pool (fixes the Hermes/Argus/QA AC8 finding). Not yet run: runtime and failure-path checks, including a stalled-connection regression test.
- Harden the PR-83 readiness check after review: it now listens for `error` events on its checked-out database client (a dropped connection returns one 503 instead of risking a process crash) and concurrent `/ready` requests share a single in-flight database check, capped at 5 s, so probes cannot compete with application traffic for the shared pool ([PR-83](https://pickle-rick.atlassian.net/browse/PR-83)).
- Restore tagged release history and summarize untagged changes from Git ([PR-101](https://pickle-rick.atlassian.net/browse/PR-101)).
- Add account deletion from profile settings and the backend self-deletion endpoint ([`aec0cfa`](https://github.com/JonThads/Pickle-Rick/commit/aec0cfa), [`8441f12`](https://github.com/JonThads/Pickle-Rick/commit/8441f12)).
- Add Postman API coverage with cleanup, headed local Playwright coverage with disposable test accounts, and a k6 smoke-test scaffold ([PR-35](https://pickle-rick.atlassian.net/browse/PR-35), [`54dd7f8`](https://github.com/JonThads/Pickle-Rick/commit/54dd7f8), [`6ddc45b`](https://github.com/JonThads/Pickle-Rick/commit/6ddc45b)).
- Add Development, QA, and Main GitHub Actions workflows ([`082e4e3`](https://github.com/JonThads/Pickle-Rick/commit/082e4e3)).
- Add Prometheus metrics and Grafana monitoring ([`7e1d988`](https://github.com/JonThads/Pickle-Rick/commit/7e1d988)).

### Removed

- Remove an obsolete local failure-injection helper after confirming it has no project references; retain its historical test reports ([PR-134](https://pickle-rick.atlassian.net/browse/PR-134)).

### Fixed

- Restrict Playwright account cleanup to identities created by the current run,
  use unique disposable aliases, require explicit test-database opt-in, roll back
  partial setup, and retain failed-cleanup ownership records. Add offline and
  live regressions and validation instructions
  ([PR-122](https://pickle-rick.atlassian.net/browse/PR-122)).

- Serialize Pasalo approval decisions in one PostgreSQL transaction with a booking-row lock, enforce the eight-player limit including the owner, and return 409 for requests that are no longer pending. Add concurrent Postman/API regressions and SQL rollback coverage ([PR-123](https://pickle-rick.atlassian.net/browse/PR-123)).
- Reject tokens issued to deleted accounts on protected routes ([PR-92](https://pickle-rick.atlassian.net/browse/PR-92)).
- Correct player-dashboard feedback and Pasalo interactions ([`52a3059`](https://github.com/JonThads/Pickle-Rick/commit/52a3059)).
- Stop unintended frontend page reloads from the Vite client ([PR-115](https://pickle-rick.atlassian.net/browse/PR-115)).
- Allow disapproved Pasalo requests to persist without exceeding the status column length ([`12c231d`](https://github.com/JonThads/Pickle-Rick/commit/12c231d)).
- Enforce court ownership, reject bookings for approved slots atomically, and make approval and competing-request cancellation transactional ([PR-12](https://pickle-rick.atlassian.net/browse/PR-12), [PR-13](https://pickle-rick.atlassian.net/browse/PR-13), [PR-15](https://pickle-rick.atlassian.net/browse/PR-15)).
- Prevent an admin from creating duplicate court names ([PR-14](https://pickle-rick.atlassian.net/browse/PR-14)).
- Align the default order status with the permitted placed-order lifecycle ([PR-16](https://pickle-rick.atlassian.net/browse/PR-16)).

## [1.1.0] - 2026-08-04

### Changed

- Revamp authentication, dashboards, court details, profile settings, and shared styling ([`427cf37`](https://github.com/JonThads/Pickle-Rick/commit/427cf37)).

## [1.0.0] - 2026-08-03

_Initial tagged release of Pickle Rick._

[1.1.0]: https://github.com/JonThads/Pickle-Rick/tree/v1.1.0
[1.0.0]: https://github.com/JonThads/Pickle-Rick/tree/v1.0.0
