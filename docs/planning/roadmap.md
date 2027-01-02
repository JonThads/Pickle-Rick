# Pickle Rick — Scale-Up Roadmap

> **Status scope — reorganized 2026-11-03 (PR-134).** This roadmap combines
> an August baseline with later dated updates and November proposals. Old
> checkboxes and pending-merge notes are not current verification. Check source
> and live Jira/GitHub before relying on their status. The
> [changelog](../../CHANGELOG.md) summarizes completed changes; the
> [delivery overview](project-plan-overview.md) preserves historical rationale.

*Reference doc — snapshot of what's built vs. what's left, checked against
the five docs in `docs/` (BRD, Business Rules, SRS, Use Cases,
claude-instructions) as of 2026-08-04.*

This is a living document. Update the checkboxes/notes as work lands —
don't let it drift out of sync with reality the way the "5 docs" can't
(those describe *requirements*; this describes *implementation status*).

Defect update (2026-10-24): PR-14 merged through GitHub #14/#15 into qa/main
and is Done in Jira. `fix/PR-12-booking-defects` implements PR-12 ownership,
PR-13 approved-slot rejection, PR-15 transactional approval and PR-16 order
defaults. All 12 real API/database regressions passed against fresh Docker;
the three new UI regressions passed headed Chromium. Full browser results
and integration evidence are tracked in
[remaining bug verification](../verification/2026-10-24-remaining-bugs.md).
Remote QA/Main PR gates remain required before promoting this branch.

---

## 1. What's already done

### Backend (`backend-node/`)
- [x] Auth: register, login, `GET/PATCH /me`, profile photo upload (BR-01,
  BR-02, FR-01)
- [x] Courts: create, list mine, list by player location, per-day
  availability (BR-04, BR-05, FR-02)
- [x] Bookings: create (auto vs. manual approval), list mine, list for
  court, approve, cancel (BR-03, BR-04, FR-03–FR-06, UC-05-01, UC-05-02, UC-05-03)
- [x] Pasalo: request to join, approve/disapprove, incoming/outgoing
  lists, 8-player cap enforced (FR-07, FR-08, Pasalo rule)
- [x] Inventory: item CRUD scoped to the owning admin (UC-04, FR-10 — data
  management half of BR-07)
- [x] `db/schema.sql`: `users`, `courts`, `items`, `bookings`,
  `booking_players`, `orders`, `order_items` — note the last two exist in
  the schema already but nothing reads/writes them yet (see §2)

### Frontend (`frontend/`)
- [x] Login / Register (role picker: Player or Admin)
- [x] Player Dashboard: calendar + hourly slot picker, consecutive-slot
  merging in the UI, "My Bookings", Pasalo incoming/outgoing panels
- [x] Admin Dashboard: court list, "Add court" form
- [x] Admin Court Detail: per-hour booking accordion (approve slots),
  inventory management UI
- [x] Profile Settings (edit profile, photo)
- [x] Logout (NavBar / AuthContext)
- [x] Account deletion in Profile Settings (BR-08, FR-12, UC-06)
- [x] Nav/sidebar shell, Rick & Morty-inspired visual theme ("UI Revamp"
  commit)

### Infra
- [x] `docker-compose.yml`: postgres, backend-node, frontend, pgadmin —
  runs non-detached per `docs/workflow/claude-instructions.md`
- [x] Dockerfiles for `backend-node` and `frontend`

### Testing (`testing/`)
- [x] Postman collection + environment — self-registering `pm-` prefixed
  accounts; PR-35 branch verification (2026-10-24): all 23 current business
  endpoints, 147 requests / 366 assertions, final API cleanup and SQL/file
  fallback. Two full runs passed on an isolated Docker database; failure
  cleanup also verified. Includes the Pasalo `disapproved` column-width fix.
  See [PR-35 evidence](../verification/2026-10-24-PR-35-postman.md); pending PR merge.
- [x] k6 smoke test (`testing/k6/smoke-test.js`)
- [x] Playwright + TS suite (`testing/playwright/`) — Auth, Court Management,
  and scoped booking-defect regressions; headful locally, headless in CI via
  `process.env.CI`. PR-122 implementation (2026-11-05, user validation confirmed;
  live merge/check status is recorded in GitHub):
  explicit disposable-database opt-in, unique run aliases, and ownership-based
  setup/teardown. See [validation](../verification/2026-11-05-PR-122-validation.md).

### CI/CD (`.github/workflows/`)
- [x] Development pipeline — lint/build/boot-check, fires on
  `feature/**`/`fix/**`/`test/**`/`chore/**`/`docs/**`/`refactor/**`/`ci/**`
  pushes
- [x] QA pipeline — full Postman + Playwright suite against a fresh
  `docker compose` stack, gates PRs/pushes into `qa`, publishes the
  Playwright HTML report to GitHub Pages on push
- [x] Main pipeline — QA's suite plus k6, a Docker image build check,
  and a Gitleaks secrets scan, gates PRs/pushes into `main`; optional
  manual `workflow_dispatch` tags a release (`vYYYY.MM.DD-<sha>`)
