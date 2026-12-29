import { test, expect } from '../fixtures/base';
import { APIRequestContext, Page } from '@playwright/test';
import { randomUUID } from 'crypto';
import { LoginPage } from '../pages/LoginPage';
import { PlayerDashboardPage } from '../pages/PlayerDashboardPage';

// PR-138 (FR-08 Pasalo, UC-05-04): a player backs out of a Pasalo request
// ("Withdraw request") or an approved game ("Leave game") before the start.
//
// Criteria covered, by test ref:
//   BACK-01-001  AC-01 confirm/cancel, AC-05 pending withdrawal, AC-08/09 re-request, AC-10 Withdrawn + Join again
//   BACK-02-001  AC-06 seat freed and nobody promoted, AC-07 count-only afterwards
//   BACK-03-001  AC-10 error feedback and the button recovering
//   BACK-04-001  AC-10 duplicate-submission prevention
//   BACK-05-001  AC-02/AC-03 only the requester, and only pending/approved, may withdraw
//
// Every test books a fixed day three calendar days ahead (10:00) and picks that
// day in the dashboard calendar. That start is "before the start" whatever the
// runners clock, local zone or the servers Manila zone say, so no scenario is
// ever skipped. The deadline itself (at/after the start, lock waits) is proven
// against real PostgreSQL in backend-node/test, because a browser test cannot move
// the server clock. Every test owns its accounts and deletes them in afterEach
// (admin deletion removes courts and bookings with them), failures included.
const apiBase = 'http://localhost:4000/api';
const password = 'Disposable-browser-password-42';
const START_HOUR = 10;
const DAYS_AHEAD = 3;
type Account = { token: string; email: string; fullName: string; user: { id: string; location: string } };
let accounts: Account[];

const tag = () => randomUUID().slice(0, 8);

async function call(request: APIRequestContext, path: string, actor: Account | null, method = 'GET', data?: object) {
    const headers = actor ? { Authorization: `Bearer ${actor.token}` } : undefined;
    return request.fetch(`${apiBase}${path}`, { method, data, headers });
}

async function register(request: APIRequestContext, role: 'admin' | 'player', location: string, label: string): Promise<Account> {
    const email = `back-out-${randomUUID()}@example.com`;
    const fullName = `Back ${label} ${tag()}`;
    const response = await request.post(`${apiBase}/auth/register`, { data: { fullName, email, password, role, location } });
    expect(response.status()).toBe(201);
    const account = { ...await response.json(), email, fullName };
    accounts.push(account);
    return account;
}

