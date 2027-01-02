import { test, expect } from '../fixtures/base';
import { APIRequestContext, Page } from '@playwright/test';
import { randomUUID } from 'crypto';
import { LoginPage } from '../pages/LoginPage';
import { PlayerDashboardPage } from '../pages/PlayerDashboardPage';

// PR-21 (BR-07, FR-05, FR-18, UC-07): a player shops at one court.
//
//   SHOP-01-001  reachable from the court; only its items; out of stock cannot be added
//   SHOP-02-001  quantities, running total, confirmation step, total equals the server's
//   SHOP-03-001  a lost reply: trying again, also after a reload, keeps one order
//   SHOP-04-001  stock sold meanwhile is reported, and the order is refused or corrected
//   SHOP-05-001  the cart survives a reload and is separate per court and player
//   SHOP-11-001  two tabs confirming the same cart at once create one order
//   SHOP-12-001  a cart the browser cannot save is not ordered
//   SHOP-13-001  "Start over" in one tab stops "Try again" in the other
//   SHOP-17-001  a cancellation with a lost reply is reported as unconfirmed
//   SHOP-16-001  a button pressed on an outdated page applies to the current cart
//   SHOP-15-001  a reply cut off halfway keeps the order key, like a lost reply
//   SHOP-14-001  a cart changed in another tab is fitted to current stock
// PR-22 (BR-07, FR-19, UC-08): the player's order history.
//   SHOP-06-001  empty state; own orders only, newest first, with the price paid and status
//   SHOP-07-001  a failed load says so and can be retried
// PR-23 (BR-07, FR-20, UC-09): the admin's order fulfilment view.
//   SHOP-08-001  only this court's orders; filter; mark picked up
//   SHOP-09-001  cancelling asks first, returns the stock and shows in My orders
//   SHOP-10-001  an order changed elsewhere is refused, explained and refreshed
//
// Every test owns its accounts and deletes them in afterEach (the admin last, which
// removes the courts, items and orders with it).
const apiBase = 'http://localhost:4000/api';
const password = 'Disposable-browser-password-42';
type Account = { token: string; email: string; user: { id: string } };
type Item = { id: string; name: string };
type Court = { id: string; name: string };
let accounts: Account[];

const tag = () => randomUUID().slice(0, 8);

async function call(request: APIRequestContext, path: string, actor: Account | null, method = 'GET', data?: object, headers = {}) {
    return request.fetch(`${apiBase}${path}`, {
        method, data, headers: { ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}), ...headers },
    });
}

async function register(request: APIRequestContext, role: 'admin' | 'player', location: string): Promise<Account> {
    const email = `shop-${randomUUID()}@example.com`;
    const response = await request.post(`${apiBase}/auth/register`, { data: { fullName: `Shop ${role}`, email, password, role, location } });
    expect(response.status()).toBe(201);
    const account = { ...await response.json(), email };
    accounts.push(account);
    return account;
}

async function makeCourt(request: APIRequestContext, admin: Account, location: string): Promise<Court> {
    const response = await call(request, '/courts', admin, 'POST', {
        name: `Court ${tag()}`, location, address: 'Disposable test court', hourlyRatePhp: 300, approvalType: 'auto',
    });
    expect(response.status()).toBe(201);
    return (await response.json()).court;
}

async function makeItem(request: APIRequestContext, admin: Account, court: Court, label: string, quantity: number, pricePhp: number): Promise<Item> {
    const response = await call(request, `/courts/${court.id}/items`, admin, 'POST', { name: `${label} ${tag()}`, details: `${label} details`, quantity, pricePhp });
    expect(response.status()).toBe(201);
    return (await response.json()).item;
}

async function arrange(request: APIRequestContext) {
    const location = `Shop-${tag()}`;
    const admin = await register(request, 'admin', location);
    const player = await register(request, 'player', location);
    const court = await makeCourt(request, admin, location);
    return { location, admin, player, court };
}

async function logIn(page: Page, account: Account) {
    const login = new LoginPage(page);
    await login.goto();
    await login.login(account.email, password);
    await expect(new PlayerDashboardPage(page).findCourtHeading).toBeVisible();
}

async function openShop(page: Page, court: Court) {
    await page.goto(`/player/courts/${court.id}/shop`);
    await expect(page.getByRole('heading', { name: `${court.name} shop` })).toBeVisible();
}