- [x] Branch protection on `main` requiring the suite / build-images /
  secrets-scan checks before merge
- [x] Merges are no longer manual and PRs are no longer skipped —
  `feature → qa → main` now goes through reviewed pull requests gated
  by these pipelines

---

## 2. What's remaining

### Backend — missing endpoints
- [x] **Purchasing/checkout** — done by PR-19 to PR-23 (BR-07 second half: "purchase in advance,
  pick up at court"). `orders` / `order_items` tables already exist in
  `schema.sql` — no controller, model, or routes consume them yet. Needs
  cart→order flow, stock decrement against `items.quantity`, and an order
  status transition (`placed` → `picked_up` / `cancelled`).
- [x] **Account deletion** — `DELETE /api/auth/me` (BR-08, FR-12, UC-06).
  Hard delete, password re-confirmed, transactional, deletes child rows
  before parents so `order_items`' `ON DELETE RESTRICT` can't abort the
  cascade. Cascade behaviour is now written down in the Business Rules doc
  under "Account Deletion Rules". Frontend is wired up too — see below.
- [ ] **Potential revenue** data isn't exposed anywhere yet (BRD Key
  Metric: "Potential Revenue based on a month's current and advanced
  bookings") — likely lives in analytics-python once that exists, but
  worth deciding which service owns it now rather than later.

### `analytics-service-python/` — not started
The directory doesn't exist yet; the `analytics-python` service in
`docker-compose.yml` is commented out. `AdminReports.jsx` already points
at it (`GET /revenue/{admin_id}`), so the frontend contract is
effectively pre-agreed. Needs:
- [ ] FastAPI app skeleton + `psycopg2` connection (per CLAUDE.md: no ORM
  here either)
- [ ] `GET /revenue/{admin_id}` — revenue per court, current + past
  months (FR-09, BRD Key Metrics)
- [ ] Profit calculation — **schema currently has no cost/expense field**,
  so "profit" isn't computable yet; needs a schema decision (e.g. a cost
  basis on `items`, or a flat court operating cost) before this can be
  built
- [ ] Potential revenue calc (see above)
- [ ] Re-enable the `analytics-python` block in `docker-compose.yml` and
  add it back to `frontend`'s `depends_on`

### Frontend — missing pages/flows
- [x] Player-facing shop: browse a court's items, cart, checkout (BR-07, PR-21)
- [x] Player order history / pickup status (PR-22)
- [x] Admin order fulfilment and cancellation in Admin Court Detail (PR-23)
- [ ] Wire up `AdminReports.jsx` to real data once analytics-python exists
  (currently a "Coming soon" placeholder — intentionally not faked)
- [x] "Delete account" in Profile Settings (UC-06) — two-step confirm with
  a password re-prompt, role-specific warning copy (an Admin is told their
  courts and other players' bookings go too), then logout and redirect to
  the landing page

### Docs
- [ ] `README.md` — CLAUDE.md says "See README.md for the full
  architecture writeup and setup instructions," but the file doesn't
  exist in the repo yet

---

## 3. Suggested build order

Roughly in dependency order — each phase unblocks testing/CI work for
everything built before it:

1. **Close out BR-07** (purchasing/checkout backend + player shop/cart
   UI) — the last unbuilt *functional* requirement, and the schema is
   already there waiting.
2. ~~**Account deletion**~~ — done, backend and frontend
   (`feature/account-deletion`, `feature/delete-account-ui`). Closes out
   the last BRD business process.
3. **`analytics-service-python`** — decide the profit data model first
   (needs a schema change), then build the FastAPI service, then
   re-enable it in `docker-compose.yml` and wire `AdminReports.jsx`.
4. **`README.md`** — write once the architecture stops moving quite so
   fast; document what actually got built, not just what was planned.
5. ~~**Testing suite**~~ — done (Postman → k6 → Playwright, in that
   order). Coverage is still partial (Auth module only for Playwright;
   all current business endpoints covered by PR-35 Postman; k6 remains partial) — that's ongoing work, not
   scaffolding.
6. ~~**CI/CD**~~ — done (GitHub Actions: Development/QA/Main, plus
   branch protection on `main`). PRs are no longer skipped.

---

## 4. Upcoming initiatives (proposed 2026-11-01, not yet approved)

- **Cloud platform (Supabase + Vercel)** — see
  [migration plan](2026-11-01-supabase-vercel-migration-plan.md) and
  [deploy timing analysis](2026-11-01-deploy-timing-analysis.md).
  Recommendation: private QA first, public production at the MVP gate (`v1.2.0`).
- **Pickle Rick 2.0** (frontend redesign, "What's new" release history),
  agile working agreement, and the systems-thinking learning track — see
  [2.0 initiative](2026-11-01-pickle-rick-2-0-initiative.md).

---

*Cross-reference: [business-requirements.md](../requirements/business-requirements.md),
[business-rules.md](../requirements/business-rules.md),
[software-requirements-specification.md](../requirements/software-requirements-specification.md),
[use-case-specification.md](../requirements/use-case-specification.md),
[claude-instructions.md](../workflow/claude-instructions.md).*
