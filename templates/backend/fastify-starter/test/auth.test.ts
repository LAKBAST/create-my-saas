import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { exchangeOAuthProfile } from '../src/auth/oauth.js';
import { AuthService } from '../src/auth/service.js';
import { loadConfig, type Config } from '../src/config.js';
import { EmailDeliveryError, SecureEmailSender, type EmailSender } from '../src/email.js';
import { RateLimiter } from '../src/rate-limit.js';
import type { OneTimeTokenKind, SessionRepository, StoredOAuthAccount, StoredOAuthState, StoredOneTimeToken, StoredSession, StoredUser } from '../src/types.js';

class InMemorySessions implements SessionRepository {
  readonly users = new Map<string, StoredUser>();
  readonly sessions = new Map<string, StoredSession>();
  readonly tokens = new Map<string, StoredOneTimeToken>();
  readonly oauthStates = new Map<string, StoredOAuthState>();
  readonly oauthAccounts = new Map<string, StoredOAuthAccount>();

  async createUser(input: { email: string; name: string; passwordHash: string | null; emailVerified?: boolean }): Promise<StoredUser> {
    const user = {
      id: randomUUID(), email: input.email, name: input.name, passwordHash: input.passwordHash,
      emailVerified: input.emailVerified ?? false, isActive: true, createdAt: new Date().toISOString(),
    };
    this.users.set(user.id, user);
    return user;
  }
  async findUserByEmail(email: string) { return [...this.users.values()].find((user) => user.email === email); }
  async findUserById(id: string) { return this.users.get(id); }
  async resetUserPassword(input: { tokenHash: string; passwordHash: string }) {
    const token = await this.consumeOneTimeToken(input.tokenHash, 'password_reset');
    const user = token && this.users.get(token.userId);
    if (!user?.isActive) return false;
    user.passwordHash = input.passwordHash;
    await this.revokeSessionsForUser(user.id);
    return true;
  }
  async changeUserPassword(input: { userId: string; expectedPasswordHash: string; passwordHash: string }) {
    const user = this.users.get(input.userId);
    if (!user?.isActive || user.passwordHash !== input.expectedPasswordHash) return false;
    user.passwordHash = input.passwordHash;
    await this.revokeSessionsForUser(user.id);
    return true;
  }
  async setEmailVerified(userId: string) { const user = this.users.get(userId); if (user) user.emailVerified = true; }
  async secureUnverifiedOAuthUser(userId: string) {
    const user = this.users.get(userId);
    if (user && !user.emailVerified) {
      user.passwordHash = null;
      await this.revokeSessionsForUser(userId);
      user.emailVerified = true;
    }
  }
  async createSession(session: StoredSession, expectedPasswordHash?: string) {
    const user = this.users.get(session.userId);
    if (expectedPasswordHash !== undefined && (!user?.isActive || user.passwordHash !== expectedPasswordHash)) return false;
    this.sessions.set(session.id, session);
    return true;
  }
  async findActiveSessionByAccessHash(accessTokenHash: string) {
    return [...this.sessions.values()].find((session) => session.accessTokenHash === accessTokenHash && !session.revokedAt && session.accessExpiresAt > new Date());
  }
  async findActiveSessionByRefreshHash(refreshTokenHash: string) {
    return [...this.sessions.values()].find((session) => session.refreshTokenHash === refreshTokenHash && !session.revokedAt && session.refreshExpiresAt > new Date());
  }
  async findSessionByRefreshHash(refreshTokenHash: string) {
    return [...this.sessions.values()].find((session) => session.refreshTokenHash === refreshTokenHash);
  }
  async rotateSession(input: {
    previousSessionId: string;
    accessTokenHash: string;
    refreshTokenHash: string;
    accessExpiresAt: Date;
    refreshExpiresAt: Date;
  }) {
    const previous = this.sessions.get(input.previousSessionId);
    if (!previous || previous.revokedAt || previous.refreshExpiresAt <= new Date()) return undefined;
    previous.revokedAt = new Date();
    const next: StoredSession = {
      id: randomUUID(), userId: previous.userId, accessTokenHash: input.accessTokenHash,
      refreshTokenHash: input.refreshTokenHash, accessExpiresAt: input.accessExpiresAt,
      refreshExpiresAt: input.refreshExpiresAt, revokedAt: null, replacedById: null,
    };
    previous.replacedById = next.id;
    this.sessions.set(next.id, next);
    return next;
  }
  async revokeSession(id: string) {
    const session = this.sessions.get(id);
    if (session) session.revokedAt = new Date();
  }
  async revokeSessionsForUser(userId: string) {
    for (const session of this.sessions.values()) if (session.userId === userId && !session.revokedAt) session.revokedAt = new Date();
  }
  async createOneTimeToken(token: StoredOneTimeToken) {
    for (const existing of this.tokens.values()) if (existing.userId === token.userId && existing.kind === token.kind && !existing.usedAt) existing.usedAt = new Date();
    this.tokens.set(token.id, token);
  }
  async consumeOneTimeToken(tokenHash: string, kind: OneTimeTokenKind) {
    const token = [...this.tokens.values()].find((item) => item.tokenHash === tokenHash && item.kind === kind && !item.usedAt && item.expiresAt > new Date());
    if (token) token.usedAt = new Date();
    return token;
  }
  private pruneExpiredOAuthStates(now = new Date()) {
    for (const [id, item] of this.oauthStates.entries()) {
      if (item.expiresAt <= now) this.oauthStates.delete(id);
    }
  }
  async createOAuthState(state: StoredOAuthState) {
    this.pruneExpiredOAuthStates();
    this.oauthStates.set(state.id, state);
  }
  async consumeOAuthState(provider: string, stateHash: string) {
    const now = new Date();
    const state = [...this.oauthStates.values()].find((item) => item.provider === provider && item.stateHash === stateHash && !item.usedAt && item.expiresAt > now);
    if (state) state.usedAt = now;
    this.pruneExpiredOAuthStates(now);
    return state;
  }
  async findOAuthAccount(provider: string, providerAccountId: string) {
    return this.oauthAccounts.get(`${provider}:${providerAccountId}`);
  }
  async createOAuthAccount(account: Omit<StoredOAuthAccount, 'createdAt'>) {
    const key = `${account.provider}:${account.providerAccountId}`;
    const existing = this.oauthAccounts.get(key);
    if (existing) return existing;
    const created = { ...account, createdAt: new Date() };
    this.oauthAccounts.set(key, created);
    return created;
  }
}

