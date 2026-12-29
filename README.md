# 🥒 Pickle Rick - Pickleball Court Management & Reservation System

Pickle Rick is a two-sided web app that combines a **Pickleball Court Management System** for Admins with a **Reservation System** for Players in one platform.
Admins manage courts, inventory, and bookings; Players find courts in their home city or any other city they travel to, reserve time slots, and split games with other Players through "Pasalo" join requests — all in one place.

---

## 🚀 Features

- **Auth & Registration**
  - Role-based signup (Player or Admin) with profile photo upload
  - JWT-based login, logout, and profile editing

- **Court Management** (Admin)
  - Add and manage multiple courts, each with its own hourly rate
  - Per-court **Auto-Approval** or **Manual Approval** booking mode

- **Bookings** (Player)
  - Book a court's open hour time slots. The search opens on the Player's profile location (home city); Players can pick any city from a list built from existing courts (`GET /api/courts/locations`, then `GET /api/courts?location=`, which ignores letter case and surrounding spaces) and book there without changing their profile
  - Only a booking's owner and approved members see who is playing; other Players see just the player count
  - Consecutive slots booked by the same Player merge into a single block in the UI
  - Manual-approval courts require Admin sign-off before a slot is confirmed

- **Pasalo**
  - Join another Player's approved booking, capped at 8 Players per time slot
  - Approve/disapprove incoming join requests from your own Dashboard

- **Inventory Management** (Admin)
  - Add, update, and remove items available for purchase at each court

- **Account Deletion**
  - Permanent, password-confirmed self-deletion for both Players and Admins
  - Deleting an Admin cascades to their courts and every booking made on them