const cart = (page: Page) => page.getByRole('region', { name: 'Cart' });
const add = (page: Page, item: Item) => page.getByRole('button', { name: `Add ${item.name} to cart` });
const inCart = (page: Page, item: Item) => page.getByLabel(`${item.name} in cart`, { exact: true });

async function orders(request: APIRequestContext, player: Account) {
    return (await (await call(request, '/orders/mine', player)).json()).orders as { total_php: string; order_items: { quantity: number }[] }[];
}

async function stock(request: APIRequestContext, player: Account, court: Court, item: Item) {
    const { items } = await (await call(request, `/courts/${court.id}/items`, player)).json();
    return items.find((i: Item) => i.id === item.id).quantity as number;
}

test.beforeEach(({}, testInfo) => {
    accounts = [];
    testInfo.annotations.push({ type: 'requirement', description: 'PR-21 Player shop page' });
});

test.afterEach(async ({ request }) => {
    const failures: number[] = [];
    for (const account of accounts.reverse()) {
        const response = await call(request, '/auth/me', account, 'DELETE', { password });
        if (response.status() !== 200) failures.push(response.status());
    }
    expect(failures, 'every disposable account must be removed').toEqual([]);
});

test('SHOP-01-001: a court links to its own shop, and out-of-stock items cannot be added', async ({ page, request }) => {
    const { location, admin, player, court } = await arrange(request);
    const other = await makeCourt(request, admin, location);
    const ball = await makeItem(request, admin, court, 'Ball', 3, 99.5);
    const cap = await makeItem(request, admin, court, 'Cap', 0, 250);
    const elsewhere = await makeItem(request, admin, other, 'Towel', 5, 80);

    await logIn(page, player);
    await page.getByRole('link', { name: `Shop at ${court.name}` }).click();
    await expect(page.getByRole('heading', { name: `${court.name} shop` })).toBeVisible();

    const ballCard = page.getByRole('listitem').filter({ hasText: ball.name });
    await expect(ballCard).toContainText('Ball details');
    await expect(ballCard).toContainText('₱99.50 · 3 left');
    await expect(page.getByText(elsewhere.name)).toHaveCount(0);
    await expect(page.getByRole('listitem').filter({ hasText: cap.name })).toContainText('Out of stock');
    await expect(add(page, cap)).toBeDisabled();
    await expect(cart(page).getByRole('button', { name: 'Review order' })).toBeDisabled();
});

test('SHOP-02-001: the player adjusts quantities, confirms, and the total equals the server total', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 3, 0.1);
    const paddle = await makeItem(request, admin, court, 'Paddle', 2, 1250.55);

    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    const more = page.getByRole('button', { name: `Add one more ${ball.name}` });
    await more.click();
    await more.click();
    await expect(inCart(page, ball)).toHaveText('3');
    await expect(more).toBeDisabled(); // never more than the stock
    await add(page, paddle).click();
    await page.getByRole('button', { name: `Remove one ${paddle.name}` }).click();
    await expect(cart(page)).toContainText('₱0.30');
    await add(page, paddle).click();
    await expect(cart(page)).toContainText('₱1250.85');

    // The confirmation step shows the full order; going back orders nothing.
    await cart(page).getByRole('button', { name: 'Review order' }).click();
    await expect(cart(page).getByRole('heading', { name: 'Confirm your order' })).toBeVisible();
    await expect(cart(page)).toContainText(`3 × ${ball.name}`);
    await expect(cart(page)).toContainText(`1 × ${paddle.name}`);
    await cart(page).getByRole('button', { name: 'Back to cart' }).click();
    expect(await orders(request, player)).toHaveLength(0);

    await cart(page).getByRole('button', { name: 'Review order' }).click();
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await expect(cart(page).getByRole('heading', { name: 'Order placed' })).toBeVisible();
    await expect(cart(page)).toContainText('₱1250.85');

    const placed = await orders(request, player);
    expect(placed).toHaveLength(1);
    expect(placed[0].total_php).toBe('1250.85');
    await expect(page.getByRole('listitem').filter({ hasText: ball.name })).toContainText('Out of stock');
    await cart(page).getByRole('button', { name: 'Continue shopping' }).click();
    await expect(cart(page)).toContainText('Your cart is empty.');
});

