import { test, expect } from '../fixtures/base';
import { APIRequestContext, Page } from '@playwright/test';
import { randomUUID } from 'crypto';
import { LoginPage } from '../pages/LoginPage';
import { PlayerDashboardPage } from '../pages/PlayerDashboardPage';

// PR-136 (FR-14 city search, FR-07 roster visibility): players may search and book in any city; the
// profile location is only their HOME city and default search. These UI checks
// run against the real Docker API. Every city name is unique to its test, so
// the run never depends on (or collides with) other courts in the database.
// Each test owns its accounts, with password-confirmed teardown even when an
// assertion fails (admin deletion removes the courts and bookings with them).
const apiBase = 'http://localhost:4000/api';
const password = 'Disposable-browser-password-42';
type Account = { token: string; email: string; fullName: string; user: { id: string; location: string } };
let accounts: Account[];

const tag = () => randomUUID().slice(0, 8);

async function call(request: APIRequestContext, path: string, actor: Account, method = 'GET', data?: object) {
    return request.fetch(`${apiBase}${path}`, { method, data, headers: { Authorization: `Bearer ${actor.token}` } });
}

async function register(request: APIRequestContext, role: 'admin' | 'player', location: string, label: string): Promise<Account> {
    const email = `city-ui-${randomUUID()}@example.com`;
    const fullName = `City ${label} ${tag()}`;
    const response = await request.post(`${apiBase}/auth/register`, { data: { fullName, email, password, role, location } });
    expect(response.status()).toBe(201);
    const account = { ...await response.json(), email, fullName };
    accounts.push(account);
    return account;
}

async function createCourt(request: APIRequestContext, admin: Account, location: string, name = `Court ${tag()}`) {
    const response = await call(request, '/courts', admin, 'POST', {
        name, location, address: 'Disposable test court', hourlyRatePhp: 300, approvalType: 'auto',
    });
    expect(response.status()).toBe(201);
    return (await response.json()).court as { id: string; name: string; location: string };
}

// Match the app's local-calendar date, not UTC's potentially different day.
function today() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

async function logIn(page: Page, account: Account) {
    const login = new LoginPage(page);
    await login.goto();
    await login.login(account.email, password);
    await expect(new PlayerDashboardPage(page).findCourtHeading).toBeVisible();
}

const courtCard = (page: Page, name: string) =>
    page.locator('.motif-card').filter({ has: page.getByRole('heading', { name, exact: true }) });

test.beforeEach(() => { accounts = []; });
test.afterEach(async ({ request }) => {
    // Sequential deletes avoid running several overlapping admin cascades.
    const failures: number[] = [];
    for (const account of accounts.reverse()) {
        const response = await call(request, '/auth/me', account, 'DELETE', { password });
        if (response.status() !== 200) failures.push(response.status());
    }
    expect(failures, 'every disposable account must be removed').toEqual([]);
});

