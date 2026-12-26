# 🥒 Pickle Rick - Pickleball Court Management & Reservation System

Pickle Rick is a two-sided web app that combines a **Pickleball Court Management System** for Admins with a **Reservation System** for Players in one platform.
Admins manage courts, inventory, and bookings; Players find courts in their location, reserve time slots, and split games with other Players through "Pasalo" join requests — all in one place.

---

## 🚀 Features

- **Auth & Registration**
  - Role-based signup (Player or Admin) with profile photo upload
  - JWT-based login, logout, and profile editing

- **Court Management** (Admin)
  - Add and manage multiple courts, each with its own hourly rate
  - Per-court **Auto-Approval** or **Manual Approval** booking mode

- **Bookings** (Player)
  - Book a court's open hour time slots, filtered to the Player's own location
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