test('SHOP-03-001: when the reply is lost, trying again after a reload does not order twice', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);

    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    await cart(page).getByRole('button', { name: 'Review order' }).click();

    // The server creates the order, but its reply never reaches the page.
    const keys: string[] = [];
    await page.route('**/api/orders', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        const headers = route.request().headers();
        keys.push(headers['idempotency-key']);
        const response = await call(request, '/orders', player, 'POST', route.request().postDataJSON(), { 'Idempotency-Key': headers['idempotency-key'] });
        expect(response.status()).toBe(201);
        await route.abort();
    });
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await expect(cart(page).getByRole('heading', { name: 'We could not confirm your order' })).toBeVisible();
    expect(await orders(request, player)).toHaveLength(1);
    await page.unroute('**/api/orders');

    await page.reload();
    await expect(cart(page).getByRole('heading', { name: 'We could not confirm your order' })).toBeVisible();
    await expect(page.getByRole('button', { name: `Add one more ${ball.name}` })).toBeDisabled();
    const retry = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/orders'));
    await cart(page).getByRole('button', { name: 'Try again' }).click();
    expect((await retry).headers()['idempotency-key']).toBe(keys[0]);
    await expect(cart(page).getByRole('heading', { name: 'Order placed' })).toBeVisible();
    expect(await orders(request, player)).toHaveLength(1);
    expect(await stock(request, player, court, ball)).toBe(4);
});

test('SHOP-04-001: stock sold meanwhile is reported before and after confirming', async ({ page, request }) => {
    const { location, admin, player, court } = await arrange(request);
    const rival = await register(request, 'player', location);
    const ball = await makeItem(request, admin, court, 'Ball', 3, 100);
    const rivalBuys = async (quantity: number) => {
        const response = await call(request, '/orders', rival, 'POST', { courtId: court.id, items: [{ itemId: ball.id, quantity }] }, { 'Idempotency-Key': randomUUID() });
        expect(response.status()).toBe(201);
    };

    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    await page.getByRole('button', { name: `Add one more ${ball.name}` }).click();
    await page.getByRole('button', { name: `Add one more ${ball.name}` }).click();

    // Sold before the review: the cart is lowered and the player is told.
    await rivalBuys(1);
    await cart(page).getByRole('button', { name: 'Review order' }).click();
    await expect(cart(page)).toContainText(`Only 2 of ${ball.name} left`);
    await expect(cart(page)).toContainText('₱200.00');

    // Sold during the confirmation: the server refuses and nothing is ordered.
    await rivalBuys(2);
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByRole('alert')).toContainText(`Not enough stock of ${ball.name}`);
    await expect(cart(page)).toContainText(`${ball.name} is out of stock and was removed.`);
    await expect(cart(page)).toContainText('Your cart is empty.');
    expect(await orders(request, player)).toHaveLength(0);
});

test('SHOP-05-001: the cart survives a reload and is separate per court and per player', async ({ page, request }) => {
    const { location, admin, player, court } = await arrange(request);
    const other = await makeCourt(request, admin, location);
    const neighbour = await register(request, 'player', location);
    const ball = await makeItem(request, admin, court, 'Ball', 3, 100);
    await makeItem(request, admin, other, 'Towel', 3, 80);

    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    await page.reload();
    await expect(inCart(page, ball)).toHaveText('1');
    await openShop(page, other);
    await expect(cart(page)).toContainText('Your cart is empty.');

    // Same browser, another account: nobody sees someone else's cart.
    await page.evaluate(() => localStorage.removeItem('pickleRickToken'));
    await logIn(page, neighbour);
    await openShop(page, court);
    await expect(cart(page)).toContainText('Your cart is empty.');
});

