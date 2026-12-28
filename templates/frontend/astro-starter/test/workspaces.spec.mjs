import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';

const billing = process.env.WORKSPACE_TEST_BILLING === 'true';
const personal = { id: 'personal-1', name: 'Internal personal space', slug: 'personal-1' };
const team = { id: 'team-1', name: 'Team One', slug: 'team-one' };
async function mock(page, model, teams = [], legacy = false) {
  const requests = [];
  await page.route('**/auth/refresh', route => route.fulfill({ json: { accessToken: 'workspace-test', user: { id: 'user-1', name: 'Customer', email: 'customer@example.test', email_verified: true, is_active: true } } }));
  await page.route('**/api/admin/access', route => route.fulfill({ json: { allowed: false } }));
  await page.route('**/workspaces/bootstrap', route => {
    requests.push({ path: '/workspaces/bootstrap', method: route.request().method() });
    return route.fulfill({ status: legacy ? 404 : 200, json: legacy ? {} : { model, personalWorkspace: model === 'teams' ? null : personal, teams, billingSupported: billing } });
  });
  await page.route('**/organizations', route => {
    requests.push({ path: '/organizations', method: route.request().method() });
    if (route.request().method() === 'POST') {
      const created = { id: 'team-created', name: 'New Team', slug: 'new-team' };
      teams.push(created);
      return route.fulfill({ json: created });
    }
    return route.fulfill({ json: teams });
  });
  await page.route(/\/(organizations\/[^/]+\/billing\/|billing\/organizations\/)/, route => {
    const url = new URL(route.request().url()); requests.push({ path: url.pathname, method: route.request().method() });
    const id = url.pathname.startsWith('/organizations/') ? url.pathname.split('/')[2] : url.pathname.split('/')[3];
    if (url.pathname.endsWith('/configuration')) return route.fulfill({ json: { configured: true, plans: [{ priceId: 'price_pro', name: 'Pro', entitlements: {}, labels: {}, price: null }] } });
    if (url.pathname.endsWith('/checkout') || url.pathname.endsWith('/portal')) return route.fulfill({ json: { url: null, reason: 'Checkout requested' } });
    return route.fulfill({ json: { plan: id === personal.id ? 'Personal Free' : 'Team Free', status: 'active', seats: 1, currentPeriodEnd: null, cancelAtPeriodEnd: false } });
  });
  return requests;
}

test('authenticated lightweight Astro initializes its workspace without asking for an organization', async ({ page }) => {
  const requests = await mock(page, 'individual');
  await page.goto('/app/');
  await expect(page.getByRole('heading', { name: 'Tu base de producto' })).toBeVisible();
  await expect.poll(() => requests.some(r => r.path === '/workspaces/bootstrap' && r.method === 'POST')).toBe(true);
  expect(requests.filter(r => r.path === '/organizations')).toEqual([]);
});

test('the sign-in page opens the product without showing its form to someone with a session', async ({ page, baseURL }) => {
  await mock(page, 'individual');
  await page.context().addCookies([{ name: 'csrf_token', value: 'test', url: baseURL }]);
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  await page.route('**/auth/refresh', async (route) => { await answered; await route.fallback(); });
  await page.goto('/login/?next=/settings/');
  await expect(page.locator('input[name="password"]')).toBeHidden();
  answer();
  await expect(page).toHaveURL(/\/settings\/$/);
});