const config: Config = {
  PRODUCT_MODEL: 'individual',
  APP_ENV: 'test', NODE_ENV: 'test', environment: 'test', PORT: 3002, DATABASE_URL: 'postgresql://unused', DATABASE_SSL: false, FRONTEND_URL: 'http://localhost:3000',
  CORS_ORIGINS: 'http://localhost:3000', SECRET_KEY: 'test-secret-that-is-long-enough-for-validation',
  ACCESS_TOKEN_EXPIRE_MINUTES: 15, REFRESH_TOKEN_EXPIRE_DAYS: 30,
  PASSWORD_RESET_EXPIRE_MINUTES: 60, EMAIL_VERIFICATION_EXPIRE_MINUTES: 1_440,
  REFRESH_COOKIE_NAME: 'refresh_token', CSRF_COOKIE_NAME: 'csrf_token',
  COOKIE_SECURE: false, COOKIE_SAME_SITE: 'lax', origins: ['http://localhost:3000'],
  EMAIL_DELIVERY_URL: undefined, EMAIL_DELIVERY_TOKEN: undefined,
  RATE_LIMIT_ENABLED: true, RATE_LIMIT_REQUESTS: 30, RATE_LIMIT_WINDOW_SECONDS: 60,
  AUTH_RATE_LIMIT_REQUESTS: 5, AUTH_RATE_LIMIT_WINDOW_SECONDS: 60,
  RATE_LIMIT_PREFIX: 'rate-limit', REDIS_URL: undefined,
  TRUST_PROXY_HEADERS: false, TRUSTED_PROXY_IPS: '', trustedProxyIps: [],
  OAUTH_ENABLED: false,
  OAUTH_GOOGLE_CLIENT_ID: undefined, OAUTH_GOOGLE_CLIENT_SECRET: undefined, OAUTH_GOOGLE_AUTHORIZATION_URL: undefined,
  OAUTH_GOOGLE_TOKEN_URL: undefined, OAUTH_GOOGLE_USERINFO_URL: undefined, OAUTH_GOOGLE_REDIRECT_URI: undefined, OAUTH_GOOGLE_SCOPES: undefined,
  OAUTH_GITHUB_CLIENT_ID: undefined, OAUTH_GITHUB_CLIENT_SECRET: undefined, OAUTH_GITHUB_AUTHORIZATION_URL: undefined,
  OAUTH_GITHUB_TOKEN_URL: undefined, OAUTH_GITHUB_USERINFO_URL: undefined, OAUTH_GITHUB_REDIRECT_URI: undefined, OAUTH_GITHUB_SCOPES: undefined,
};