// The booking day: the app's local calendar date (like the dashboard's todayKey())
// plus DAYS_AHEAD, so it is always in the future in every time zone involved.
function bookingDay() {
    const d = new Date();
    d.setDate(d.getDate() + DAYS_AHEAD);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Open the court card, then choose the booking day in the calendar popover
// (stepping to the next month when the day falls in it).
async function openBookingDay(page: Page) {
    await page.locator('.motif-card').getByRole('button', { name: 'Book', exact: true }).click();
    const day = bookingDay();
    await page.getByRole('button', { name: /^\d{4}-\d{2}-\d{2}$/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Choose a date' });
    const [, month, dd] = day.split('-').map(Number);
    if (month !== new Date().getMonth() + 1) await dialog.getByRole('button', { name: '›' }).click();
    const availability = page.waitForResponse(r => r.url().includes('/availability') && r.url().includes(`date=${day}`));
    await dialog.getByRole('button', { name: String(dd), exact: true }).click();
    return availability;
}

type Fixture = {
    court: { id: string; name: string };
    owner: Account; member: Account; other: Account;
    bookingId: string; location: string;
};

// Arrange: an admin's auto-approve court, an owner with an approved 10:00 booking in three days.
async function arrange(request: APIRequestContext): Promise<Fixture> {
    const location = `Back-${tag()}`;
    const admin = await register(request, 'admin', location, 'admin');
    const owner = await register(request, 'player', location, 'owner');
    const member = await register(request, 'player', location, 'member');
    const other = await register(request, 'player', location, 'other');
    const created = await call(request, '/courts', admin, 'POST', {
        name: `Court ${tag()}`, location, address: 'Disposable test court', hourlyRatePhp: 300, approvalType: 'auto',
    });
    expect(created.status()).toBe(201);
    const court = (await created.json()).court;
    const booked = await call(request, '/bookings', owner, 'POST', { courtId: court.id, bookingDate: bookingDay(), startHour: START_HOUR });
    expect(booked.status()).toBe(201);
    return { court, owner, member, other, bookingId: (await booked.json()).booking.id, location };
}

async function join(request: APIRequestContext, f: Fixture, who: Account) {
    const response = await call(request, `/bookings/${f.bookingId}/join`, who, 'POST');
    expect(response.status()).toBe(201);
    return (await response.json()).joinRequest.id as string;
}

async function approve(request: APIRequestContext, f: Fixture, joinId: string) {
    expect((await call(request, `/bookings/join-requests/${joinId}`, f.owner, 'PATCH', { approve: true })).status()).toBe(200);
}

async function outgoing(request: APIRequestContext, who: Account) {
    return (await (await call(request, '/bookings/join-requests/outgoing', who)).json()).joinRequests as { id: string; status: string }[];
}

async function incoming(request: APIRequestContext, owner: Account) {
    return (await (await call(request, '/bookings/join-requests/incoming', owner)).json()).joinRequests as { id: string; status: string }[];
}

async function logIn(page: Page, account: Account) {
    const login = new LoginPage(page);
    await login.goto();
    await login.login(account.email, password);
    await expect(new PlayerDashboardPage(page).findCourtHeading).toBeVisible();
}

// "My Pasalo requests" list: the heading's next sibling holds the request cards.
const myRequests = (page: Page) =>
    page.getByRole('heading', { name: 'My Pasalo requests' }).locator('xpath=following-sibling::div[1]');

test.beforeEach(({}, testInfo) => {
    accounts = [];
    testInfo.annotations.push({ type: 'requirement', description: 'PR-138 Pasalo Back Out' });
});

test.afterEach(async ({ request }) => {
    // Sequential deletes avoid overlapping admin cascades.
    const failures: number[] = [];
    for (const account of accounts.reverse()) {
        const response = await call(request, '/auth/me', account, 'DELETE', { password });
        if (response.status() !== 200) failures.push(response.status());
    }
    expect(failures, 'every disposable account must be removed').toEqual([]);
});

test('BACK-01-001: a pending request can be cancelled out of, then withdrawn, and the player may ask again', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);

    const withdrawCalls: string[] = [];
    page.on('request', r => { if (r.method() === 'PATCH' && r.url().endsWith('/withdraw')) withdrawCalls.push(r.url()); });

    await logIn(page, f.member);
    const card = myRequests(page).locator('.card').first();
    await expect(card.locator('.label-tag')).toHaveText('pending');
    const button = card.getByRole('button', { name: 'Withdraw request' });
    await expect(button).toBeVisible();

    // AC-01: dismissing the confirmation changes nothing and sends nothing.
    page.once('dialog', dialog => dialog.dismiss());
    await button.click();
    await expect(button).toBeEnabled();
    expect(withdrawCalls, 'no request after cancelling').toHaveLength(0);
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('pending');

    // Confirming withdraws: the dialog names the court and the player sees Withdrawn.
    page.once('dialog', dialog => {
        expect(dialog.message()).toContain(f.court.name);
        return dialog.accept();
    });
    const patched = page.waitForResponse(r => r.url().endsWith(`/join-requests/${joinId}/withdraw`));
    await button.click();
    expect((await patched).status()).toBe(200);
    await expect(card.locator('.label-tag')).toHaveText('withdrawn');
    await expect(card.getByRole('button')).toHaveCount(0); // a withdrawn request offers nothing more
    expect(withdrawCalls).toHaveLength(1);

    // AC-05: gone from the owner's approval list; the seat count never moved.
    expect((await incoming(request, f.owner)).map(r => r.id)).not.toContain(joinId);

    // AC-09/AC-10: Join (Pasalo) is offered again and reuses the same request row.
    await openBookingDay(page);
    const rejoin = page.waitForResponse(r => r.url() === `${apiBase}/bookings/${f.bookingId}/join` && r.request().method() === 'POST');
    await page.locator('.slot-grid').getByRole('button', { name: /^10AM\s+Join \(Pasalo\)\s*1\/8$/ }).click();
    expect((await rejoin).status()).toBe(201);
    await expect.poll(async () => (await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('pending');
});

test('BACK-02-001: leaving an approved game frees one seat, promotes nobody and shows only the count afterwards', async ({ page, request }) => {
    const f = await arrange(request);
    const memberJoin = await join(request, f, f.member);
    await approve(request, f, memberJoin);
    const waitingJoin = await join(request, f, f.other); // stays pending: no automatic promotion

    await logIn(page, f.member);
    const card = myRequests(page).locator('.card').first();
    await expect(card.locator('.label-tag')).toHaveText('approved');
    const leave = card.getByRole('button', { name: 'Leave game' });
    await expect(leave).toBeVisible();

    page.once('dialog', dialog => dialog.accept());
    const patched = page.waitForResponse(r => r.url().endsWith(`/join-requests/${memberJoin}/withdraw`));
    await leave.click();
    expect((await patched).status()).toBe(200);
    await expect(card.locator('.label-tag')).toHaveText('withdrawn');
    // The seat is free again; the one waiting request is untouched.
    expect((await incoming(request, f.owner)).find(r => r.id === waitingJoin)?.status).toBe('pending');
    expect((await outgoing(request, f.other)).find(r => r.id === waitingJoin)?.status).toBe('pending');

    // AC-07: the former member now gets the head count only, never names or photos.
    const slot = (await (await openBookingDay(page)).json()).slots[START_HOUR];
    expect(slot.playerCount).toBe(1);
    expect(slot).not.toHaveProperty('players');
    expect(slot).not.toHaveProperty('ownerName');
    expect(slot).not.toHaveProperty('ownerPhotoUrl');
    await expect(page.locator('.slot-grid').getByRole('button', { name: /^10AM\s+Join \(Pasalo\)\s*1\/8$/ })).toBeVisible();
    await expect(page.getByText(f.owner.fullName)).toHaveCount(0);
    await expect(page.locator('.accordion-body .avatar')).toHaveCount(0);

    // The owner and the booking are unchanged: still approved, alone, with the waiting request pending.
    const mine = (await (await call(request, '/bookings/mine', f.owner)).json()).bookings as { id: string; status: string }[];
    expect(mine.find(b => b.id === f.bookingId)?.status).toBe('approved');
});

test('BACK-03-001: a rejected withdrawal shows the reason and the button works again', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);

    // Make the server answer as if the start time had just passed.
    await page.route(`**/join-requests/${joinId}/withdraw`, route => route.fulfill({
        status: 409, contentType: 'application/json',
        body: JSON.stringify({ error: 'This booking has already started, so you can no longer back out' }),
    }));

    await logIn(page, f.member);
    const card = myRequests(page).locator('.card').first();
    page.once('dialog', dialog => dialog.accept());
    await card.getByRole('button', { name: 'Withdraw request' }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'already started' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Withdraw request' })).toBeEnabled(); // not stuck on "Working…"
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('pending'); // nothing changed
});

test('BACK-04-001: a double click sends one withdrawal and the button shows it is working', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);

    // Hold the reply so the in-flight state can be observed.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let sent = 0;
    await page.route(`**/join-requests/${joinId}/withdraw`, async route => {
        sent++;
        await gate;
        await route.continue();
    });

    await logIn(page, f.member);
    const card = myRequests(page).locator('.card').first();
    page.on('dialog', dialog => dialog.accept()); // every click may raise the confirmation
    await card.getByRole('button', { name: 'Withdraw request' }).click();
    await expect(card.getByRole('button', { name: /Working/ })).toBeDisabled();
    await card.getByRole('button', { name: /Working/ }).click({ force: true }).catch(() => undefined);
    await expect.poll(() => sent).toBe(1);

    const done = page.waitForResponse(r => r.url().endsWith(`/join-requests/${joinId}/withdraw`));
    release();
    expect((await done).status()).toBe(200);
    await expect(card.locator('.label-tag')).toHaveText('withdrawn');
    expect(sent, 'exactly one withdrawal reached the server').toBe(1);
});