test('reloading keeps the position while the session is being restored', async ({ page }) => {
  await mock(page, 'individual');
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto('/app/');
  await expect(page.getByRole('heading', { name: 'Tu base de producto' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 300));
  await page.route('**/auth/refresh', async (route) => { await new Promise((resolve) => setTimeout(resolve, 500)); await route.fallback(); });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Tu base de producto' })).toBeVisible();
  await expect(page.locator('[data-loading]')).toHaveCount(0);
  expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(300);
});

test('billing keeps its loading outline in view until the data arrives', async ({ page }) => {
  test.skip(!billing, 'Requires the billing overlay');
  await mock(page, 'individual');
  await page.setViewportSize({ width: 390, height: 600 });
  const outline = () => page.evaluate(() => {
    const main = document.querySelector('.app-content');
    const style = getComputedStyle(main, '::after');
    return { drawn: style.content !== 'none' && style.position === 'sticky', tall: main.offsetHeight > 5000, visible: !document.querySelector('[data-protected-content]').hidden };
  });
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  await page.route(/\/(organizations\/[^/]+\/billing\/|billing\/organizations\/)/, async (route) => { await answered; await route.fallback().catch(() => {}); });
  await page.goto('/billing/');
  await expect.poll(outline).toEqual({ drawn: true, tall: false, visible: true });
  await page.reload();
  await expect.poll(outline).toEqual({ drawn: true, tall: true, visible: true });
  answer();
  await expect(page.locator('[data-loading]')).toHaveCount(0);
});

test('personal billing skips manual organization creation', async ({ page }) => {
  test.skip(!billing, 'Requires the billing overlay');
  const requests = await mock(page, 'individual');
  await page.goto('/billing/');
  await expect(page.getByRole('heading', { name: 'Plan actual: Personal Free' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Crea tu organización' })).toBeHidden();
  await expect(page.getByRole('combobox')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Crear un equipo', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Elegir este plan' }).click();
  await expect.poll(() => requests.some(r => r.path.includes('/personal-1/') && r.path.endsWith('/checkout'))).toBe(true);
  expect(requests.filter(r => r.path === '/organizations')).toEqual([]);
});

test('mixed can switch from personal billing to a separate team and create another team', async ({ page }) => {
  test.skip(!billing, 'Requires the billing overlay');
  await mock(page, 'mixed', [team]);
  await page.goto('/billing/');
  await expect(page.getByRole('heading', { name: 'Plan actual: Personal Free' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Espacio de facturación' }).selectOption(team.id);
  await expect(page.getByRole('heading', { name: 'Plan actual: Team Free' })).toBeVisible();
  await page.getByRole('button', { name: 'Crear un equipo', exact: true }).click();
  await page.getByRole('textbox', { name: 'Nombre de la organización' }).fill('New Team');
  await page.getByRole('button', { name: 'Crear organización', exact: true }).click();
  await expect(page.getByRole('combobox')).toHaveValue('team-created');
  await expect(page.getByRole('option', { name: 'Personal', exact: true })).toHaveCount(1);
});

test('legacy teams billing retains manual setup', async ({ page }) => {
  test.skip(!billing, 'Requires the billing overlay');
  await mock(page, 'teams', [], true);
  await page.goto('/billing/');
  await expect(page.getByRole('heading', { name: 'Crea tu organización' })).toBeVisible();
});

test('workspace proxy forwards POST and authentication without becoming a page', async ({ request }) => {
  let incoming;
  const server = createServer((req, res) => {
    incoming = { path: req.url, method: req.method, auth: req.headers.authorization, csrf: req.headers['x-csrf-token'] };
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
    res.end(JSON.stringify({ model: 'individual', personalWorkspace: personal, teams: [], billingSupported: billing }));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(Number(process.env.WORKSPACE_TEST_UPSTREAM_PORT), '127.0.0.1', resolve); });
  try {
    const response = await request.post('/workspaces/bootstrap', { headers: { authorization: 'Bearer workspace-test', 'x-csrf-token': 'test-csrf' } });
    expect(response.status()).toBe(200);
    expect((await response.json()).model).toBe('individual');
    expect(incoming).toEqual({ path: '/workspaces/bootstrap', method: 'POST', auth: 'Bearer workspace-test', csrf: 'test-csrf' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('visitor selects a public plan and confirms it in personal billing after login', async ({ page }) => {
  test.skip(!billing, 'Requires the billing overlay');
  let signedIn = false;
  let checkout = 0;
  const user = { id: 'user-1', name: 'Customer', email: 'customer@example.test', email_verified: true, is_active: true };
  await page.route('**/billing/plans', route => route.fulfill({ json: { plans: [{ priceId: 'price_pro', name: 'Pro', priceLabel: '29 €/mes', labels: ['API'] }] } }));
  await page.route('**/auth/refresh', route => route.fulfill(signedIn ? { json: { accessToken: 'workspace-test', user } } : { status: 401, json: {} }));
  await page.route('**/auth/register', route => route.fulfill({ status: 201, json: user }));
  await page.route('**/auth/login', route => { signedIn = true; return route.fulfill({ json: { accessToken: 'workspace-test', user } }); });
  await page.route('**/api/admin/access', route => route.fulfill({ json: { allowed: false } }));
  await page.route('**/workspaces/bootstrap', route => route.fulfill({ json: { model: 'individual', personalWorkspace: personal, teams: [], billingSupported: true } }));
  await page.route(/\/(organizations\/[^/]+\/billing\/|billing\/organizations\/)/, route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/checkout')) { checkout++; return route.fulfill({ json: { url: null } }); }
    if (path.endsWith('/configuration')) return route.fulfill({ json: { configured: true, plans: [{ priceId: 'price_pro', name: 'Pro', entitlements: {}, labels: {}, price: null }] } });
    return route.fulfill({ json: { plan: 'Free', status: 'active', seats: 1, currentPeriodEnd: null, cancelAtPeriodEnd: false, entitlements: [], usage: [] } });
  });
  await page.goto('/pricing/');
  await expect(page.getByText('29 €/mes')).toBeVisible();
  await page.getByRole('link', { name: 'Elegir plan' }).click();
  await expect(page).toHaveURL(/\/register\/\?next=/);
  await page.getByLabel('Nombre').fill('Customer');
  await page.getByLabel('Correo electrónico').fill('customer@example.test');
  await page.getByLabel('Contraseña').fill('password123');
  await page.getByRole('button', { name: 'Crear cuenta' }).click();
  await page.getByRole('link', { name: 'Iniciar sesión' }).click();
  await page.getByLabel('Correo electrónico').fill('customer@example.test');
  await page.getByLabel('Contraseña').fill('password123');
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  await expect(page).toHaveURL(/\/billing\/\?priceId=price_pro/);
  await expect(page.getByText('Plan seleccionado: confirma para continuar')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Crea tu organización' })).toBeHidden();
  expect(checkout).toBe(0);
});

test('token renewal registers one visibilitychange listener across refreshes', async ({ page }) => {
  await page.addInitScript(() => {
    window.__visibilityListenerCount = 0;
    const original = document.addEventListener.bind(document);
    document.addEventListener = (type, listener, options) => {
      if (type === 'visibilitychange') window.__visibilityListenerCount += 1;
      return original(type, listener, options);
    };
  });
  let refreshes = 0;
  await page.route('**/auth/refresh', (route) => {
    refreshes += 1;
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 10 })).toString('base64url');
    return route.fulfill({ json: { accessToken: `${header}.${payload}.sig`, user: { id: 'user-1', name: 'Customer', email: 'customer@example.test', email_verified: true, is_active: true } } });
  });
  await page.route('**/api/admin/access', (route) => route.fulfill({ json: { allowed: false } }));
  await page.route('**/workspaces/bootstrap', (route) => route.fulfill({ json: { model: 'individual', personalWorkspace: personal, teams: [], billingSupported: billing } }));

  await page.goto('/app/');
  await expect(page.getByRole('heading', { name: 'Tu base de producto' })).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => refreshes).toBeGreaterThanOrEqual(2);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => refreshes).toBeGreaterThanOrEqual(3);
  expect(await page.evaluate(() => window.__visibilityListenerCount)).toBe(1);
});

test('billing uses renewed access token and refreshes on 401', async ({ page }) => {
  test.skip(!billing, 'Requires the billing overlay');
  let refreshes = 0;
  const authTokens = [];
  await page.route('**/auth/refresh', (route) => {
    refreshes += 1;
    return route.fulfill({ json: { accessToken: `billing-token-${refreshes}`, user: { id: 'user-1', name: 'Customer', email: 'customer@example.test', email_verified: true, is_active: true } } });
  });
  await page.route('**/api/admin/access', (route) => route.fulfill({ json: { allowed: false } }));
  await page.route('**/workspaces/bootstrap', (route) => route.fulfill({ json: { model: 'individual', personalWorkspace: personal, teams: [], billingSupported: true } }));
  await page.route(/\/(organizations\/[^/]+\/billing\/|billing\/organizations\/)/, (route) => {
    const url = new URL(route.request().url());
    const auth = route.request().headers().authorization;
    if (url.pathname.endsWith('/configuration')) return route.fulfill({ json: { configured: true, plans: [{ priceId: 'price_pro', name: 'Pro', entitlements: {}, labels: {}, price: null }] } });
    if (url.pathname.endsWith('/checkout')) {
      authTokens.push({ action: 'checkout', auth });
      if (auth === 'Bearer billing-token-1') return route.fulfill({ status: 401, json: { error: { code: 'EXPIRED_TOKEN' } } });
      return route.fulfill({ json: { url: null, reason: 'Checkout tras renovar' } });
    }
    if (url.pathname.endsWith('/portal')) {
      authTokens.push({ action: 'portal', auth });
      return route.fulfill({ json: { url: null, reason: 'Portal vigente' } });
    }
    return route.fulfill({ json: { plan: 'Personal Free', status: 'active', seats: 1, currentPeriodEnd: null, cancelAtPeriodEnd: false } });
  });

  await page.goto('/billing/');
  await expect(page.getByRole('heading', { name: 'Plan actual: Personal Free' })).toBeVisible();
  await page.getByRole('button', { name: 'Elegir este plan' }).click();
  await expect(page.locator('[data-billing-status]')).toHaveText('Checkout tras renovar');
  await page.getByRole('button', { name: 'Gestionar suscripción' }).click();
  await expect(page.locator('[data-billing-status]')).toHaveText('Portal vigente');
  expect(authTokens).toEqual([
    { action: 'checkout', auth: 'Bearer billing-token-1' },
    { action: 'checkout', auth: 'Bearer billing-token-2' },
    { action: 'portal', auth: 'Bearer billing-token-2' },
  ]);
});
