import { expect, test } from '@playwright/test';

const user = { id: 'user-1', name: 'Customer', email: 'customer@example.test', email_verified: true, is_active: true };
const plans = Array.from({ length: 12 }, (_, index) => ({ priceId: `price_${index}`, name: `Plan ${index}`, entitlements: { seats: 5 }, labels: {}, price: null }));

async function session(page, baseURL) {
  await page.context().addCookies([{ name: 'csrf_token', value: 'test', url: baseURL }]);
  const slow = async (route, response) => { await new Promise((resolve) => setTimeout(resolve, 300)); await route.fulfill(response).catch(() => {}); };
  await page.route('**/auth/oauth/providers', (route) => route.fulfill({ json: [] }));
  await page.route('**/auth/refresh', (route) => slow(route, { json: { accessToken: 'panel-test', user } }));
  await page.route('**/api/admin/access', (route) => route.fulfill({ json: { allowed: false } }));
  await page.route('**/workspaces/bootstrap', (route) => slow(route, { json: { model: 'individual', personalWorkspace: { id: 'personal-1', name: 'Personal', slug: 'personal-1' }, teams: [], billingSupported: true } }));
  await page.route('**/organizations/*/billing/**', (route) => slow(route, { json: route.request().url().endsWith('/configuration') ? { configured: true, plans }
    : { organizationId: 'personal-1', provider: 'manual', plan: 'Free', status: 'active', seats: 1, currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, entitlements: [], usage: [] } }));
}

/** Holds the code of a section, as a slow connection would, until the returned function is called. */
async function hold(page, section) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route(new RegExp(`/${section}(-[\\w-]+)?\\.(tsx|js)`), async (route) => { await held; await route.continue().catch(() => {}); });
  return release;
}

const menu = (page) => page.getByRole('navigation', { name: 'Navegación principal' });
const heading = (page, name) => page.getByRole('heading', { level: 1, name });
const scrollY = (page) => page.evaluate(() => Math.round(window.scrollY));

test('the frame stays mounted, the menu answers at once and a slow section shows its own placeholder', async ({ page, baseURL }) => {
  await session(page, baseURL);
  await page.goto('/billing');
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeVisible();
  const frame = await page.locator('aside').elementHandle();
  const release = await hold(page, 'settings');
  await page.evaluate(() => window.scrollTo(0, 500));
  await menu(page).getByRole('link', { name: 'Configuración' }).click();
  await expect(menu(page).getByRole('link', { name: 'Configuración' })).toHaveClass(/active/);
  await expect(heading(page, 'Planes y suscripción')).toBeHidden();
  await expect(page.getByRole('main').getByRole('status')).toBeInViewport();
  release();
  await expect(heading(page, 'Espacio de trabajo')).toBeVisible();
  expect(await scrollY(page)).toBe(0);
  expect(await frame.evaluate((element) => element.isConnected)).toBe(true);
});

test('the last click wins, also when it returns to the current section', async ({ page, baseURL }) => {
  await session(page, baseURL);
  await page.goto('/billing');
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeVisible();
  const release = await hold(page, 'settings');
  await menu(page).getByRole('link', { name: 'Configuración' }).click();
  await expect(heading(page, 'Planes y suscripción')).toBeHidden();
  await menu(page).getByRole('link', { name: 'Facturación' }).click();
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeVisible();
  release();
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/billing$/);
  await expect(heading(page, 'Planes y suscripción')).toBeVisible();
  await expect(menu(page).getByRole('link', { name: 'Facturación' })).toHaveClass(/active/);
});

test('reloading and going back keep the position while the data is still arriving', async ({ page, baseURL }) => {
  await session(page, baseURL);
  await page.goto('/billing');
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 500));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeVisible();
  expect(await scrollY(page)).toBe(500);
  await menu(page).getByRole('link', { name: 'Configuración' }).click();
  await expect(heading(page, 'Espacio de trabajo')).toBeVisible();
  expect(await scrollY(page)).toBe(0);
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeVisible();
  expect(await scrollY(page)).toBe(500);
});

test('the sign-in page never shows its form to someone with a session', async ({ page, baseURL }) => {
  await session(page, baseURL);
  await page.addInitScript(() => {
    window.formSeen = false;
    new MutationObserver(() => { window.formSeen ||= document.querySelector('input[name="password"]') !== null; }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/login?next=/settings');
  await expect(heading(page, 'Espacio de trabajo')).toBeVisible();
  expect(await page.evaluate(() => window.formSeen)).toBe(false);
});

test('changing the password ends on the login page with its notice', async ({ page, baseURL }) => {
  await session(page, baseURL);
  await page.route('**/auth/password/change', (route) => route.fulfill({ status: 204 }));
  await page.route('**/auth/logout', (route) => route.fulfill({ status: 204 }));
  await page.goto('/account');
  await page.getByLabel('Contraseña actual').fill('old-password-1');
  await page.getByLabel('Nueva contraseña', { exact: true }).fill('new-password-2');
  await page.getByLabel('Confirmar nueva contraseña').fill('new-password-2');
  await page.getByRole('button', { name: 'Cambiar contraseña' }).click();
  await expect(page.getByRole('button', { name: 'Iniciar sesión' })).toBeVisible();
  await expect(page.getByText('Contraseña actualizada. Inicia sesión con la nueva contraseña.')).toBeVisible();
  await expect(page).toHaveURL(/\/login\?passwordChanged=1$/);
});