test('CITY-01-001: dashboard opens on the saved home city and "Use home city" returns to it', async ({ page, request }) => {
    const home = `Home-${tag()}`, away = `Away-${tag()}`;
    const admin = await register(request, 'admin', home, 'admin');
    const player = await register(request, 'player', home, 'player');
    const homeCourt = await createCourt(request, admin, home);
    const awayCourt = await createCourt(request, admin, away);

    await logIn(page, player);
    const city = page.getByLabel('City');
    await expect(city).toHaveValue(home);
    await expect(courtCard(page, homeCourt.name)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use home city' })).toBeDisabled();

    await city.selectOption(away);
    await expect(courtCard(page, awayCourt.name)).toBeVisible();
    await expect(courtCard(page, homeCourt.name)).toHaveCount(0);

    await page.getByRole('button', { name: 'Use home city' }).click();
    await expect(city).toHaveValue(home);
    await expect(courtCard(page, homeCourt.name)).toBeVisible();
    await expect(courtCard(page, awayCourt.name)).toHaveCount(0);
});

test('CITY-02-001: a home city with no courts stays selected with an empty state', async ({ page, request }) => {
    const home = `Empty-${tag()}`, other = `Other-${tag()}`;
    const admin = await register(request, 'admin', other, 'admin');
    const player = await register(request, 'player', home, 'player');
    const court = await createCourt(request, admin, other);

    await logIn(page, player);
    const city = page.getByLabel('City');
    await expect(city).toHaveValue(home); // selected although the server lists no courts there
    await expect(page.getByText(`No courts in ${home} yet.`)).toBeVisible();
    await expect(city.locator('option', { hasText: home })).toHaveCount(1);

    await city.selectOption(other);
    await expect(courtCard(page, court.name)).toBeVisible();
    await expect(page.getByText(`No courts in ${home} yet.`)).toHaveCount(0);
});

test('CITY-03-001: city options are listed once, sorted, whatever the stored case or spaces', async ({ page, request }) => {
    const base = tag();
    const admin = await register(request, 'admin', 'Anywhere', 'admin');
    const player = await register(request, 'player', `Dup-${base}`, 'player');
    await createCourt(request, admin, `Dup-${base}`);
    await createCourt(request, admin, `  dup-${base.toUpperCase()}  `);
    await createCourt(request, admin, `Dup-${base}`);
    // A second city that only the server's list can supply. The picker shows the
    // home city (Dup-...) at once, before the list arrives, so without waiting
    // for this option the checks below could run on that placeholder alone.
    await createCourt(request, admin, `Zulu-${base}`);

    await logIn(page, player);
    const options = page.getByLabel('City').locator('option');
    await expect(options.filter({ hasText: `Zulu-${base}` })).toHaveCount(1);
    await expect(options.filter({ hasText: new RegExp(`^\\s*dup-${base}\\s*$`, 'i') })).toHaveCount(1);
    const labels = (await options.allTextContents()).map(text => text.trim());
    expect(new Set(labels.map(label => label.toLowerCase())).size, 'no duplicates').toBe(labels.length);
    expect(labels, 'alphabetical').toEqual([...labels].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })));
});

test('CITY-04-001: a player books outside the home city; the profile location is unchanged', async ({ page, request }) => {
    const home = `Home-${tag()}`, away = `Away-${tag()}`;
    const admin = await register(request, 'admin', away, 'admin');
    const player = await register(request, 'player', home, 'player');
    const court = await createCourt(request, admin, away);

    await logIn(page, player);
    await page.getByLabel('City').selectOption(away);
    await courtCard(page, court.name).getByRole('button', { name: 'Book', exact: true }).click();
    // The destination is stated before any slot is confirmed.
    await expect(page.getByText(`Booking at ${court.name} in ${away} (not your home city, ${home})`)).toBeVisible();

    const posted = page.waitForResponse(r => r.url() === `${apiBase}/bookings` && r.request().method() === 'POST');
    await page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Book$/ }).click();
    expect((await posted).status()).toBe(201);

    const mine = await (await call(request, '/bookings/mine', player)).json();
    expect(mine.bookings.map((b: { court_id: string }) => b.court_id)).toContain(court.id);
    const me = await (await call(request, '/auth/me', player)).json();
    expect(me.user.location).toBe(home);

    // After a reload the dashboard still defaults to the home city.
    await page.reload();
    await expect(page.getByLabel('City')).toHaveValue(home);
});