test('rate-limit configuration requires TLS Redis in protected environments and explicit proxies', () => {
  const protectedEnvironment = {
    APP_ENV: 'staging', DATABASE_URL: 'postgresql://db.example.test/app', FRONTEND_URL: 'https://app.example.test',
    CORS_ORIGINS: 'https://app.example.test', SECRET_KEY: 'a'.repeat(32), COOKIE_SECURE: 'true', DATABASE_SSL: 'true',
    EMAIL_DELIVERY_URL: 'https://mail.example.test/send', EMAIL_DELIVERY_TOKEN: 'token',
  };
  assert.throws(
    () => loadConfig({ ...protectedEnvironment, REDIS_URL: 'rediss://redis.example.test', EMAIL_DELIVERY_URL: undefined }),
    /EMAIL_DELIVERY_URL/,
  );
  assert.throws(() => loadConfig(protectedEnvironment), /TLS REDIS_URL/);
  assert.throws(() => loadConfig({ ...protectedEnvironment, DATABASE_SSL: 'false' }), /DATABASE_SSL/);
  assert.throws(() => loadConfig({ ...protectedEnvironment, REDIS_URL: 'rediss://redis.example.test', TRUST_PROXY_HEADERS: 'true' }), /TRUSTED_PROXY_IPS/);
});

test('secure email uses the shared authenticated adapter contract and normalizes failures', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: string | URL | Request; init?: RequestInit }> = [];
  try {
    globalThis.fetch = (async (input, init) => {
      requests.push({ input, init });
      return { ok: true } as Response;
    }) as typeof fetch;
    const sender = new SecureEmailSender({
      ...config,
      EMAIL_DELIVERY_URL: 'https://mail.example.test/send',
      EMAIL_DELIVERY_TOKEN: 'delivery-token',
    });

    await sender.send('person@example.com', 'Verify email', 'Use this one-time token');

    assert.equal(requests[0]?.input, 'https://mail.example.test/send');
    assert.deepEqual(requests[0]?.init?.headers, { Authorization: 'Bearer delivery-token', 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
      to: 'person@example.com', subject: 'Verify email', text: 'Use this one-time token',
    });
    assert.ok(requests[0]?.init?.signal instanceof AbortSignal);

    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    await assert.rejects(() => sender.send('person@example.com', 'Subject', 'Text'), EmailDeliveryError);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('secure email suppresses missing configuration only outside protected environments', async () => {
  await new SecureEmailSender(config).send('person@example.com', 'Subject', 'Text');
  await assert.rejects(
    () => new SecureEmailSender({ ...config, environment: 'staging', APP_ENV: 'staging', NODE_ENV: 'staging' }).send('person@example.com', 'Subject', 'Text'),
    EmailDeliveryError,
  );
});

test('liveness stays local while readiness checks required dependencies', async () => {
  let databaseProbes = 0;
  const app = await createApp({
    config: { ...config, RATE_LIMIT_ENABLED: false },
    repository: new InMemorySessions(),
    databaseReady: async () => { databaseProbes += 1; },
  });
  try {
    const liveness = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(liveness.statusCode, 200);
    assert.deepEqual(liveness.json(), { status: 'ok' });
    assert.equal(databaseProbes, 0);

    const readiness = await app.inject({ method: 'GET', url: '/ready' });
    assert.equal(readiness.statusCode, 200);
    assert.deepEqual(readiness.json(), { status: 'ready', checks: { database: 'ok', redis: 'disabled' } });
    assert.equal(databaseProbes, 1);
  } finally {
    await app.close();
  }
});

test('readiness returns structured 503 responses for PostgreSQL and Redis failures', async () => {
  const databaseUnavailable = await createApp({
    config: { ...config, RATE_LIMIT_ENABLED: false },
    repository: new InMemorySessions(),
    databaseReady: async () => { throw new Error('database down'); },
  });
  try {
    const response = await databaseUnavailable.inject({ method: 'GET', url: '/ready' });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), {
      status: 'not_ready',
      checks: { database: 'unavailable', redis: 'disabled' },
      error: {
        code: 'SERVICE_NOT_READY',
        message: 'One or more required dependencies are unavailable.',
      },
    });
  } finally {
    await databaseUnavailable.close();
  }

  const redisUnavailable = await createApp({
    config,
    repository: new InMemorySessions(),
    databaseReady: async () => {},
    redisReady: async () => false,
  });
  try {
    const response = await redisUnavailable.inject({ method: 'GET', url: '/ready' });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), {
      status: 'not_ready',
      checks: { database: 'ok', redis: 'unavailable' },
      error: {
        code: 'SERVICE_NOT_READY',
        message: 'One or more required dependencies are unavailable.',
      },
    });
  } finally {
    await redisUnavailable.close();
  }
});

test('sensitive authentication routes use stricter independent buckets', async () => {
  const app = await createApp({
    config: { ...config, AUTH_RATE_LIMIT_REQUESTS: 1, AUTH_RATE_LIMIT_WINDOW_SECONDS: 120 },
    repository: new InMemorySessions(),
    databaseReady: async () => {},
  });
  try {
    const ordinaryFirst = await app.inject({ method: 'GET', url: '/users/me' });
    const ordinarySecond = await app.inject({ method: 'GET', url: '/users/me' });
    assert.equal(ordinaryFirst.statusCode, 401);
    assert.equal(ordinarySecond.statusCode, 401);

    for (const url of [
      '/auth/register',
      '/auth/login',
      '/auth/password/reset/request',
      '/auth/password/reset/confirm',
    ]) {
      const first = await app.inject({ method: 'POST', url, payload: {} });
      const limited = await app.inject({ method: 'POST', url, payload: {} });
      assert.equal(first.statusCode, 400, url);
      assert.equal(limited.statusCode, 429, url);
      assert.equal(limited.headers['retry-after'], '120', url);
      assert.deepEqual(limited.json(), { error: { code: 'RATE_LIMITED', message: 'Too many requests.' } });
    }
  } finally {
    await app.close();
  }
});