test('SHOP-06-001: My orders shows own orders, newest first, with the price paid and the status', async ({ page, request }) => {
    const { location, admin, player, court } = await arrange(request);
    const rival = await register(request, 'player', location);
    const ball = await makeItem(request, admin, court, 'Ball', 9, 99.9);
    const order = async (who: Account, quantity: number) => {
        const response = await call(request, '/orders', who, 'POST', { courtId: court.id, items: [{ itemId: ball.id, quantity }] }, { 'Idempotency-Key': randomUUID() });
        expect(response.status()).toBe(201);
        return (await response.json()).order.id as string;
    };

    await logIn(page, player);
    await page.getByRole('link', { name: 'My orders' }).click();
    await expect(page.getByText('No orders yet.')).toBeVisible();

    const first = await order(player, 1);
    await order(player, 2);
    await order(rival, 4);
    // A later price change must not rewrite what was paid.
    expect((await call(request, `/courts/${court.id}/items/${ball.id}`, admin, 'PATCH', { pricePhp: 500 })).status()).toBe(200);
    expect((await call(request, `/orders/${first}/status`, admin, 'PATCH', { status: 'picked_up' })).status()).toBe(200);

    await page.getByRole('button', { name: 'Refresh' }).click();
    const cards = page.getByRole('list', { name: 'My orders' }).getByRole('listitem');
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0)).toContainText(court.name);
    await expect(cards.nth(0)).toContainText(`2 × ${ball.name}`);
    await expect(cards.nth(0)).toContainText('₱99.90 each');
    await expect(cards.nth(0)).toContainText('₱199.80');
    await expect(cards.nth(0)).toContainText('Placed');
    await expect(cards.nth(1)).toContainText('₱99.90');
    await expect(cards.nth(1)).toContainText('Picked up');
});

test('SHOP-07-001: when orders cannot be loaded, the player is told and can try again', async ({ page, request }) => {
    const { player } = await arrange(request);
    await logIn(page, player);
    await page.route('**/api/orders/mine', route => route.abort());
    await page.getByRole('link', { name: 'My orders' }).click();
    await expect(page.getByRole('alert')).toContainText("Couldn't load your orders");
    await page.unroute('**/api/orders/mine');
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('No orders yet.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
});

// Opens a second tab that never hears about changes made in the first one: the
// moment before the browser delivers its storage event, held open.
async function openDeafTab(page: Page, court: Court) {
    const tab = await page.context().newPage();
    await tab.addInitScript(() => window.addEventListener('storage', e => e.stopImmediatePropagation(), true));
    await openShop(tab, court);
    return tab;
}

test('SHOP-11-001: two tabs confirming the same cart at the same moment create one order', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    const second = await openDeafTab(page, court);
    for (const tab of [page, second]) await cart(tab).getByRole('button', { name: 'Review order' }).click();

    // Hold the first request until the second has been sent, so both are in flight.
    const keys: string[] = [];
    let bothSent = () => {};
    const gate = new Promise<void>(resolve => { bothSent = resolve; });
    await page.context().route('**/api/orders', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        keys.push(route.request().headers()['idempotency-key']);
        if (keys.length === 2) bothSent();
        await gate;
        await route.continue();
    });
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await cart(second).getByRole('button', { name: 'Place order' }).click();
    for (const tab of [page, second]) await expect(cart(tab).getByRole('heading', { name: 'Order placed' })).toBeVisible();

    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(await orders(request, player)).toHaveLength(1);
    expect(await stock(request, player, court, ball)).toBe(4);
});

test('SHOP-12-001: when the browser cannot save the cart, the order is not sent', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    await cart(page).getByRole('button', { name: 'Review order' }).click();
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByRole('alert')).toContainText('could not save the cart, so the order was not sent');
    // Nothing was sent, so the cart stays editable and no uncertain order is shown.
    await expect(cart(page).getByRole('button', { name: 'Review order' })).toBeEnabled();
    await expect(cart(page).getByRole('heading', { name: 'We could not confirm your order' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: `Add one more ${ball.name}` })).toBeEnabled();
    expect(await orders(request, player)).toHaveLength(0);
});

test('SHOP-15-001: a reply cut off halfway is not taken for a success, and a retry keeps one order', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    await cart(page).getByRole('button', { name: 'Review order' }).click();
    // The server commits the order; the page gets "201 Created" and half a body.
    await page.route('**/api/orders', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        const key = route.request().headers()['idempotency-key'];
        const response = await call(request, '/orders', player, 'POST', route.request().postDataJSON(), { 'Idempotency-Key': key });
        expect(response.status()).toBe(201);
        await route.fulfill({ status: 201, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: '{"order":{"id":' });
    });
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await expect(cart(page).getByRole('heading', { name: 'We could not confirm your order' })).toBeVisible();
    await page.unroute('**/api/orders');
    await page.reload();
    await cart(page).getByRole('button', { name: 'Try again' }).click();
    await expect(cart(page).getByRole('heading', { name: 'Order placed' })).toBeVisible();
    expect(await orders(request, player)).toHaveLength(1);
    expect(await stock(request, player, court, ball)).toBe(4);
});