test('CITY-03-003: every home-city reference uses the picker spelling when the profile is mixed-case', async ({ page, request }) => {
    // Profile says "mIXED-x"; the courts (and so the picker) say "Mixed-x" (FR-14).
    const id = tag();
    const canonical = `Mixed-${id}`, away = `Away-${tag()}`;
    const admin = await register(request, 'admin', away, 'admin');
    const player = await register(request, 'player', `mIXED-${id}`, 'player');
    await createCourt(request, admin, canonical);
    const court = await createCourt(request, admin, away);

    await logIn(page, player);
    await expect(page.getByLabel('City')).toHaveValue(canonical);
    await page.getByLabel('City').selectOption(away);
    await courtCard(page, court.name).getByRole('button', { name: 'Book', exact: true }).click();
    // Heading and button tooltip both show the canonical spelling, never the raw profile text.
    await expect(page.getByText(`Booking at ${court.name} in ${away} (not your home city, ${canonical})`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use home city' })).toHaveAttribute('title', `Back to ${canonical}`);
    // exact: true makes the match case-sensitive; by default getByText ignores
    // case and would find the canonical "Mixed-..." label, so this could never pass.
    await expect(page.getByText(`mIXED-${id}`, { exact: true })).toHaveCount(0);
});

test('CITY-05-001: changing city clears the selected court, availability and expanded slot', async ({ page, request }) => {
    const home = `Home-${tag()}`, away = `Away-${tag()}`;
    const admin = await register(request, 'admin', home, 'admin');
    const player = await register(request, 'player', home, 'player');
    const court = await createCourt(request, admin, home);
    await createCourt(request, admin, away);
    // The player's own approved booking gives the dashboard a slot to expand.
    expect((await call(request, '/bookings', player, 'POST', { courtId: court.id, bookingDate: today(), startHour: 9 })).status()).toBe(201);

    await logIn(page, player);
    await courtCard(page, court.name).getByRole('button', { name: 'Book', exact: true }).click();
    await expect(page.getByText(`Booking at ${court.name} in ${home}`)).toBeVisible();
    await expect(page.locator('.slot-grid .slot-button')).toHaveCount(24);
    await page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Booked/ }).click();
    await expect(page.locator('.accordion-body')).toBeVisible();

    await page.getByLabel('City').selectOption(away);
    await expect(page.getByText(/^Booking at /)).toHaveCount(0);
    await expect(page.locator('.slot-grid')).toHaveCount(0);
    await expect(page.locator('.accordion-body')).toHaveCount(0);

    // Going home does not bring the old selection back.
    await page.getByRole('button', { name: 'Use home city' }).click();
    await expect(courtCard(page, court.name)).toBeVisible();
    await expect(page.getByText(/^Booking at /)).toHaveCount(0);
    await expect(page.locator('.slot-grid')).toHaveCount(0);
});

test('CITY-06-001: a delayed answer for another city never replaces the current results (A to B to A)', async ({ page, request }) => {
    const a = `Alpha-${tag()}`, b = `Bravo-${tag()}`;
    const admin = await register(request, 'admin', a, 'admin');
    const player = await register(request, 'player', a, 'player');
    const courtA = await createCourt(request, admin, a);
    const courtB = await createCourt(request, admin, b);

    // Hold back ONLY the reply for city B until the test releases it.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let held = 0;
    await page.route(url => url.pathname === '/api/courts' && url.searchParams.get('location') === b, async route => {
        held++;
        await gate;
        await route.continue();
    });

    await logIn(page, player);
    await expect(courtCard(page, courtA.name)).toBeVisible();
    await page.getByLabel('City').selectOption(b);   // A -> B: B's reply is held
    await expect.poll(() => held).toBeGreaterThan(0);
    await page.getByLabel('City').selectOption(a);   // B -> A: answered at once
    await expect(courtCard(page, courtA.name)).toBeVisible();

    const answered = page.waitForResponse(r => new URL(r.url()).searchParams.get('location') === b);
    release();                                       // B's reply finally arrives
    await answered;
    await expect(page.getByLabel('City')).toHaveValue(a);
    await expect(courtCard(page, courtA.name)).toBeVisible();
    await expect(courtCard(page, courtB.name)).toHaveCount(0);
});

test('CITY-06-002: a delayed availability answer for a previous city is ignored', async ({ page, request }) => {
    const a = `Alpha-${tag()}`, b = `Bravo-${tag()}`;
    const admin = await register(request, 'admin', a, 'admin');
    const player = await register(request, 'player', a, 'player');
    const courtA = await createCourt(request, admin, a);
    await createCourt(request, admin, b);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let held = 0;
    await page.route(`**/api/courts/${courtA.id}/availability*`, async route => {
        held++;
        await gate;
        await route.continue();
    });

    await logIn(page, player);
    await courtCard(page, courtA.name).getByRole('button', { name: 'Book', exact: true }).click();
    await expect.poll(() => held).toBeGreaterThan(0);           // A's availability is in flight
    await page.getByLabel('City').selectOption(b);   // the player moves on to B

    const answered = page.waitForResponse(r => r.url().includes(`/courts/${courtA.id}/availability`));
    release();
    await answered;
    await expect(page.locator('.slot-grid')).toHaveCount(0);
    await expect(page.getByText(/^Booking at /)).toHaveCount(0);
});

