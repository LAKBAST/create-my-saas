import { expect, test } from '@playwright/test';

const user = { id: 'user-1', name: 'Customer', email: 'customer@example.test', email_verified: true, is_active: true };
const plans = Array.from({ length: 12 }, (_, index) => ({ priceId: `price_${index}`, name: `Plan ${index}`, entitlements: {}, labels: {}, price: null }));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function mock(page, { signedIn = true, delay = 0 } = {}) {
  await page.route('**/auth/refresh', async (route) => { await wait(delay); await route.fulfill(signedIn ? { json: { accessToken: 'panel-test', user } } : { status: 401, json: {} }); });
  await page.route('**/api/admin/access', (route) => route.fulfill({ json: { allowed: false } }));
  await page.route('**/workspaces/bootstrap', async (route) => { await wait(delay); await route.fulfill({ json: { model: 'individual', personalWorkspace: { id: 'personal-1', name: 'Personal', slug: 'personal-1' }, teams: [], billingSupported: true } }); });
  await page.route(/\/(organizations\/[^/]+\/billing\/|billing\/organizations\/)/, async (route) => {
    await wait(delay);
    await route.fulfill({ json: route.request().url().endsWith('/configuration') ? { configured: true, plans } : { plan: 'Free', status: 'active', seats: 1, currentPeriodEnd: null, cancelAtPeriodEnd: false, entitlements: [], usage: [] } });
  });
}

/** Holds every section the router asks for until ``open`` is called. */
async function holdSections(page) {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  await page.route((url) => url.searchParams.has('_rsc'), async (route) => { await gate; await route.continue().catch(() => undefined); });
  return open;
}

const menu = (page, name) => page.getByRole('navigation', { name: 'Navegación principal' }).getByRole('link', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { level: 1, name });
const scrollY = (page) => page.evaluate(() => Math.round(window.scrollY));
async function scrollTo(page, top) {
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, top);
  await expect.poll(() => scrollY(page)).toBe(top);
  await page.waitForTimeout(250); // The position is kept once the scroll stops.
}

test('sections share one panel, which is not mounted again between them', async ({ page }) => {
  await mock(page);
  await page.goto('/app');
  await expect(heading(page, 'Tu base de producto')).toBeVisible();
  await page.locator('aside').evaluate((aside) => { aside.dataset.sameShell = 'yes'; });
  for (const [name, title] of [['Facturación', 'Planes y suscripción'], ['Configuración', 'Espacio de trabajo'], ['Cuenta', 'Perfil'], ['Inicio', 'Tu base de producto']]) {
    await menu(page, name).click();
    await expect(heading(page, title)).toBeVisible();
    await expect(page.locator('aside')).toHaveCount(1);
    await expect(page.locator('aside')).toHaveAttribute('data-same-shell', 'yes');
  }
});

test('a slow section marks the menu and shows its own placeholder, and going back on the click undoes it', async ({ page }) => {
  await mock(page);
  await page.goto('/account');
  await page.getByLabel('Contraseña actual').fill('unsaved');
  const open = await holdSections(page);
  await menu(page, 'Facturación').click();
  await expect(menu(page, 'Facturación')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('[data-section-loading]')).toContainText('Facturación');
  await expect(heading(page, 'Perfil')).toBeHidden();
  await menu(page, 'Cuenta').click();
  await expect(menu(page, 'Cuenta')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('[data-section-loading]')).toHaveCount(0);
  await expect(page.getByLabel('Contraseña actual')).toHaveValue('unsaved');
  await menu(page, 'Facturación').click();
  await expect(page.locator('[data-section-loading]')).toBeVisible();
  open();
  await expect(heading(page, 'Planes y suscripción')).toBeVisible();
  await expect(page.locator('[data-section-loading]')).toHaveCount(0);
});

test('reloading and going back return to the same place, a click opens the section at the top', async ({ page }) => {
  await mock(page, { delay: 300 });
  await page.goto('/billing');
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeAttached();
  await scrollTo(page, 300);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeAttached();
  await expect.poll(() => scrollY(page)).toBe(300);
  const open = await holdSections(page);
  await menu(page, 'Cuenta').click();
  await expect(page.locator('[data-section-loading]')).toBeVisible();
  open();
  await expect(heading(page, 'Perfil')).toBeVisible();
  expect(await scrollY(page)).toBe(0);
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Plan 11' })).toBeAttached();
  await expect.poll(() => scrollY(page)).toBe(300);
  // Less than a heading away from the top: Next.js alone would leave the next section there.
  await page.evaluate(() => window.scrollTo(0, 60));
  await menu(page, 'Cuenta').click();
  await expect(heading(page, 'Perfil')).toBeVisible();
  expect(await scrollY(page)).toBe(0);
});

test('the login page never draws its form when there is a session', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: 'csrf_token', value: 'panel-test', url: baseURL }]);
  await mock(page, { delay: 300 });
  await page.addInitScript(() => {
    new MutationObserver(() => { if (document.querySelector('input[type=password]')) sessionStorage.setItem('form-seen', 'yes'); }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/login');
  await expect(heading(page, 'Tu base de producto')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('form-seen'))).toBeNull();
});

test('an expired session goes to the login page and keeps the destination', async ({ page }) => {
  await mock(page, { signedIn: false });
  await page.goto('/billing?priceId=price_1');
  await expect(page).toHaveURL(/\/login\?next=%2Fbilling%3FpriceId%3Dprice_1$/);
  await expect(page.getByRole('button', { name: 'Iniciar sesión' })).toBeVisible();
});

test('changing the password ends on the login page with its notice', async ({ page }) => {
  await mock(page);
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