test('SHOP-13-001: "Start over" in one tab stops "Try again" in another', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    await cart(page).getByRole('button', { name: 'Review order' }).click();
    await page.route('**/api/orders', route => (route.request().method() === 'POST' ? route.abort() : route.continue()));
    await cart(page).getByRole('button', { name: 'Place order' }).click();
    await expect(cart(page).getByRole('button', { name: 'Start over' })).toBeVisible();

    const second = await openDeafTab(page, court);
    await expect(cart(second).getByRole('button', { name: 'Try again' })).toBeVisible();
    page.once('dialog', dialog => dialog.accept());
    await cart(page).getByRole('button', { name: 'Start over' }).click();
    await expect(cart(page).getByRole('heading', { name: 'Your cart' })).toBeVisible();

    await cart(second).getByRole('button', { name: 'Try again' }).click();
    await expect(second.getByRole('alert')).toContainText('Your cart changed in another tab');
    expect(await orders(request, player)).toHaveLength(0);
});

test('SHOP-16-001: pressing minus on an outdated tab lowers the current quantity, never raises it', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await logIn(page, player);
    await openShop(page, court);
    await add(page, ball).click();
    for (let i = 0; i < 4; i++) await page.getByRole('button', { name: `Add one more ${ball.name}` }).click();
    const outdated = await openDeafTab(page, court);
    await expect(inCart(outdated, ball)).toHaveText('5');
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: `Remove one ${ball.name}` }).click();
    await expect(inCart(page, ball)).toHaveText('2');
    await outdated.getByRole('button', { name: `Remove one ${ball.name}` }).click();
    await expect(inCart(outdated, ball)).toHaveText('1');
    await expect(inCart(page, ball)).toHaveText('1');
});

test('SHOP-14-001: a cart changed in another tab is shown only as far as stock allows', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await logIn(page, player);
    await openShop(page, court); // still shows 5 left below
    expect((await call(request, `/courts/${court.id}/items/${ball.id}`, admin, 'PATCH', { quantity: 2 })).status()).toBe(200);
    const second = await page.context().newPage();
    await openShop(second, court);
    await expect(second.getByRole('listitem').filter({ hasText: ball.name })).toContainText('2 left');

    await add(page, ball).click();
    const more = page.getByRole('button', { name: `Add one more ${ball.name}` });
    await more.click();
    await expect(inCart(second, ball)).toHaveText('2');
    await more.click();
    // The second tab lowers the cart to the real stock, and the first tab follows.
    await expect(cart(second)).toContainText(`Only 2 of ${ball.name} left`);
    await expect(inCart(second, ball)).toHaveText('2');
    await expect(inCart(page, ball)).toHaveText('2');
});

// PR-23 helpers: the admin's Orders section on the court page.
const ordersSection = (page: Page) => page.getByRole('region', { name: 'Orders', exact: true });
const courtOrders = (page: Page) => page.getByRole('list', { name: 'Court orders' }).getByRole('listitem');

async function placeOrder(request: APIRequestContext, who: Account, court: Court, item: Item, quantity: number): Promise<string> {
    const response = await call(request, '/orders', who, 'POST', { courtId: court.id, items: [{ itemId: item.id, quantity }] }, { 'Idempotency-Key': randomUUID() });
    expect(response.status()).toBe(201);
    return (await response.json()).order.id;
}

async function openCourtOrders(page: Page, admin: Account, court: Court) {
    const login = new LoginPage(page);
    await login.goto();
    await login.login(admin.email, password);
    await expect(page).toHaveURL(/\/admin$/);
    await page.goto(`/admin/courts/${court.id}`);
    await expect(ordersSection(page).getByRole('heading', { name: 'Orders' })).toBeVisible();
}