- 🔨 **In progress** — Shop/checkout (Player-side purchasing against a court's inventory) and the `analytics-service-python` revenue/profit dashboard. See [docs/planning/roadmap.md](docs/planning/roadmap.md) for current status.

---

## 🛠️ Tech Stack

- **Backend:** Node.js + Express, raw SQL via `pg` (no ORM, by design)
- **Analytics (planned):** Python + FastAPI, `psycopg2`, read-only revenue/profit reporting
- **Frontend:** React + Vite
- **Database:** PostgreSQL
- **Infra:** Docker Compose (Postgres, backend, frontend, pgAdmin)
- **Monitoring:** Prometheus + Grafana - HTTP request rate/latency and Node process metrics scraped from the backend
- **CI/CD:** GitHub Actions - Development, QA (Postman + Playwright), and Main (adds k6, a Docker image build check, and a secrets scan) pipelines gate every merge
- **Testing:** Postman (API), k6 (load), Playwright + TypeScript (E2E, run headful for practice/observability)

---

## 📚 Documentation

Start with the [documentation index](docs/README.md) for the reading order,
plans, workflow guides, and historical verification. Completed changes are
recorded in the root [changelog](CHANGELOG.md).

The full requirements and rules this project is built against are:

- [Business Requirements](docs/requirements/business-requirements.md)
- [Business Rules](docs/requirements/business-rules.md)
- [Software Requirements Specification](docs/requirements/software-requirements-specification.md)
- [Use Case Specification](docs/requirements/use-case-specification.md)
- [Roadmap](docs/planning/roadmap.md) - what's built vs. what's remaining, kept in sync with reality

---

## ▶️ Getting Started

Requires [Docker](https://www.docker.com/) locally. From the repo root:

```bash
docker compose up --build
```

This runs Postgres, the backend, the frontend, pgAdmin, Prometheus, and Grafana together (deliberately not detached, so you can watch every service's logs). Once it's up:

| Service | URL |
| --- | --- |
| Frontend | http://localhost:5173 |
| Backend API | http://localhost:4000 |
| pgAdmin | http://localhost:5050 |
| Prometheus | http://localhost:9090 |
| Grafana | http://localhost:3000 (`admin` / `admin`) |

Schema changes require `docker compose down -v` then `up --build` again to re-run `db/schema.sql` against a fresh database.

### Upgrading an existing database (PR-33 `notifications` table)

`db/schema.sql` only runs automatically on an **empty** database. If you already have data you want to keep, add the new table without wiping anything. The script is idempotent (`IF NOT EXISTS`) and safe to re-run; with the stack running, from the repository root:

```bash
docker compose exec -T postgres psql -U pickle_rick -d pickle_rick -v ON_ERROR_STOP=1 < db/schema.sql
```

Only the `notifications` table and its three indexes are new; every other statement in the file is a no-op on an existing database. Until the table exists, approving a booking, an admin cancelling a player's booking and deleting an admin account fail (the notification write is part of the same transaction), so apply it before running this version. A player cancelling their own booking writes no notification and still works. Notifications are not back-filled for changes made before the upgrade.

### Upgrading an existing database (PR-138 `withdrawn` status)

PR-138 adds `booking_players.withdrawn_at` and allows the status `withdrawn`. Apply it the same way (repository root, stack running). The new statements in `db/schema.sql` only add the column and replace the status CHECK when it lacks `withdrawn`; every row and the `UNIQUE (booking_id, player_id)` constraint are kept, and re-running is safe:

```bash
docker compose exec -T postgres psql -U pickle_rick -d pickle_rick -v ON_ERROR_STOP=1 < db/schema.sql
```

Rollback: first decide what to do with any `withdrawn` rows (for example `UPDATE booking_players SET status = 'disapproved' WHERE status = 'withdrawn'`), then `ALTER TABLE booking_players DROP COLUMN withdrawn_at` and restore the old three-value status CHECK.

## 🔔 In-app notifications (PR-33, FR-13)

Players are told, in the app only (no email or push), when a booking changes without them doing it. Each notification is written in the **same transaction** as the change, so a failed write rolls the change back.

| Event | Who is notified |
| --- | --- |
| Admin approves a pending booking | The approved player, and every player whose competing pending booking was cancelled |
| Admin cancels a player's booking | That player (a player cancelling their own booking notifies no one) |
| Admin deletes their account | Owners of pending/approved bookings on those courts whose scheduled end is still in the future |

Automatic approval at booking creation creates no notification. Messages are self-contained text (event, court name, date, time slot, reason), so they stay readable after the booking or court is deleted; deleting an account removes that user's own notifications.

| Endpoint (login required, caller's own only) | Purpose |
| --- | --- |
| `GET /api/notifications` | Newest first (`?limit=` a whole number of at least 1, default 50, capped at 100; anything else, including repeated or structured parameters, is `400`) plus `unreadCount` (all unread, not just this page) and `hasMore`. `?before=<notification id>` returns the next older page, so every unread notification is reachable; a malformed cursor is `400` |
| `PATCH /api/notifications/:id/read` | Mark one read; repeating it succeeds and does not change the count. Someone else's id returns `404` |
| `PATCH /api/notifications/read-all` | Mark all read |

Whether a booking has ended is judged in the time zone named by the `BOOKING_TIME_ZONE` environment variable (default `Asia/Manila`). Approving an already approved or cancelled booking now returns `409` instead of succeeding again.

---

## 🩺 Health and readiness endpoints

Both are unauthenticated and unversioned, and always return `{ status, version, commit, env }`. They never expose credentials, connection strings, stack traces or raw database errors.

| Endpoint | Meaning | Success | Failure |
| --- | --- | --- | --- |
| `GET /health` | Process is up (never touches the database) | `200` `status: "ok"` | - |
| `GET /ready` | Database answers `SELECT 1` | `200` `status: "ready"` | `503` `status: "unavailable"` (database error or timeout) |

Metadata fallbacks:

- `version` - `version` in `backend-node/package.json`.
- `commit` - `VERCEL_GIT_COMMIT_SHA`, else `unknown`.
- `env` - `VERCEL_ENV`, else `NODE_ENV`, else `development`.

Timeouts:

- Pool connection timeout: 2 s (applies to all requests that use the pool).
- Readiness statement timeout: 2 s, set with `SET LOCAL` inside a transaction so it never applies to ordinary queries.
- Overall readiness deadline: 5 s from when the request reaches the handler; exactly one response is sent, and a connection that arrives after the deadline is released without running the query.
- Concurrent `/ready` requests share one in-flight database check (at most one pooled connection, torn down after 5 s), and a connection `error` event during the check returns a single `503` rather than crashing the process.

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

*This is a portfolio/learning project - see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for how this space is meant to be used.*