test('CITY-03-002: court cards and the booking heading spell a city one way, whatever the stored case or spaces', async ({ page, request }) => {
    const base = tag();
    const city = `Spell-${base}`;
    const admin = await register(request, 'admin', 'Anywhere', 'admin');
    const player = await register(request, 'player', city, 'player');
    const plain = await createCourt(request, admin, city);
    const padded = await createCourt(request, admin, `  ${city.toUpperCase()}  `);
    // A second city so the picker's list comes from the server before we read it.
    await createCourt(request, admin, `Zulu-${base}`);

    await logIn(page, player);
    const options = page.getByLabel('City').locator('option');
    const cityOption = options.filter({ hasText: new RegExp(`^\\s*${city}\\s*$`, 'i') });
    await expect(options.filter({ hasText: `Zulu-${base}` })).toHaveCount(1);
    await expect(cityOption).toHaveCount(1);
    // The spelling the picker offers is the one every card and heading must use.
    const spelling = (await cityOption.first().textContent())!.trim();
    await page.getByLabel('City').selectOption({ label: spelling });

    for (const court of [plain, padded]) {
        await expect(courtCard(page, court.name)).toBeVisible();
        await expect(courtCard(page, court.name).locator('.label-tag').first()).toHaveText(spelling);
    }
    await courtCard(page, padded.name).getByRole('button', { name: 'Book', exact: true }).click();
    await expect(page.getByText(`Booking at ${padded.name} in ${spelling}`, { exact: true })).toBeVisible();
});

test('CITY-06-003: a delayed booking answer never restores the previous court\'s availability', async ({ page, request }) => {
    const a = `Alpha-${tag()}`, b = `Bravo-${tag()}`;
    const admin = await register(request, 'admin', a, 'admin');
    const player = await register(request, 'player', a, 'player');
    const courtA = await createCourt(request, admin, a);
    const courtB = await createCourt(request, admin, b);

    // Hold back the booking POST for court A until the test releases it.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let held = 0;
    await page.route(url => url.pathname === '/api/bookings', async (route, req) => {
        if (req.method() !== 'POST') return route.continue();
        held++;
        await gate;
        await route.continue();
    });
    let availabilityOfA = 0;
    page.on('request', req => { if (req.url().includes(`/courts/${courtA.id}/availability`)) availabilityOfA++; });

    await logIn(page, player);
    await courtCard(page, courtA.name).getByRole('button', { name: 'Book', exact: true }).click();
    await expect(page.locator('.slot-grid .slot-button')).toHaveCount(24);
    await page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Book$/ }).click();
    await expect.poll(() => held).toBeGreaterThan(0);          // A's booking is in flight

    // Meanwhile the player moves to city B and opens court B.
    await page.getByLabel('City').selectOption(b);
    await courtCard(page, courtB.name).getByRole('button', { name: 'Book', exact: true }).click();
    await expect(page.getByText(`Booking at ${courtB.name} in ${b}`)).toBeVisible();
    await expect(page.locator('.slot-grid .slot-button')).toHaveCount(24);
    const before = availabilityOfA;

    const answered = page.waitForResponse(r => r.url() === `${apiBase}/bookings` && r.request().method() === 'POST');
    release();                                       // A's booking now completes
    expect((await answered).status()).toBe(201);

    // The booking really exists on court A ...
    await expect.poll(async () => (await (await call(request, '/bookings/mine', player)).json())
        .bookings.map((x: { court_id: string }) => x.court_id)).toContain(courtA.id);
    // ... but court B's slots stay B's: 9AM is still free, and A's availability was not reloaded.
    await expect(page.getByText(`Booking at ${courtB.name} in ${b}`)).toBeVisible();
    await expect(page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Book$/ })).toBeVisible();
    expect(availabilityOfA, 'no availability reload for the previous court').toBe(before);
});