test('BACK-05-001: only the requester can withdraw, and a disapproved request offers no way out', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);

    // AC-02: no token, the owner and a stranger are all refused without any change.
    expect((await call(request, `/bookings/join-requests/${joinId}/withdraw`, null, 'PATCH')).status()).toBe(401);
    expect((await call(request, `/bookings/join-requests/${joinId}/withdraw`, f.owner, 'PATCH')).status()).toBe(403);
    expect((await call(request, `/bookings/join-requests/${joinId}/withdraw`, f.other, 'PATCH')).status()).toBe(403);
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('pending');

    // AC-03: once the owner disapproves, the dashboard shows no Withdraw/Leave button
    // and the API refuses too.
    expect((await call(request, `/bookings/join-requests/${joinId}`, f.owner, 'PATCH', { approve: false })).status()).toBe(200);
    await logIn(page, f.member);
    const card = myRequests(page).locator('.card').first();
    await expect(card.locator('.label-tag')).toHaveText('disapproved');
    await expect(card.getByRole('button')).toHaveCount(0);
    expect((await call(request, `/bookings/join-requests/${joinId}/withdraw`, f.member, 'PATCH')).status()).toBe(409);
});

// ---- Review-round regressions (QA M1, Argus ARG-01 and ARG-02) ----
//   BACK-06-001  AC-10 a failed list reload after a withdrawal leaves no actionable request (QA M1)
//   BACK-07-001  AC-07 a lost reply plus a failed reload never leaves names on screen (ARG-01)
//   BACK-08-001  AC-11 a stale owner decision on a re-requested row is refused (ARG-02)