test('SHOP-08-001: the admin sees only this court\'s orders, filters them and marks one picked up', async ({ page, request }) => {
    const { location, admin, player, court } = await arrange(request);
    const other = await makeCourt(request, admin, location);
    const ball = await makeItem(request, admin, court, 'Ball', 9, 99.9);
    const towel = await makeItem(request, admin, other, 'Towel', 9, 80);
    await placeOrder(request, player, court, ball, 2);
    await placeOrder(request, player, other, towel, 1);

    await openCourtOrders(page, admin, court);
    await expect(courtOrders(page)).toHaveCount(1);
    await expect(courtOrders(page)).toContainText('Shop player');
    await expect(courtOrders(page)).toContainText(`2 × ${ball.name}`);
    await expect(courtOrders(page)).toContainText('₱199.80');
    await courtOrders(page).getByRole('button', { name: 'Mark picked up' }).click();
    await expect(ordersSection(page)).toContainText('No orders are waiting for pickup.');

    await ordersSection(page).getByRole('button', { name: 'Picked up', exact: true }).click();
    await expect(courtOrders(page)).toHaveCount(1);
    await expect(courtOrders(page).getByRole('button')).toHaveCount(0); // final: nothing left to do
    await ordersSection(page).getByRole('button', { name: 'Cancelled', exact: true }).click();
    await expect(ordersSection(page)).toContainText('No cancelled orders.');
    expect(await stock(request, player, court, ball)).toBe(7);
});

test('SHOP-09-001: cancelling asks first, returns the stock, and the player sees it', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    await placeOrder(request, player, court, ball, 2);

    await openCourtOrders(page, admin, court);
    const cancel = courtOrders(page).getByRole('button', { name: 'Cancel order' });
    page.once('dialog', dialog => dialog.dismiss());
    await cancel.click();
    await expect(courtOrders(page)).toHaveCount(1);
    expect(await stock(request, player, court, ball)).toBe(3);

    page.once('dialog', dialog => {
        expect(dialog.message()).toContain('₱200.00');
        return dialog.accept();
    });
    await cancel.click();
    await expect(ordersSection(page)).toContainText('No orders are waiting for pickup.');
    await expect(page.getByText('₱100.00 · Qty 5')).toBeVisible(); // the inventory below follows
    expect(await stock(request, player, court, ball)).toBe(5);

    await page.evaluate(() => localStorage.removeItem('pickleRickToken'));
    await logIn(page, player);
    await page.getByRole('link', { name: 'My orders' }).click();
    await expect(page.getByRole('list', { name: 'My orders' }).getByRole('listitem')).toContainText('Cancelled');
});

test('SHOP-17-001: a cancellation whose reply is lost is not reported as "not updated"', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    const id = await placeOrder(request, player, court, ball, 2);

    await openCourtOrders(page, admin, court);
    await expect(courtOrders(page)).toHaveCount(1);
    // The server cancels the order, but the page never gets the answer.
    await page.route(`**/api/orders/${id}/status`, async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue();
        expect((await call(request, `/orders/${id}/status`, admin, 'PATCH', { status: 'cancelled' })).status()).toBe(200);
        await route.abort();
    });
    page.once('dialog', dialog => dialog.accept());
    await courtOrders(page).getByRole('button', { name: 'Cancel order' }).click();
    await expect(page.getByRole('alert')).toContainText('could not confirm the update');
    await expect(page.getByRole('alert')).not.toContainText('not updated');
    await expect(ordersSection(page)).toContainText('No orders are waiting for pickup.');
    expect(await stock(request, player, court, ball)).toBe(5);
});

test('SHOP-10-001: an order already picked up elsewhere cannot be cancelled from a stale page', async ({ page, request }) => {
    const { admin, player, court } = await arrange(request);
    const ball = await makeItem(request, admin, court, 'Ball', 5, 100);
    const id = await placeOrder(request, player, court, ball, 2);

    await openCourtOrders(page, admin, court);
    await expect(courtOrders(page)).toHaveCount(1);
    expect((await call(request, `/orders/${id}/status`, admin, 'PATCH', { status: 'picked_up' })).status()).toBe(200);
    page.once('dialog', dialog => dialog.accept());
    await courtOrders(page).getByRole('button', { name: 'Cancel order' }).click();
    await expect(page.getByRole('alert')).toContainText('Order is already picked up');
    await expect(ordersSection(page)).toContainText('No orders are waiting for pickup.');
    expect(await stock(request, player, court, ball)).toBe(3);
});