test('CITY-07-001: an unrelated player sees only the head count, never names or photos', async ({ page, request }) => {
    const home = `Home-${tag()}`, away = `Away-${tag()}`;
    const admin = await register(request, 'admin', away, 'admin');
    const owner = await register(request, 'player', away, 'owner');
    const member = await register(request, 'player', away, 'member');
    const pending = await register(request, 'player', away, 'pending');
    const outsider = await register(request, 'player', home, 'outsider');
    const court = await createCourt(request, admin, away);
    const date = today();

    const booking = (await (await call(request, '/bookings', owner, 'POST', { courtId: court.id, bookingDate: date, startHour: 9 })).json()).booking;
    const joinId = (await (await call(request, `/bookings/${booking.id}/join`, member, 'POST')).json()).joinRequest.id;
    expect((await call(request, `/bookings/join-requests/${joinId}`, owner, 'PATCH', { approve: true })).status()).toBe(200);
    expect((await call(request, `/bookings/${booking.id}/join`, pending, 'POST')).status()).toBe(201); // stays pending

    await logIn(page, outsider);
    await page.getByLabel('City').selectOption(away);
    const availability = page.waitForResponse(r => r.url().includes(`/courts/${court.id}/availability`));
    await courtCard(page, court.name).getByRole('button', { name: 'Book', exact: true }).click();
    const body = await (await availability).json();

    // Server side: the response itself carries nothing that identifies anyone.
    const slot = body.slots[9];
    expect(slot.playerCount).toBe(2); // owner + approved member; the pending request is not counted
    expect(slot).not.toHaveProperty('players');
    expect(slot).not.toHaveProperty('ownerName');
    expect(slot).not.toHaveProperty('ownerPhotoUrl');
    expect(JSON.stringify(body)).not.toContain(owner.fullName);
    expect(JSON.stringify(body)).not.toContain(member.fullName);

    // Browser side: the count is shown, the names are not.
    const slotButton = page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Join \(Pasalo\)\s*2\/8$/ });
    await expect(slotButton).toBeVisible();
    const joined = page.waitForResponse(r => r.url() === `${apiBase}/bookings/${booking.id}/join` && r.request().method() === 'POST');
    await slotButton.click(); // Pasalo: asking to join must still work cross-city
    expect((await joined).status()).toBe(201);
    await page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Requested/ }).click();
    await expect(page.locator('.accordion-body')).toContainText('awaiting approval from the booking owner');
    // No roster panel for an outsider: no avatars (initials or photos) at all.
    await expect(page.locator('.accordion-body .avatar')).toHaveCount(0);
    await expect(page.getByText(owner.fullName)).toHaveCount(0);
    await expect(page.getByText(member.fullName)).toHaveCount(0);
});

test('CITY-07-002: the booking owner still sees the roster', async ({ page, request }) => {
    const away = `Away-${tag()}`;
    const admin = await register(request, 'admin', away, 'admin');
    const owner = await register(request, 'player', away, 'owner');
    const court = await createCourt(request, admin, away);
    expect((await call(request, '/bookings', owner, 'POST', { courtId: court.id, bookingDate: today(), startHour: 9 })).status()).toBe(201);

    await logIn(page, owner);
    const availability = page.waitForResponse(r => r.url().includes(`/courts/${court.id}/availability`));
    await courtCard(page, court.name).getByRole('button', { name: 'Book', exact: true }).click();
    // Server side: the owner's response still carries the roster identity.
    const slot = (await (await availability).json()).slots[9];
    expect(slot.ownerName).toBe(owner.fullName);
    expect(slot.playerCount).toBe(1);

    const slotButton = page.locator('.slot-grid').getByRole('button', { name: /^9AM\s+Booked\s*1\/8$/ });
    await expect(slotButton).toBeVisible();
    await slotButton.click();
    // Browser side: Avatar draws initials (or a photo), never the full name as
    // text, so the roster is the "1/8 players" line plus one filled avatar.
    const roster = page.locator('.accordion-body');
    await expect(roster.getByText('1/8 players')).toBeVisible();
    await expect(roster.locator('.avatar')).toHaveCount(1);
});

test('CITY-08-001: switching accounts never shows the previous account\'s city or courts', async ({ page, request }) => {
    const first = `First-${tag()}`, second = `Second-${tag()}`;
    const admin = await register(request, 'admin', first, 'admin');
    const playerOne = await register(request, 'player', first, 'one');
    const playerTwo = await register(request, 'player', second, 'two');
    const firstCourt = await createCourt(request, admin, first);

    await logIn(page, playerOne);
    await expect(page.getByLabel('City')).toHaveValue(first);
    await courtCard(page, firstCourt.name).getByRole('button', { name: 'Book', exact: true }).click();
    await expect(page.getByText(`Booking at ${firstCourt.name} in ${first}`)).toBeVisible();

    await new PlayerDashboardPage(page).navBar.logout(playerOne.fullName);
    await logIn(page, playerTwo);
    await expect(page.getByLabel('City')).toHaveValue(second);
    await expect(courtCard(page, firstCourt.name)).toHaveCount(0);
    await expect(page.getByText(/^Booking at /)).toHaveCount(0);
    await expect(page.getByText(`No courts in ${second} yet.`)).toBeVisible();
});
