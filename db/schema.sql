-- =============================================================================
-- Pickle Rick - Database Schema
-- =============================================================================
-- This is plain SQL (no ORM) on purpose: the goal of this project is to LEARN,
-- and writing your own SQL teaches you what an ORM normally hides from you.
-- Run this once against a fresh Postgres database to create every table.
--
-- Traceability back to the docs you uploaded:
--   BR-01/BR-02 -> users table (role column)
--   BR-03       -> bookings table (court + date + hour slot)
--   BR-04       -> courts.approval_type
--   BR-05       -> courts.admin_id (a court belongs to one admin)
--   BR-07       -> items table (per-court shop/inventory)
--   Pasalo rule -> booking_players table (many players can join one booking)
-- =============================================================================

-- Using UUIDs for primary keys is a common real-world choice: IDs are not
-- guessable/sequential, and they work fine across multiple services
-- (Node + Python) without fighting over auto-increment counters.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- -----------------------------------------------------------------------------
-- USERS  (both Players and Admins live in one table, split by `role`)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name     VARCHAR(150) NOT NULL,
    email         VARCHAR(150) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    role          VARCHAR (10) NOT NULL CHECK (role IN ('admin', 'player')),
    location      VARCHAR(100),
    photo_url     TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- -----------------------------------------------------------------------------
-- COURTS  (each court belongs to exactly one admin)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS courts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            VARCHAR(100) NOT NULL,
    address         TEXT NOT NULL,
    location        VARCHAR(100) NOT NULL,
    hourly_rate_php NUMERIC(10, 2) NOT NULL,
    approval_type   VARCHAR(10) NOT NULL DEFAULT 'manual'
                        CHECK (approval_type IN ('auto', 'manual')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- PR-14 / UC-03, Business Rules: court names must be unique per admin.
-- Enforce this in PostgreSQL so concurrent creates cannot both succeed;
-- a SELECT-before-INSERT check would race. Including admin_id lets
-- different admins use the same court name.
CREATE UNIQUE INDEX IF NOT EXISTS idx_courts_admin_name
    ON courts (admin_id, name);

-- -----------------------------------------------------------------------------
-- ITEMS  (per-court shop/inventory - BR-07, UC-04)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS items (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    court_id    UUID NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    name        VARCHAR(150) NOT NULL,
    details     TEXT,
    photo_url   TEXT,
    quantity    INTEGER NOT NULL DEFAULT 0,
    price_php   NUMERIC(10, 2) NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- -----------------------------------------------------------------------------
-- BOOKINGS  (one row = one hour time-slot reserved on one court, one day)
-- -----------------------------------------------------------------------------
-- Business Rules doc: consecutive hour slots by the same player get merged
-- in the UI into a single visual "booking block" - but we still store each
-- hour separately here. Merging adjacent rows is a presentation-layer job,
-- not a data-model job (keeps the schema simple and the merging logic testable).

CREATE TABLE IF NOT EXISTS bookings (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    court_id     UUID NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    booked_by    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    booking_date DATE NOT NULL,
    start_hour   SMALLINT NOT NULL CHECK (start_hour BETWEEN 0 and 23),
    status       VARCHAR(10) NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'cancelled')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- PR-17 / FR-06 / NFR-02: idx_bookings_slot_approved enforces at most one
-- APPROVED booking per court/date/hour. PENDING and CANCELLED rows are outside
-- this partial index; it cannot stop a pending insert into an approved slot.
-- The controller/model guards enforce that restriction (FR-06).
-- Different players' pending requests currently coexist, as UC-05-03 (Admin)
-- assumes, but Business Rules forbid competing initial requests. That policy
-- remains a project-owner decision; this index does not establish an approved rule.
-- FR-08 Pasalo joins use booking_players and are a separate flow.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_slot_approved
    ON bookings (court_id, booking_date, start_hour)
    WHERE status = 'approved';

-- -----------------------------------------------------------------------------
-- BOOKING_PLAYERS  ("Pasalo" join-requests - max 8 players per slot)
-- -----------------------------------------------------------------------------
-- The player who made the booking (booked_by) is the one who approves or
-- disapproves other players trying to join (Business Rules doc, FR-08).

CREATE TABLE IF NOT EXISTS booking_players (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id   UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    player_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- PR-35 / FR-08: 'disapproved' is 11 characters. VARCHAR(10) made
    -- rejecting a Pasalo request fail with SQLSTATE 22001 instead of saving it.
    -- PR-138 / FR-08: 'withdrawn' = the player backed out (pending request
    -- withdrawn, or an approved seat given up). The row is kept as the record.
    status       VARCHAR(11) NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'disapproved', 'withdrawn')),
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- PR-138: when the player last withdrew. Survives a re-request and its
    -- approval; the next withdrawal replaces it (latest only, no history).
    withdrawn_at TIMESTAMPTZ,

    UNIQUE (booking_id, player_id)
);

