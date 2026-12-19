import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as module from 'node:module';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';

function jwtWithExp(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'user-1', exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function loadAuthModule(fetchImpl) {
  const raw = readFileSync(new URL('../../../templates/frontend/astro-starter/src/scripts/auth.ts', import.meta.url), 'utf8');
  const stripped = module.stripTypeScriptTypes(raw)
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/import\.meta\.env/g, '({})')
    .replace(/import\.meta\.glob\s*\([^)]*\)/g, '({})')
    .replace(/\bexport\s+(?=(?:async\s+)?function|class|const|let|var)/g, '');

  const listeners = new Map();
  const scheduledTimers = [];
  const documentMock = {
    visibilityState: 'visible',
    body: { dataset: {} },
    cookie: 'csrf_token=csrf-1',
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const context = createContext({
    URLSearchParams,
    Headers,
    AbortController,
    Response,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    fetch: fetchImpl,
    document: documentMock,
    window: { location: { assign() {}, replace() {} } },
    location: { pathname: '/app/', search: '' },
    navigator: {},
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    safeNext: () => null,
    takeOAuthNext: () => null,
    captureAnalyticsEvent() {},
    identifyAnalyticsUser() {},
    resetAnalyticsUser() {},
    initializeAdmin: async () => {},
    clearAdminSession() {},
    adminUnavailable() {},
    bootstrapWorkspace: async () => ({}),
    setTimeout: (fn, delay) => {
      const handle = { fn, delay, cleared: false };
      scheduledTimers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle) handle.cleared = true;
    },
  });
  new Script(stripped).runInContext(context);
  return { context, documentMock, listeners, scheduledTimers };
}

function makeElement(tag = 'div') {
  const listeners = new Map();
  const children = [];
  return {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    type: '',
    value: '',
    dataset: {},
    children,
    classList: { toggle() {} },
    append(...nodes) {
      children.push(...nodes);
      if (tag === 'select' && !this.value && nodes[0]?.value) this.value = nodes[0].value;
    },
    replaceChildren(...nodes) {
      children.splice(0, children.length, ...nodes);
      if (tag === 'select') this.value = nodes[0]?.value ?? '';
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async trigger(type, event = { preventDefault() {} }) {
      for (const fn of listeners.get(type) ?? []) await fn(event);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
}

function loadBillingModule({ getAccessToken, refreshAccessToken, request, bootstrapWorkspace }) {
  const raw = readFileSync(new URL('../../../extensions/community-astro-billing/overlays/frontend/src/scripts/billing.ts', import.meta.url), 'utf8');
  const stripped = module.stripTypeScriptTypes(raw)
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|class|const|let|var)/g, '');

  class ApiError extends Error {
    constructor(message, status, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  const select = makeElement('select');
  const orgControl = makeElement('div');
  orgControl.querySelector = (selector) => (selector === 'select' ? select : null);
  const summary = makeElement('section');
  const plans = makeElement('section');
  const elements = new Map([
    ['[data-billing-organization]', orgControl],
    ['[data-billing-summary]', summary],
    ['[data-billing-plans]', plans],
    ['[data-billing-status]', makeElement('p')],
    ['[data-billing-unconfigured]', makeElement('div')],
    ['[data-billing-plans-heading]', makeElement('h2')],
    ['[data-billing-description]', makeElement('p')],
  ]);

  const context = createContext({
    URL,
    URLSearchParams,
    document: {
      querySelector: (selector) => elements.get(selector) ?? null,
      createElement: (tag) => makeElement(tag),
    },
    window: { location: { href: 'http://localhost/billing/', assign() {} }, history: { replaceState() {} } },
    location: { search: '' },
    Intl,
    ApiError,
    getAccessToken,
    refreshAccessToken,
    request,
    setStatus() {},
    bootstrapWorkspace,
    formatBillingPrice: () => '29 €/mes',
  });
  new Script(stripped).runInContext(context);
  return { context, summary, plans, ApiError };
}

test('auth.ts registers only one visibilitychange listener across multiple token renewals', { skip: !module.stripTypeScriptTypes }, async () => {
  let refreshCount = 0;
  const user = { id: 'user-1', name: 'Customer', email: 'customer@example.test', emailVerified: true, isActive: true };
  const { context, documentMock, listeners } = loadAuthModule(async (url) => {
    assert.equal(url, '/auth/refresh');
    refreshCount += 1;
    // Near expiry (< 60s) so visibilitychange immediately triggers a renewal.
    const token = jwtWithExp(Math.floor(Date.now() / 1000) + 10);
    return {
      ok: true,
      status: 200,
      json: async () => ({ accessToken: token, user }),
    };
  });

  await context.refreshAccessToken();
  await context.refreshAccessToken();
  await context.refreshAccessToken();
  assert.equal(listeners.get('visibilitychange')?.length, 1);

  documentMock.dispatch('visibilitychange');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCount, 4);
  assert.equal(listeners.get('visibilitychange')?.length, 1);
});

test('billing.ts uses the latest access token and refreshes once on 401', { skip: !module.stripTypeScriptTypes }, async () => {
  let currentToken = 'token-initial';
  let refreshCalls = 0;
  const billingAuthHeaders = [];
  let rejectInitialWith401 = false;

  const { context, summary, plans, ApiError } = loadBillingModule({
    getAccessToken: () => currentToken,
    refreshAccessToken: async () => {
      refreshCalls += 1;
      currentToken = `token-refreshed-${refreshCalls}`;
      return currentToken;
    },
    bootstrapWorkspace: async () => ({
      model: 'teams',
      personalWorkspace: null,
      teams: [{ id: 'org-1', name: 'Acme', slug: 'acme' }],
      billingSupported: true,
    }),
    request: async (path, init) => {
      billingAuthHeaders.push({ path, token: init?.token });
      if (path.endsWith('/configuration')) {
        return {
          configured: true,
          plans: [{ priceId: 'price_pro', name: 'Pro', entitlements: {}, labels: {}, price: null }],
        };
      }
      if (path.endsWith('/subscription')) {
        return { plan: 'Free', status: 'active', seats: 1, currentPeriodEnd: null, cancelAtPeriodEnd: false };
      }
      if (path.endsWith('/checkout') || path.endsWith('/portal')) {
        if (rejectInitialWith401 && init?.token === 'token-initial') {
          throw new ApiError('Expired', 401, 'EXPIRED_TOKEN');
        }
        return { url: null, reason: 'ok' };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  });

  await context.bindBilling();

  // Simulate background rotation in auth.ts after renderBilling registered click handlers.
  currentToken = 'token-rotated-in-background';
  const portalButton = summary.children[1].children[0].children[2];
  await portalButton.trigger('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(billingAuthHeaders.at(-1)?.token, 'token-rotated-in-background');
  assert.equal(refreshCalls, 0);

  // Now simulate a 401 on checkout with an expired token and verify single refresh + retry.
  currentToken = 'token-initial';
  rejectInitialWith401 = true;
  const checkoutButton = plans.children[0].children[3];
  await checkoutButton.trigger('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCalls, 1);
  assert.deepEqual(
    billingAuthHeaders.slice(-2),
    [
      { path: '/organizations/org-1/billing/checkout', token: 'token-initial' },
      { path: '/organizations/org-1/billing/checkout', token: 'token-refreshed-1' },
    ],
  );
});