test('unmatched routes share one bucket per IP across paths, queries and methods', async (t) => {
  const consume = t.mock.method(RateLimiter.prototype, 'consume');
  const app = await createApp({ config, repository: new InMemorySessions(), databaseReady: async () => {}, redisReady: async () => true });
  const remoteAddress = '192.0.2.1';
  try {
    for (let index = 0; index < config.RATE_LIMIT_REQUESTS; index += 1) {
      const response = await app.inject({
        method: index % 2 === 0 ? 'GET' : 'POST',
        url: `/missing-${index}?attempt=${index}`,
        remoteAddress,
      });
      assert.equal(response.statusCode, 404);
    }
    for (const url of ['/another-missing-route?next=1', '/health', '/ready']) {
      const limited = await app.inject({ method: 'POST', url, remoteAddress });
      assert.equal(limited.statusCode, 429, url);
      assert.equal(limited.headers['retry-after'], String(config.RATE_LIMIT_WINDOW_SECONDS), url);
      assert.deepEqual(limited.json(), { error: { code: 'RATE_LIMITED', message: 'Too many requests.' } });
    }
    assert.equal(consume.mock.callCount(), config.RATE_LIMIT_REQUESTS + 3);
    assert.deepEqual(new Set(consume.mock.calls.map((call) => call.arguments[0])), new Set([`route:unmatched:${remoteAddress}`]));
    const limiter = consume.mock.calls[0].this as unknown as { buckets: Map<string, unknown> };
    assert.deepEqual([...limiter.buckets.keys()], [`route:unmatched:${remoteAddress}`]);

    const otherIp = await app.inject({ method: 'GET', url: '/missing-other-ip', remoteAddress: '192.0.2.2' });
    assert.equal(otherIp.statusCode, 404);
    const protectedRoute = await app.inject({ method: 'GET', url: '/users/me', remoteAddress });
    assert.equal(protectedRoute.statusCode, 401);
    for (const url of ['/health?probe=1', '/ready?probe=1']) {
      const health = await app.inject({ method: 'GET', url, remoteAddress });
      assert.equal(health.statusCode, 200, url);
    }
  } finally {
    await app.close();
  }
});

test('rate limiting fails closed in protected environments', async () => {
  const protectedApp = await createApp({ config: { ...config, environment: 'staging' }, repository: new InMemorySessions(), databaseReady: async () => {} });
  try {
    const unavailable = await protectedApp.inject({ method: 'POST', url: '/auth/register', payload: { email: 'unavailable@example.com', name: 'Unavailable', password: 'password1' } });
    assert.equal(unavailable.statusCode, 503);
    assert.equal(unavailable.headers['retry-after'], '60');
    assert.deepEqual(unavailable.json(), { error: { code: 'RATE_LIMIT_UNAVAILABLE', message: 'Request limiting is temporarily unavailable.' } });
  } finally {
    await protectedApp.close();
  }
});

class CapturingEmailSender implements EmailSender {
  readonly messages: Array<{ recipient: string; subject: string; text: string; html?: string }> = [];
  async send(recipient: string, subject: string, text: string, html?: string): Promise<void> { this.messages.push({ recipient, subject, text, html }); }
  token(subject: string): string {
    const message = this.messages.find((item) => item.subject === subject);
    assert.ok(message, `Expected a ${subject} email`);
    const token = new URL(message.text.match(/https?:\/\/\S+/)?.[0] ?? '').searchParams.get('token');
    assert.ok(token, 'Expected a token in the email link');
    return token;
  }
}

function cookie(response: { headers: Record<string, unknown> }, name: string): string {
  const values = response.headers['set-cookie'];
  const headers = Array.isArray(values) ? values : [values];
  const value = headers.find((header): header is string => typeof header === 'string' && header.startsWith(`${name}=`));
  assert.ok(value, `Expected ${name} cookie`);
  return value.split(';', 1)[0];
}

function setCookies(response: { headers: Record<string, unknown> }): string {
  const values = response.headers['set-cookie'];
  return (Array.isArray(values) ? values : [values]).filter((value): value is string => typeof value === 'string').join('; ');
}