-- PR-138: upgrade for databases created before 'withdrawn' existed
-- (CREATE TABLE IF NOT EXISTS above does not alter an existing table).
-- Safe to run repeatedly: every step checks first, no row is touched, and the
-- UNIQUE (booking_id, player_id) constraint is never dropped. The CHECK is
-- only replaced when its current definition lacks 'withdrawn'. Runs in one
-- transaction when applied with `psql --single-transaction`; each statement
-- is also safe on its own.
ALTER TABLE booking_players ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;
ALTER TABLE booking_players ALTER COLUMN status TYPE VARCHAR(11);
DO $$
DECLARE
    status_attnum SMALLINT;
    existing_check TEXT;
BEGIN
    SELECT attnum INTO status_attnum FROM pg_attribute
    WHERE attrelid = 'booking_players'::regclass AND attname = 'status';
    -- Only the legacy status rule is replaced: a CHECK on the status column
    -- ALONE (conkey) whose list is the old pending/approved/disapproved set.
    -- Any other custom CHECK (even one mentioning status) is left untouched.
    FOR existing_check IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'booking_players'::regclass AND contype = 'c'
          AND conkey = ARRAY[status_attnum]
          AND pg_get_constraintdef(oid) LIKE '%''pending''%'
          AND pg_get_constraintdef(oid) LIKE '%''approved''%'
          AND pg_get_constraintdef(oid) LIKE '%''disapproved''%'
          AND pg_get_constraintdef(oid) NOT LIKE '%''withdrawn''%'
    LOOP
        EXECUTE format('ALTER TABLE booking_players DROP CONSTRAINT %I', existing_check);
    END LOOP;
    -- Install the new rule unless a status-only CHECK already allows 'withdrawn'
    -- (an unrelated CHECK that merely mentions the word no longer blocks it).
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'booking_players'::regclass AND contype = 'c'
          AND conkey = ARRAY[status_attnum]
          AND pg_get_constraintdef(oid) LIKE '%''withdrawn''%'
          AND pg_get_constraintdef(oid) LIKE '%''pending''%'
    ) THEN
        ALTER TABLE booking_players ADD CONSTRAINT booking_players_status_check
            CHECK (status IN ('pending', 'approved', 'disapproved', 'withdrawn'));
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- ORDERS / ORDER_ITEMS  (BR-07: purchase items in advance, pick up at court)
-- -----------------------------------------------------------------------------
-- Split into a header (orders) + line items (order_items) so one order can
-- contain several different items, each with its own quantity - the same
-- pattern a real e-commerce cart uses.

CREATE TABLE IF NOT EXISTS orders (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    court_id   UUID NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
    player_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- PR-16 / BR-07: an order starts placed, then becomes picked_up or
    -- cancelled. A pending cart is not an order; DEFAULT must satisfy CHECK.
    status     VARCHAR(10) NOT NULL DEFAULT 'placed'
                    CHECK (status IN ('placed', 'picked_up', 'cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id       UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_id        UUID NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
    quantity       INTEGER NOT NULL CHECK (quantity > 0),
    -- Snapshot the price at time of purchase, so later price changes on
    -- the `items` table don't rewrite history for past orders/revenue.
    unit_price_php NUMERIC(10, 2) NOT NULL
);

-- PR-20: the client sends one key per checkout attempt, so sending the same
-- checkout twice creates one order. Added with ALTER so this file can be re-run
-- on an existing database; orders from before checkout have no key (NULLs are
-- distinct in a unique index).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_key UUID;
CREATE UNIQUE INDEX IF NOT EXISTS orders_player_checkout_key
    ON orders (player_id, checkout_key);

-- -----------------------------------------------------------------------------
-- NOTIFICATIONS  (in-app only - PR-33 / FR-13)
-- -----------------------------------------------------------------------------
-- Written in the SAME transaction as the booking change they describe, so a
-- player is never told about a change that was rolled back (and never misses
-- one that committed).
--
-- Deliberately NO foreign key to bookings or courts: account deletion DELETES
-- bookings and courts, and the notification telling a player about that must
-- survive it. `message` is therefore a self-contained snapshot (event, court
-- name, date, time slot, reason) and `booking_id` is only a plain UUID used to
-- prevent duplicates. The recipient FK cascades: deleting an account removes
-- that user's own notifications (BR-08, FR-12).
CREATE TABLE IF NOT EXISTS notifications (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    booking_id   UUID,
    type         VARCHAR(20) NOT NULL
                    CHECK (type IN ('booking_approved', 'booking_cancelled')),
    message      TEXT NOT NULL,
    is_read      BOOLEAN NOT NULL DEFAULT FALSE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Listing one user's notifications, newest first.
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created
    ON notifications (recipient_id, created_at DESC);

-- Unread badge: counts only unread rows, so it stays small as history grows.
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread
    ON notifications (recipient_id) WHERE is_read = FALSE;

-- At most one notification per booking per kind of change (a booking can be
-- approved once and cancelled once), so retries and concurrent requests can
-- never notify twice. NULL booking_ids never conflict.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_booking_type
    ON notifications (booking_id, type);

-- Indices for the queries the app will run constantly.
CREATE INDEX IF NOT EXISTS idx_courts_location ON courts (location);
CREATE INDEX IF NOT EXISTS idx_bookings_court_date ON bookings (court_id, booking_date);
CREATE INDEX IF NOT EXISTS idx_booking_players_booking ON booking_players (booking_id);