test('BACK-06-001: after a confirmed withdrawal the request reads withdrawn with no button, even if the list reload fails (QA M1)', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);
    await approve(request, f, joinId);

    await logIn(page, f.member);
    const card = myRequests(page).locator('.card').first();
    await expect(card.getByRole('button', { name: 'Leave game' })).toBeVisible();

    // From now on both request lists fail to load, as on a flaky connection.
    await page.route('**/join-requests/outgoing', route => route.abort());
    await page.route('**/join-requests/incoming', route => route.abort());

    page.on('dialog', dialog => dialog.accept());
    const patched = page.waitForResponse(r => r.url().endsWith(`/join-requests/${joinId}/withdraw`));
    await card.getByRole('button', { name: 'Leave game' }).click();
    expect((await patched).status()).toBe(200);

    // The success is applied locally: no stale, actionable request remains.
    await expect(card.locator('.label-tag')).toHaveText('withdrawn');
    await expect(card.getByRole('button')).toHaveCount(0);
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('withdrawn');
});

test('BACK-07-001: a committed departure whose reply is lost, with a failed reload, never leaves names on screen (ARG-01)', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);
    await approve(request, f, joinId);

    await logIn(page, f.member);
    // The member opens the booking and sees the owner's name in the roster.
    await openBookingDay(page);
    await page.locator('.slot-grid').getByRole('button', { name: /^10AM/ }).click();
    const roster = page.locator('.accordion-body');
    // The roster renders avatars (initials when there is no photo), not full names.
    const ownerInitials = f.owner.fullName.trim().split(/\s+/).slice(0, 2).map(w => w[0].toUpperCase()).join('');
    await expect(roster.locator('.avatar').filter({ hasText: ownerInitials }).first()).toBeVisible();

    // The server commits the withdrawal, but the browser never gets the reply,
    // and every reload afterwards fails too.
    await page.route(`**/join-requests/${joinId}/withdraw`, async route => {
        await route.fetch();
        await route.abort('connectionreset');
    });
    await page.route('**/join-requests/outgoing', route => route.abort());
    await page.route('**/join-requests/incoming', route => route.abort());
    await page.route('**/availability**', route => route.abort());

    page.on('dialog', dialog => dialog.accept());
    await myRequests(page).locator('.card').first().getByRole('button', { name: 'Leave game' }).click();

    // Uncertain outcome: the roster is gone and stays gone while nothing proves membership.
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.locator('.accordion-body .avatar').filter({ hasText: ownerInitials })).toHaveCount(0);
    await expect(page.locator('.accordion-body .avatar')).toHaveCount(0);
    // The server did commit it.
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('withdrawn');
});

// ---- Review-round regressions (Argus M3, M4) ----
//   BACK-09-001  AC-07 a second tab of the same account loses the roster once the first tab leaves (M3)
//   BACK-10-001  AC-09/AC-10 a refused departure plus a failed reload never offers Join (M4)