test('browser session contract returns an in-memory access token but never a refresh token', async () => {
  const app = await createApp({ config, repository: new InMemorySessions(), databaseReady: async () => {} });
  try {
    const registration = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'person@example.com', name: 'Person', password: 'password1' } });
    assert.equal(registration.statusCode, 201);
    assert.deepEqual(Object.keys(registration.json()), ['user']);

    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'password1' } });
    assert.equal(login.statusCode, 200);
    assert.deepEqual(Object.keys(login.json()).sort(), ['accessToken', 'user']);
    assert.equal('refreshToken' in login.json(), false);
    const cookies = setCookies(login);
    assert.doesNotMatch(cookies, /access_token=/);
    assert.match(cookies, /refresh_token=.*Path=\/auth; HttpOnly/);
    assert.match(cookies, /csrf_token=(?!;).*Path=\//);

    const invalidCredentials = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'not-the-right-password' } });
    assert.equal(invalidCredentials.statusCode, 401);
    assert.deepEqual(invalidCredentials.json(), { error: { code: 'INVALID_CREDENTIALS', message: 'The email or password is incorrect.' } });

    const refresh = cookie(login, 'refresh_token');
    const csrf = cookie(login, 'csrf_token');
    const me = await app.inject({ method: 'GET', url: '/users/me', headers: { authorization: `Bearer ${login.json().accessToken}` } });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.email, 'person@example.com');

    const rejectedRefresh = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `${refresh}; ${csrf}` } });
    assert.equal(rejectedRefresh.statusCode, 403);
    assert.deepEqual(rejectedRefresh.json(), {
      error: { code: 'INVALID_CSRF_TOKEN', message: 'CSRF token is missing or invalid.' },
    });
    const refreshed = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `${refresh}; ${csrf}`, 'x-csrf-token': csrf.split('=', 2)[1] } });
    assert.equal(refreshed.statusCode, 200);
    assert.deepEqual(Object.keys(refreshed.json()).sort(), ['accessToken', 'user']);
    assert.equal('refreshToken' in refreshed.json(), false);

    // Replaying the rotated cookie revokes every session, including the new one.
    const replay = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `${refresh}; ${csrf}`, 'x-csrf-token': csrf.split('=', 2)[1] } });
    assert.equal(replay.statusCode, 401);
    assert.equal(replay.json().error.code, 'REFRESH_TOKEN_REUSED');
    const next = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `${cookie(refreshed, 'refresh_token')}; ${csrf}`, 'x-csrf-token': csrf.split('=', 2)[1] } });
    assert.equal(next.statusCode, 401);
    assert.equal(next.json().error.code, 'INVALID_REFRESH_TOKEN');
  } finally {
    await app.close();
  }
});

test('password recovery and email verification use opaque, single-use tokens', async () => {
  const repository = new InMemorySessions();
  const emailSender = new CapturingEmailSender();
  const app = await createApp({ config, repository, databaseReady: async () => {}, emailSender });
  try {
    const registration = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'person@example.com', name: 'Person', password: 'password1' } });
    assert.equal(registration.statusCode, 201);
    assert.equal('token' in registration.json(), false);

    const verificationToken = emailSender.token('Confirma tu correo electrónico');
    const verification = await app.inject({ method: 'POST', url: '/auth/email/verify', payload: { token: verificationToken } });
    assert.equal(verification.statusCode, 204);
    const verificationReuse = await app.inject({ method: 'POST', url: '/auth/email/verify', payload: { token: verificationToken } });
    assert.deepEqual(verificationReuse.json(), { error: { code: 'INVALID_VERIFICATION_TOKEN', message: 'Verification token is invalid or expired.' } });

    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'password1' } });
    assert.equal(login.json().user.emailVerified, true);
    const resetKnown = await app.inject({ method: 'POST', url: '/auth/password/reset/request', payload: { email: 'person@example.com' } });
    const resetUnknown = await app.inject({ method: 'POST', url: '/auth/password/reset/request', payload: { email: 'unknown@example.com' } });
    assert.equal(resetKnown.statusCode, 204);
    assert.equal(resetUnknown.statusCode, 204);
    const resetToken = emailSender.token('Restablece tu contraseña');
    const reset = await app.inject({ method: 'POST', url: '/auth/password/reset/confirm', payload: { token: resetToken, newPassword: 'changed2' } });
    assert.equal(reset.statusCode, 204);
    const revokedSession = await app.inject({ method: 'GET', url: '/users/me', headers: { authorization: `Bearer ${login.json().accessToken}` } });
    assert.equal(revokedSession.statusCode, 401);
    const oldPassword = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'password1' } });
    assert.equal(oldPassword.statusCode, 401);
    const newPassword = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'changed2' } });
    assert.equal(newPassword.statusCode, 200);
    const authorization = { authorization: `Bearer ${newPassword.json().accessToken}` };
    const wrongCurrent = await app.inject({ method: 'POST', url: '/auth/password/change', headers: authorization, payload: { currentPassword: 'wrong', newPassword: 'finalpass3' } });
    assert.equal(wrongCurrent.statusCode, 401);
    const weakNew = await app.inject({ method: 'POST', url: '/auth/password/change', headers: authorization, payload: { currentPassword: 'changed2', newPassword: 'weak' } });
    assert.equal(weakNew.statusCode, 400);
    const changed = await app.inject({ method: 'POST', url: '/auth/password/change', headers: authorization, payload: { currentPassword: 'changed2', newPassword: 'finalpass3' } });
    assert.equal(changed.statusCode, 204);
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: authorization })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'changed2' } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'person@example.com', password: 'finalpass3' } })).statusCode, 200);
  } finally {
    await app.close();
  }
});

