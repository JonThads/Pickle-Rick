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
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, 0)}-${String(d.getDate()).padStart(2, 0)}`;
}

// Open the court card, then choose the booking day in the calendar popover
// (stepping to the next month when the day falls in it).
async function openBookingDay(page: Page) {
    await page.locator(.motif-card).getByRole(button, { name: Book, exact: true }).click();
    const day = bookingDay();
    await page.getByRole(button, { name: /^\d{4}-\d{2}-\d{2}$/ }).click();
    const dialog = page.getByRole(dialog, { name: Choose a date });
    const [, month, dd] = day.split(-).map(Number);
    if (month !== new Date().getMonth() + 1) await dialog.getByRole(button, { name: › }).click();
    const availability = page.waitForResponse(r => r.url().includes(/availability) && r.url().includes(`date=${day}`));
    await dialog.getByRole(button, { name: String(dd), exact: true }).click();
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
    await page.locator('.motif-card').getByRole('button', { name: 'Book', exact: true }).click();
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
    const availability = page.waitForResponse(r => r.url().includes(`/courts/${f.court.id}/availability`));
    await page.locator('.motif-card').getByRole('button', { name: 'Book', exact: true }).click();
    const slot = (await (await availability).json()).slots[START_HOUR];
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