test('BACK-09-001: leaving in one tab hides the participant roster in another open tab of the same account (M3)', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);
    await approve(request, f, joinId);
    const ownerInitials = f.owner.fullName.trim().split(/\s+/).slice(0, 2).map(w => w[0].toUpperCase()).join('');

    // Two tabs of one browser context: the same account, one shared origin.
    await logIn(page, f.member);
    const second = await page.context().newPage();
    await logIn(second, f.member);

    // Tab two opens the booking and has the roster (and so a cached copy) on screen.
    await openBookingDay(second);
    await second.locator('.slot-grid').getByRole('button', { name: /^10AM/ }).click();
    const rosterAvatars = second.locator('.accordion-body .avatar');
    await expect(rosterAvatars.filter({ hasText: ownerInitials }).first()).toBeVisible();

    // Tab one leaves the game.
    page.once('dialog', dialog => dialog.accept());
    const patched = page.waitForResponse(r => r.url().endsWith(`/join-requests/${joinId}/withdraw`));
    await page.locator('.card').filter({ hasText: f.court.name }).getByRole('button', { name: 'Leave game' }).first().click();
    expect((await patched).status()).toBe(200);

    // Returning to tab two: the roster must go, whether the tab is told directly or
    // revalidates when it becomes visible again. Fire the visibility signal too, since a
    // test browser may not raise it on bringToFront().
    await second.bringToFront();
    await second.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(rosterAvatars).toHaveCount(0);
    await expect(second.getByText(f.owner.fullName)).toHaveCount(0);

    // Reopening the slot must not bring a cached roster back.
    const slot = second.locator('.slot-grid').getByRole('button', { name: /^10AM/ });
    if (await slot.count()) await slot.first().click();
    await expect(rosterAvatars).toHaveCount(0);
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('withdrawn');
});

test('BACK-10-001: a departure refused after the deadline, with a failed reload, never offers Join (M4)', async ({ page, request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);
    await approve(request, f, joinId);

    await logIn(page, f.member);
    await openBookingDay(page); // the slot is on screen, so its state can be watched
    const joinButtons = page.getByRole('button', { name: /Join \(Pasalo\)/ });
    await expect(joinButtons).toHaveCount(0);

    // The server refuses (start time passed) and every availability reload fails after that.
    await page.route(`**/join-requests/${joinId}/withdraw`, route => route.fulfill({
        status: 409, contentType: 'application/json',
        body: JSON.stringify({ error: 'This booking has already started, so you can no longer back out' }),
    }));
    await page.route('**/availability**', route => route.abort());

    page.once('dialog', dialog => dialog.accept());
    const card = myRequests(page).locator('.card').first();
    await card.getByRole('button', { name: 'Leave game' }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'already started' })).toBeVisible();
    // Membership is unconfirmed: no Join in the grid, and no roster names either.
    await expect(joinButtons).toHaveCount(0);
    await expect(page.locator('.accordion-body .avatar')).toHaveCount(0);
    // The player is still an approved member on the server.
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('approved');

    // Even when the reload keeps failing, a later visibility check must not invent eligibility.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(joinButtons).toHaveCount(0);
});

test('BACK-08-001: an owner decision made on an older view of a re-requested row is refused with 409 (ARG-02)', async ({ request }) => {
    const f = await arrange(request);
    const joinId = await join(request, f, f.member);
    const seen = (await incoming(request, f.owner)).find(r => r.id === joinId) as { id: string; requested_at: string } | undefined;
    expect(seen?.requested_at, 'the owner list carries requested_at').toBeTruthy();

    // The player backs out and asks again: same row, new request.
    expect((await call(request, `/bookings/join-requests/${joinId}/withdraw`, f.member, 'PATCH')).status()).toBe(200);
    expect((await call(request, `/bookings/${f.bookingId}/join`, f.member, 'POST')).status()).toBe(201);

    // The delayed decision from the old view (a rejection) must not touch the new request.
    const stale = await call(request, `/bookings/join-requests/${joinId}`, f.owner, 'PATCH', { approve: false, requestedAt: seen!.requested_at });
    expect(stale.status()).toBe(409);
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('pending');

    // A malformed value is a 400; a decision on the current view works.
    const current = (await incoming(request, f.owner)).find(r => r.id === joinId) as { requested_at: string };
    expect((await call(request, `/bookings/join-requests/${joinId}`, f.owner, 'PATCH', { approve: true, requestedAt: 'not-a-date' })).status()).toBe(400);
    expect((await call(request, `/bookings/join-requests/${joinId}`, f.owner, 'PATCH', { approve: true, requestedAt: current.requested_at })).status()).toBe(200);
    expect((await outgoing(request, f.member)).find(r => r.id === joinId)?.status).toBe('approved');
});