for (const verified of [false, true]) {
  test(`OAuth linking protects an existing account (emailVerified=${verified})`, async () => {
    const repository = new InMemorySessions();
    const auth = new AuthService({
      ...config, OAUTH_ENABLED: true, OAUTH_GOOGLE_CLIENT_ID: 'client',
      OAUTH_GOOGLE_CLIENT_SECRET: 'secret', OAUTH_GOOGLE_REDIRECT_URI: 'https://api.test/callback',
    }, repository, { send: async () => {} });
    const user = await auth.register({ email: 'person@example.com', name: 'Person', password: 'password123' });
    user.emailVerified = verified;
    const passwordHash = user.passwordHash;
    const previous = [await auth.login(user.email, 'password123'), await auth.login(user.email, 'password123')];
    const other = await auth.register({ email: 'other@example.com', name: 'Other', password: 'password123' });
    await auth.login(other.email, 'password123');
    // Suspend a password login after verification but before its locked insert.
    let resumeLogin!: () => void;
    let loginReady!: () => void;
    const ready = new Promise<void>((resolve) => { loginReady = resolve; });
    const resume = new Promise<void>((resolve) => { resumeLogin = resolve; });
    const createSession = repository.createSession.bind(repository);
    repository.createSession = async (session, expectedHash) => {
      if (expectedHash !== undefined) {
        loginReady();
        await resume;
      }
      return createSession(session, expectedHash);
    };
    const pendingLogin = auth.login(user.email, 'password123');
    await ready;
    const start = await auth.createOAuthStart('google');
    const state = new URL(start.authorizationUrl).searchParams.get('state')!;
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (_input, init) => ({
        ok: true, json: async () => init?.method === 'POST'
          ? { access_token: 'provider-token' }
          : { sub: 'subject', email: user.email, email_verified: true, name: user.name },
      })) as typeof fetch;
      const oauth = await auth.completeOAuth('google', 'code', state);
      resumeLogin();
      if (verified) await pendingLogin;
      else await assert.rejects(pendingLogin, { statusCode: 401, code: 'INVALID_CREDENTIALS' });
      assert.equal(user.emailVerified, true);
      assert.equal(user.passwordHash, verified ? passwordHash : null);
      const sessions = [...repository.sessions.values()];
      assert.equal(sessions.filter((session) => session.userId === user.id && !session.revokedAt).length, verified ? 4 : 1);
      assert.ok(sessions.find((session) => session.userId === other.id && !session.revokedAt));
      assert.equal((await auth.currentUser(`Bearer ${oauth.accessToken}`)).id, user.id);
      if (verified) {
        await auth.login(user.email, 'password123');
        for (const session of previous) await auth.refresh(session.refreshToken);
      } else {
        await assert.rejects(() => auth.login(user.email, 'password123'), { statusCode: 401, code: 'INVALID_CREDENTIALS' });
        for (const session of previous) await assert.rejects(() => auth.refresh(session.refreshToken), { statusCode: 401 });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test(`HTTP OAuth linking protects existing password accounts (emailVerified=${verified})`, async () => {
    const repository = new InMemorySessions();
    const oauthConfig: Config = {
      ...config,
      OAUTH_ENABLED: true,
      OAUTH_GOOGLE_CLIENT_ID: 'google-client',
      OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      OAUTH_GOOGLE_REDIRECT_URI: 'http://localhost:3002/auth/oauth/google/callback',
    };
    const app = await createApp({ config: oauthConfig, repository, databaseReady: async () => {} });
    const originalFetch = globalThis.fetch;
    try {
      const credentials = { email: `http-oauth-${verified}@example.com`, name: 'Person', password: 'password123' };
      const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: credentials });
      assert.equal(reg.statusCode, 201);
      if (verified) {
        const stored = await repository.findUserByEmail(credentials.email);
        stored!.emailVerified = true;
      }
      const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: credentials.email, password: credentials.password } });
      assert.equal(login.statusCode, 200);
      const priorRefresh = cookie(login, 'refresh_token');
      const priorCsrf = cookie(login, 'csrf_token');

      const start = await app.inject({ method: 'GET', url: '/auth/oauth/google' });
      const state = new URL(start.json().authorizationUrl).searchParams.get('state')!;
      globalThis.fetch = (async (_input, init) => ({
        ok: true,
        json: async () => init?.method === 'POST'
          ? { access_token: 'provider-token' }
          : { sub: `http-subject-${verified}`, email: credentials.email, email_verified: true, name: credentials.name },
      })) as typeof fetch;
      const callback = await app.inject({ method: 'GET', url: `/auth/oauth/google/callback?code=code&state=${encodeURIComponent(state)}` });
      assert.equal(callback.statusCode, 303);

      const relogin = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: credentials.email, password: credentials.password } });
      assert.equal(relogin.statusCode, verified ? 200 : 401);
      const refresh = await app.inject({
        method: 'POST',
        url: '/auth/refresh',
        headers: { cookie: `${priorRefresh}; ${priorCsrf}`, 'x-csrf-token': priorCsrf.split('=', 2)[1] },
      });
      assert.equal(refresh.statusCode, verified ? 200 : 401);
    } finally {
      globalThis.fetch = originalFetch;
      await app.close();
    }
  });
}

test('OAuth persists a stable provider account, exchanges PKCE, and rejects state or identity conflicts', async () => {
  const repository = new InMemorySessions();
  const oauthConfig: Config = {
    ...config,
    OAUTH_ENABLED: true,
    OAUTH_GOOGLE_CLIENT_ID: 'google-client',
    OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
    OAUTH_GOOGLE_REDIRECT_URI: 'http://localhost:3002/auth/oauth/google/callback',
  };
  const app = await createApp({ config: oauthConfig, repository, databaseReady: async () => {} });
  const originalFetch = globalThis.fetch;
  try {
    const providers = await app.inject({ method: 'GET', url: '/auth/oauth/providers' });
    assert.deepEqual(providers.json(), [{ provider: 'google', configured: true }, { provider: 'github', configured: false }]);
    const start = await app.inject({ method: 'GET', url: '/auth/oauth/google' });
    assert.equal(start.statusCode, 200);
    const url = new URL(start.json().authorizationUrl);
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('state'));
    const firstState = url.searchParams.get('state')!;
    const storedState = [...repository.oauthStates.values()][0]!;
    const requests: RequestInit[] = [];
    globalThis.fetch = (async (_input, init) => {
      requests.push(init!);
      const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body.entries()) : {};
      if (body.grant_type === 'authorization_code') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
      return { ok: true, json: async () => ({ sub: 'google-subject-1', email: 'person@example.com', email_verified: true, name: 'Person' }) } as Response;
    }) as typeof fetch;
    const callback = await app.inject({ method: 'GET', url: `/auth/oauth/google/callback?code=code&state=${encodeURIComponent(firstState)}` });
    assert.equal(callback.statusCode, 303);
    assert.equal(callback.headers.location, 'http://localhost:3000/auth/oauth/callback');
    assert.equal(repository.oauthAccounts.get('google:google-subject-1')?.userId, [...repository.users.values()][0]?.id);
    assert.equal((requests[0]?.body as URLSearchParams).get('code_verifier'), storedState.codeVerifier);
    const reused = await app.inject({ method: 'GET', url: `/auth/oauth/google/callback?code=code&state=${encodeURIComponent(firstState)}` });
    assert.deepEqual(reused.json(), { error: { code: 'OAUTH_STATE_INVALID', message: 'OAuth state is invalid or expired.' } });
    const invalidCallback = await app.inject({ method: 'GET', url: '/auth/oauth/google/callback?code=code&state=invalid' });
    assert.deepEqual(invalidCallback.json(), { error: { code: 'OAUTH_STATE_INVALID', message: 'OAuth state is invalid or expired.' } });
    await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'other@example.com', name: 'Other', password: 'password1' } });
    const conflictStart = await app.inject({ method: 'GET', url: '/auth/oauth/google' });
    const conflictState = new URL(conflictStart.json().authorizationUrl).searchParams.get('state')!;
    globalThis.fetch = (async (_input, init) => {
      const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body.entries()) : {};
      if (body.grant_type === 'authorization_code') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
      return { ok: true, json: async () => ({ sub: 'google-subject-1', email: 'other@example.com', email_verified: true, name: 'Other' }) } as Response;
    }) as typeof fetch;
    const conflict = await app.inject({ method: 'GET', url: `/auth/oauth/google/callback?code=code&state=${encodeURIComponent(conflictState)}` });
    assert.deepEqual(conflict.json(), { error: { code: 'OAUTH_ACCOUNT_CONFLICT', message: 'This OAuth account is linked to a different user.' } });
    const unavailable = await app.inject({ method: 'GET', url: '/auth/oauth/github' });
    assert.deepEqual(unavailable.json(), { error: { code: 'OAUTH_PROVIDER_UNAVAILABLE', message: 'This OAuth provider is not configured.' } });
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
  }
});

test('OAuth prunes expired states on create and consume while keeping active states valid', async () => {
  const repository = new InMemorySessions();
  const oauthConfig: Config = {
    ...config,
    OAUTH_ENABLED: true,
    OAUTH_GOOGLE_CLIENT_ID: 'google-client',
    OAUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
    OAUTH_GOOGLE_REDIRECT_URI: 'http://localhost:3002/auth/oauth/google/callback',
  };
  const app = await createApp({ config: oauthConfig, repository, databaseReady: async () => {} });
  const originalFetch = globalThis.fetch;
  try {
    await repository.createOAuthState({
      id: randomUUID(),
      provider: 'google',
      stateHash: createHash('sha256').update('expired-on-start').digest('hex'),
      codeVerifier: 'v'.repeat(86),
      expiresAt: new Date(Date.now() - 5_000),
      usedAt: null,
    });
    const start = await app.inject({ method: 'GET', url: '/auth/oauth/google' });
    assert.equal(start.statusCode, 200);
    const validState = new URL(start.json().authorizationUrl).searchParams.get('state')!;
    assert.equal(repository.oauthStates.size, 1);

    const expiredCallbackHash = createHash('sha256').update('expired-on-callback').digest('hex');
    repository.oauthStates.set('expired-callback-id', {
      id: 'expired-callback-id',
      provider: 'google',
      stateHash: expiredCallbackHash,
      codeVerifier: 'w'.repeat(86),
      expiresAt: new Date(Date.now() - 5_000),
      usedAt: null,
    });
    const expiredResponse = await app.inject({ method: 'GET', url: '/auth/oauth/google/callback?code=code&state=expired-on-callback' });
    assert.equal(expiredResponse.statusCode, 400);
    assert.equal(repository.oauthStates.has('expired-callback-id'), false);
    assert.equal(repository.oauthStates.size, 1);

    globalThis.fetch = (async (_input, init) => {
      const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body.entries()) : {};
      if (body.grant_type === 'authorization_code') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
      return { ok: true, json: async () => ({ sub: 'google-subject-cleanup', email: 'cleanup@example.com', email_verified: true, name: 'Cleanup' }) } as Response;
    }) as typeof fetch;
    const validResponse = await app.inject({ method: 'GET', url: `/auth/oauth/google/callback?code=code&state=${encodeURIComponent(validState)}` });
    assert.equal(validResponse.statusCode, 303);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
  }
});

test('GitHub rejects an unverified email returned by /user', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input, init) => {
      if (init?.method === 'POST') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
      if (String(input).endsWith('/user')) return { ok: true, json: async () => ({ id: 42, email: 'person@example.com', login: 'octocat' }) } as Response;
      return { ok: true, json: async () => ([{ email: 'person@example.com', primary: true, verified: false }]) } as Response;
    }) as typeof fetch;

    await assert.rejects(
      () => exchangeOAuthProfile('github', 'code', 'verifier', {
        clientId: 'id', clientSecret: 'secret', tokenUrl: 'https://provider.test/token',
        userInfoUrl: 'https://provider.test/user', redirectUri: 'https://api.test/callback', scopes: 'read:user user:email',
      }),
      (error: { code?: string }) => error.code === 'OAUTH_EMAIL_UNVERIFIED',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const APP_ENV of ['staging', 'production']) {
  const valid = {
    APP_ENV, SECRET_KEY: 'a'.repeat(32), DATABASE_URL: 'postgresql://db.example.test/app', DATABASE_SSL: 'true',
    FRONTEND_URL: 'https://app.example.test', CORS_ORIGINS: 'https://app.example.test', COOKIE_SECURE: 'true', RATE_LIMIT_ENABLED: 'true',
    REDIS_URL: 'rediss://redis.example.test', EMAIL_DELIVERY_URL: 'https://mail.example.test', EMAIL_DELIVERY_TOKEN: 'token',
  };
  for (const SECRET_KEY of ['development-only-secret-not-for-production-32b', 'change-me-in-production', 'replace-with-a-long-random-secret', 'a'.repeat(31)]) {
    test(APP_ENV + ' rejects example or short secrets: ' + SECRET_KEY, () => {
      assert.throws(() => loadConfig({ ...valid, SECRET_KEY }), { message: 'SECRET_KEY must be a unique value of at least 32 characters in production.' });
    });
  }
  test(APP_ENV + ' rejects a local database', () => {
    assert.throws(() => loadConfig({ ...valid, DATABASE_URL: 'postgresql://localhost/app' }), { message: 'DATABASE_URL must point to the production database.' });
  });
  test(APP_ENV + ' accepts a remote database and a 32-character secret', () => {
    assert.equal(loadConfig(valid).SECRET_KEY, valid.SECRET_KEY);
  });
}
