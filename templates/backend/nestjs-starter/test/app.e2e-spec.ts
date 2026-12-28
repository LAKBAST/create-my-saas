import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { configureApplication } from './../src/app.setup';
import { SecureEmailService } from './../src/auth/secure-email.service';
import { createHash, randomUUID } from 'node:crypto';
import { AuthService } from '../src/auth/auth.service';
import { RateLimitService } from '../src/common/rate-limit/rate-limit.service';
import { OAuthAccount } from '../src/auth/oauth-account.entity';
import { OAuthState } from '../src/auth/oauth-state.entity';
import { RefreshSession } from '../src/auth/refresh-session.entity';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { BillingCustomer } from '../src/billing/billing-customer.entity';
import { BillingWebhookEvent } from '../src/billing/billing-webhook-event.entity';
import { setPlatformAdmin } from '../src/admin/manage-admin.service';
import Stripe from 'stripe';
import { jest } from '@jest/globals';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;
  let deliveries: Array<{ recipient: string; subject: string; text: string }>;

  beforeEach(async () => {
    deliveries = [];
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(SecureEmailService)
      .useValue({
        send: async (recipient: string, subject: string, text: string) => {
          deliveries.push({ recipient, subject, text });
        },
      })
      .compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    app.get(ConfigService).set('RATE_LIMIT_PREFIX', `e2e:${randomUUID()}`);
    configureApplication(app);
    await app.init();
    await resetDatabase(app.get(DataSource));

    if (process.env.POSTGRES_INTEGRATION_TESTS === '1') {
      expect(app.get(DataSource).options.type).toBe('postgres');
    }
  });

  it('exposes only cacheable public plan details without a session', async () => {
    app.get(ConfigService).set('STRIPE_PRICE_PLANS', JSON.stringify({ price_allowed: { name: 'Pro', priceLabel: '29 €/mes', entitlements: { api_calls: 100 }, labels: { api_calls: 'API calls' }, secret: 'hidden' } }));
    const response = await request(app.getHttpServer()).get('/billing/plans').expect(200);
    expect(response.headers['cache-control']).toBe('public, max-age=60');
    expect(response.body).toEqual({ plans: [{ priceId: 'price_allowed', name: 'Pro', priceLabel: '29 €/mes', labels: ['API calls'] }] });
  });

  it('integrates platform access with real authentication and database grants', async () => {
    const email = 'platform-admin@example.com';
    await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123', name: 'Operator' }).expect(201);
    const login = await request(app.getHttpServer()).post('/auth/login').send({ email, password: 'password123' }).expect(200);
    const header = `Bearer ${login.body.accessToken}`;
    const db = app.get(DataSource);
    const user = await db.getRepository(User).findOneByOrFail({ email });
    await request(app.getHttpServer()).get('/admin/access').set('Authorization', header).expect(200, { allowed: false, resources: ['users', 'organizations', 'subscriptions'] });
    await request(app.getHttpServer()).get('/admin/users').set('Authorization', header).expect(403);
    await db.getRepository(User).update(user.id, { emailVerified: true });
    await setPlatformAdmin(db, 'grant', user.id);
    await request(app.getHttpServer()).get('/admin/access').set('Authorization', header).expect(200, { allowed: true, resources: ['users', 'organizations', 'subscriptions'] });
    const users = await request(app.getHttpServer()).get('/admin/users').set('Authorization', header).expect(200);
    expect(users.headers['cache-control']).toBe('private, no-store');
    expect(users.body.items[0]).toMatchObject({ email, emailVerified: true });
    expect(users.body.items[0].passwordHash).toBeUndefined();
    await request(app.getHttpServer()).get('/admin/overview').set('Authorization', header).expect(200);
    await request(app.getHttpServer()).get('/admin/organizations').set('Authorization', header).expect(200);
    await request(app.getHttpServer()).get('/admin/subscriptions').set('Authorization', header).expect(200);
    await setPlatformAdmin(db, 'revoke', user.id);
    await request(app.getHttpServer()).get('/admin/users').set('Authorization', header).expect(403);
  });

  it('/ (GET)', async () => {
    const response = await request(app.getHttpServer()).get('/').expect(200);
    expect(response.body).toEqual({ message: 'Running successfully!' });
    expect(response.headers['x-request-id']).toBeDefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('uses stricter independent buckets for sensitive authentication routes', async () => {
    const config = app.get(ConfigService);
    config.set('RATE_LIMIT_ENABLED', true);
    config.set('RATE_LIMIT_REQUESTS', 30);
    config.set('RATE_LIMIT_WINDOW_SECONDS', 60);
    config.set('AUTH_RATE_LIMIT_REQUESTS', 1);
    config.set('AUTH_RATE_LIMIT_WINDOW_SECONDS', 120);

    await request(app.getHttpServer()).post('/auth/refresh').send({}).expect(403);
    await request(app.getHttpServer()).post('/auth/refresh').send({}).expect(403);

    for (const path of [
      '/auth/register',
      '/auth/login',
      '/auth/password/reset/request',
      '/auth/password/reset/confirm',
    ]) {
      await request(app.getHttpServer()).post(path).send({}).expect(422);
      const limited = await request(app.getHttpServer()).post(path).send({}).expect(429);
      expect(limited.headers['retry-after']).toBe('120');
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    }
  });

  it('limits OAuth state creation across both start routes and limits callbacks independently', async () => {
    const config = app.get(ConfigService);
    config.set('RATE_LIMIT_ENABLED', true);
    config.set('AUTH_RATE_LIMIT_REQUESTS', 2);
    config.set('AUTH_RATE_LIMIT_WINDOW_SECONDS', 120);
    config.set('OAUTH_ENABLED', true);
    config.set('OAUTH_GOOGLE_CLIENT_ID', 'test-client');
    config.set('OAUTH_GOOGLE_CLIENT_SECRET', 'test-secret');
    config.set('OAUTH_GOOGLE_REDIRECT_URI', 'http://localhost:3001/auth/oauth/google/callback');
    const states = app.get(DataSource).getRepository(OAuthState);
    const initialCount = await states.count();
    const http = app.getHttpServer();

    await request(http).get('/auth/oauth/google/start').expect(307);
    await request(http).get('/auth/oauth/google').expect(200);
    expect(await states.count()).toBe(initialCount + 2);
    for (const path of ['/auth/oauth/google/start', '/auth/oauth/google']) {
      const limited = await request(http).get(path).expect(429);
      expect(limited.headers['retry-after']).toBe('120');
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    }
    expect(await states.count()).toBe(initialCount + 2);

    const callback = '/auth/oauth/google/callback?state=invalid&code=invalid';
    await request(http).get(callback).expect(400);
    await request(http).get(callback).expect(400);
    const limited = await request(http).get(callback).expect(429);
    expect(limited.headers['retry-after']).toBe('120');
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(await states.count()).toBe(initialCount + 2);
  });

  it('shares the strict password change bucket between both routes before JWT validation', async () => {
    const config = app.get(ConfigService);
    config.set('RATE_LIMIT_ENABLED', true);
    config.set('AUTH_RATE_LIMIT_REQUESTS', 2);
    config.set('AUTH_RATE_LIMIT_WINDOW_SECONDS', 120);
    const http = app.getHttpServer();

    await request(http).post('/auth/password/change').expect(401);
    await request(http).post('/users/me/password').expect(401);
    for (const path of ['/auth/password/change', '/users/me/password']) {
      const limited = await request(http).post(path).expect(429);
      expect(limited.headers['retry-after']).toBe('120');
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    }
  });

  it('applies the general limit once per request across controllers and exempts health, readiness and the Stripe webhook', async () => {
    const config = app.get(ConfigService);
    config.set('RATE_LIMIT_ENABLED', true);
    config.set('RATE_LIMIT_REQUESTS', 2);
    config.set('RATE_LIMIT_WINDOW_SECONDS', 60);
    const http = app.getHttpServer();
    const routes = [
      () => request(http).get('/organizations'),
      () => request(http).get(`/billing/organizations/${randomUUID()}`),
      () => request(http).get('/admin/access'),
      () => request(http).post('/workspaces/bootstrap'),
    ];
    for (const route of routes) {
      await route().expect(401);
      await route().expect(401);
      const limited = await route().expect(429);
      expect(limited.headers['retry-after']).toBe('60');
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    }
    for (const path of ['/', '/billing/plans']) {
      await request(http).get(path).expect(200);
      await request(http).get(path).expect(200);
      const limited = await request(http).get(path).expect(429);
      expect(limited.headers['retry-after']).toBe('60');
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    }

    // Without a configured secret the handler answers 503 itself, never 429.
    config.set('STRIPE_WEBHOOK_SECRET', '');
    for (let attempt = 0; attempt < 3; attempt++) {
      const webhook = await request(http).post('/billing/webhooks/stripe').send({}).expect(503);
      expect(webhook.body.error.code).toBe('BILLING_NOT_CONFIGURED');
    }

    const redisReady = jest.spyOn(app.get(RateLimitService), 'isRedisAvailable').mockResolvedValue(true);
    for (let attempt = 0; attempt < 3; attempt++) {
      await request(http).get('/health').expect(200, { status: 'ok' });
      await request(http).get('/ready').expect(200);
    }
    redisReady.mockResolvedValue(false);
    await request(http).get('/ready').expect(503);
    await request(http).get('/health').expect(200);
  });

  it('registers, authenticates and returns the current user', async () => {
    const registration = {
      email: 'person@example.com',
      password: 'password123',
      name: 'Person Example',
    };

    const registerResponse = await request(app.getHttpServer())
      .post('/auth/register')
      .send(registration)
      .expect(201);

    expect(registerResponse.body).toMatchObject({
      email: registration.email,
      name: registration.name,
      email_verified: false,
      is_active: true,
    });
    expect(registerResponse.body.passwordHash).toBeUndefined();

    const loginResponse = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: registration.email, password: registration.password })
      .expect(200);

    expect(loginResponse.body.accessToken).toEqual(expect.any(String));
    expect(loginResponse.body.refreshToken).toBeUndefined();
    expect(loginResponse.headers['cache-control']).toBe('no-store');
    expect(loginResponse.headers.pragma).toBe('no-cache');
    const cookieHeader = loginResponse.headers['set-cookie'];
    const cookies = Array.isArray(cookieHeader) ? cookieHeader : cookieHeader ? [cookieHeader] : [];
    expect(cookies.find((cookie) => cookie.startsWith('refresh_token='))).toMatch(/(?:^|;\s*)Path=\/auth(?:;|$)/);
    expect(cookies.find((cookie) => cookie.startsWith('refresh_token='))).toMatch(/HttpOnly/);
    expect(cookies.find((cookie) => cookie.startsWith('refresh_token='))).toMatch(/SameSite=Lax/);
    expect(cookies.find((cookie) => cookie.startsWith('csrf_token='))).toMatch(/(?:^|;\s*)Path=\/(?:;|$)/);
    expect(cookies.find((cookie) => cookie.startsWith('csrf_token='))).not.toMatch(/HttpOnly/);

    return request(app.getHttpServer())
      .get('/users/me')
      .set('Authorization', `Bearer ${loginResponse.body.accessToken}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body.email).toBe(registration.email);
        expect(body.passwordHash).toBeUndefined();
      });
  });

  it('rejects duplicate registration and invalid credentials with the API error shape', async () => {
    const registration = {
      email: 'duplicate@example.com',
      password: 'password123',
      name: 'Duplicate',
    };
    await request(app.getHttpServer()).post('/auth/register').send(registration).expect(201);

    await request(app.getHttpServer())
      .post('/auth/register')
      .send(registration)
      .expect(409)
      .expect({
        error: {
          code: 'EMAIL_ALREADY_EXISTS',
          message: 'An account with this email already exists.',
        },
      });

    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: registration.email, password: 'wrong-password' })
      .expect(401)
      .expect({
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'The email or password is incorrect.',
        },
      });
  });

  it('uses the shared password policy and requires CSRF for cookie-session mutations', async () => {
    await request(app.getHttpServer()).post('/auth/register').send({ email: 'weak@example.com', password: 'onlyletters', name: 'Weak' }).expect(422);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/auth/register').send({ email: 'csrf@example.com', password: 'password-with-number1', name: 'CSRF' }).expect(201);
    await agent.post('/auth/login').send({ email: 'csrf@example.com', password: 'password-with-number1' }).expect(200);
    await agent.post('/auth/refresh').expect(403).expect({ error: { code: 'INVALID_CSRF_TOKEN', message: 'CSRF token is missing or invalid.' } });
    await agent.post('/auth/logout').expect(403).expect({ error: { code: 'INVALID_CSRF_TOKEN', message: 'CSRF token is missing or invalid.' } });
  });

  it('does not reflect submitted credentials in validation errors', async () => {
    const password = 'secret-password1';
    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'not-an-email', password })
      .expect(422);

    expect(JSON.stringify(response.body)).not.toContain(password);
  });

  it('rotates refresh credentials and revokes every session when a rotated credential is reused', async () => {
    const credentials = { email: 'rotation@example.com', password: 'password123', name: 'Rotation' };
    await request(app.getHttpServer()).post('/auth/register').send(credentials).expect(201);
    const login = await request(app.getHttpServer()).post('/auth/login').send(loginPayload(credentials)).expect(200);
    const first = cookieValues(login);

    const rotated = await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', first.header)
      .set('X-CSRF-Token', first.csrf)
      .expect(200);
    const second = cookieValues(rotated);
    expect(second.refresh).not.toBe(first.refresh);

    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', first.header)
      .set('X-CSRF-Token', first.csrf)
      .expect(401)
      .expect({ error: { code: 'REFRESH_TOKEN_REUSED', message: 'The refresh token was already used; all sessions were revoked.' } });

    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', second.header)
      .set('X-CSRF-Token', second.csrf)
      .expect(401)
      .expect({ error: { code: 'INVALID_REFRESH_TOKEN', message: 'The refresh token is invalid or expired.' } });
  });

  it('keeps reset delivery indistinguishable and consumes verification and reset tokens exactly once', async () => {
    const credentials = { email: 'recovery@example.com', password: 'password123', name: 'Recovery' };
    const registration = await request(app.getHttpServer()).post('/auth/register').send(credentials).expect(201);
    const verificationToken = tokenFrom(deliveries.at(-1)?.text);
    expect(JSON.stringify(registration.body)).not.toContain(verificationToken);

    await request(app.getHttpServer()).post('/auth/email/verify').send({ token: verificationToken }).expect(204);
    await request(app.getHttpServer())
      .post('/auth/email/verify')
      .send({ token: verificationToken })
      .expect(400)
      .expect({ error: { code: 'INVALID_VERIFICATION_TOKEN', message: 'Verification token is invalid or expired.' } });

    await request(app.getHttpServer()).post('/auth/password/reset/request').send({ email: credentials.email }).expect(204);
    const resetToken = tokenFrom(deliveries.at(-1)?.text);
    await request(app.getHttpServer()).post('/auth/password/reset/request').send({ email: 'missing@example.com' }).expect(204);
    expect(deliveries).toHaveLength(2);

    await request(app.getHttpServer()).post('/auth/password/reset/confirm').send({ token: resetToken, newPassword: 'new-password1' }).expect(204);
    await request(app.getHttpServer())
      .post('/auth/password/reset/confirm')
      .send({ token: resetToken, newPassword: 'new-password1' })
      .expect(400)
      .expect({ error: { code: 'INVALID_RESET_TOKEN', message: 'Reset token is invalid or expired.' } });
    await request(app.getHttpServer()).post('/auth/login').send(loginPayload(credentials)).expect(401);
    await request(app.getHttpServer()).post('/auth/login').send({ ...loginPayload(credentials), password: 'new-password1' }).expect(200);
  });

  it('only advertises Google and GitHub OAuth when fully configured', async () => {
    await request(app.getHttpServer()).get('/auth/oauth/providers').expect(200).expect([
      { provider: 'google', configured: false },
      { provider: 'github', configured: false },
    ]);
  });

  it('clears session cookies and revokes all refresh sessions when changing password', async () => {
    app.get(ConfigService).set('RATE_LIMIT_ENABLED', false);
    const credentials = { email: 'change-pass@example.com', password: 'password123', name: 'Change Pass' };
    const http = app.getHttpServer();
    await request(http).post('/auth/register').send(credentials).expect(201);

    for (const [index, endpoint] of ['/auth/password/change', '/users/me/password'].entries()) {
      const currentPassword = index === 0 ? credentials.password : 'changed-pass1';
      const nextPassword = index === 0 ? 'changed-pass1' : 'changed-pass2';
      const sessionA = await request(http).post('/auth/login').send({ email: credentials.email, password: currentPassword }).expect(200);
      const sessionB = await request(http).post('/auth/login').send({ email: credentials.email, password: currentPassword }).expect(200);
      const cookiesA = cookieValues(sessionA);
      const cookiesB = cookieValues(sessionB);

      await request(http)
        .post(endpoint)
        .set('Authorization', `Bearer ${sessionA.body.accessToken}`)
        .send({ currentPassword: 'wrong-password1', newPassword: nextPassword })
        .expect(401);

      const changed = await request(http)
        .post(endpoint)
        .set('Authorization', `Bearer ${sessionA.body.accessToken}`)
        .set('Cookie', cookiesA.header)
        .send({ currentPassword, newPassword: nextPassword })
        .expect(204);

      const setCookies = Array.isArray(changed.headers['set-cookie'])
        ? changed.headers['set-cookie']
        : changed.headers['set-cookie'] ? [changed.headers['set-cookie']] : [];
      const clearedRefresh = setCookies.find((cookie) => cookie.startsWith('refresh_token='));
      const clearedCsrf = setCookies.find((cookie) => cookie.startsWith('csrf_token='));
      expect(clearedRefresh).toMatch(/^refresh_token=;/);
      expect(clearedRefresh).toMatch(/(?:^|;\s*)Path=\/auth(?:;|$)/);
      expect(clearedCsrf).toMatch(/^csrf_token=;/);
      expect(clearedCsrf).toMatch(/(?:^|;\s*)Path=\/(?:;|$)/);

      await request(http).post('/auth/refresh').set('Cookie', cookiesA.header).set('X-CSRF-Token', cookiesA.csrf).expect(401);
      await request(http).post('/auth/refresh').set('Cookie', cookiesB.header).set('X-CSRF-Token', cookiesB.csrf).expect(401);
      await request(http).post('/auth/login').send({ email: credentials.email, password: currentPassword }).expect(401);
      await request(http).post('/auth/login').send({ email: credentials.email, password: nextPassword }).expect(200);
    }
  });

  it('exchanges PKCE state once, persists provider subjects, and rejects identity conflicts', async () => {
    const config = app.get(ConfigService);
    const auth = app.get(AuthService);
    const database = app.get(DataSource);
    config.set('OAUTH_ENABLED', true);
    config.set('OAUTH_GOOGLE_CLIENT_ID', 'google-client');
    config.set('OAUTH_GOOGLE_CLIENT_SECRET', 'google-secret');
    config.set('OAUTH_GOOGLE_REDIRECT_URI', 'http://localhost:3001/auth/oauth/google/callback');
    const originalFetch = globalThis.fetch;
    const requests: RequestInit[] = [];
    try {
      const start = await auth.oauthStart('google');
      const url = new URL(start.authorizationUrl);
      const state = url.searchParams.get('state')!;
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      const stateRecord = (await database.getRepository(OAuthState).find()).at(-1);
      expect(stateRecord).toBeDefined();
      globalThis.fetch = (async (_input, init) => {
        requests.push(init);
        if (init?.method === 'POST') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
        return { ok: true, json: async () => ({ sub: 'google-subject-1', email: 'person@example.com', email_verified: true, name: 'Person' }) } as Response;
      }) as typeof fetch;
      const result = await auth.oauthCallback('google', state, 'code');
      expect(result.refreshToken).toEqual(expect.any(String));
      expect((requests[0]?.body as URLSearchParams).get('code_verifier')).toBe(stateRecord!.codeVerifier);
      const account = await database.getRepository(OAuthAccount).findOneByOrFail({ provider: 'google', providerAccountId: 'google-subject-1' });
      expect(account.userId).toBe(result.authentication.user.id);
      await expect(auth.oauthCallback('google', state, 'code')).rejects.toMatchObject({ code: 'OAUTH_STATE_INVALID' });

      await request(app.getHttpServer()).post('/auth/register').send({ email: 'other@example.com', password: 'password123', name: 'Other' }).expect(201);
      const conflictState = new URL((await auth.oauthStart('google')).authorizationUrl).searchParams.get('state')!;
      globalThis.fetch = (async (_input, init) => {
        if (init?.method === 'POST') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
        return { ok: true, json: async () => ({ sub: 'google-subject-1', email: 'other@example.com', email_verified: true, name: 'Other' }) } as Response;
      }) as typeof fetch;
      await expect(auth.oauthCallback('google', conflictState, 'code')).rejects.toMatchObject({ code: 'OAUTH_ACCOUNT_CONFLICT' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('atomically rotates a refresh credential under concurrent replay attempts', async () => {
    const credentials = { email: 'refresh-race@example.com', password: 'password123', name: 'Refresh race' };
    await request(app.getHttpServer()).post('/auth/register').send(credentials).expect(201);
    const login = await request(app.getHttpServer()).post('/auth/login').send(loginPayload(credentials)).expect(200);
    const original = cookieValues(login);

    // Open the pool's connections first. Otherwise the second request spends the
    // race connecting, both run in sequence and a non-atomic rotation passes.
    const database = app.get(DataSource);
    if (database.options.type === 'postgres') {
      await Promise.all([1, 2, 3].map(() => database.query('SELECT pg_sleep(0.1)')));
    }

    const attempts = await Promise.all([
      request(app.getHttpServer()).post('/auth/refresh').set('Cookie', original.header).set('X-CSRF-Token', original.csrf),
      request(app.getHttpServer()).post('/auth/refresh').set('Cookie', original.header).set('X-CSRF-Token', original.csrf),
    ]);
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 401]);
    const winner = attempts.find((attempt) => attempt.status === 200);
    if (!winner) throw new Error('One concurrent refresh attempt must rotate the session.');
    const replacement = cookieValues(winner);

    // The losing claim revokes all active sessions, including the token the
    // winner just issued. A captured refresh cookie therefore cannot survive
    // a replay race.
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .set('Cookie', replacement.header)
      .set('X-CSRF-Token', replacement.csrf)
      .expect(401);
  });

  it.each([false, true])('handles existing password credentials on OAuth linking (emailVerified=%s)', async (verified) => {
    const config = app.get(ConfigService);
    const database = app.get(DataSource);
    const http = app.getHttpServer();
    config.set('RATE_LIMIT_ENABLED', false);
    config.set('OAUTH_ENABLED', true);
    config.set('OAUTH_GOOGLE_CLIENT_ID', 'google-client');
    config.set('OAUTH_GOOGLE_CLIENT_SECRET', 'google-secret');
    config.set('OAUTH_GOOGLE_REDIRECT_URI', 'http://localhost:3001/auth/oauth/google/callback');

    const credentials = { email: `oauth-link-${verified}@example.com`, password: 'password123', name: 'OAuth Link' };
    await request(http).post('/auth/register').send(credentials).expect(201);
    if (verified) {
      await database.getRepository(User).update({ email: credentials.email }, { emailVerified: true });
    }
    const priorLogin = await request(http).post('/auth/login').send(loginPayload(credentials)).expect(200);
    const priorCookies = cookieValues(priorLogin);

    const start = await request(http).get('/auth/oauth/google').expect(200);
    const state = new URL(start.body.authorizationUrl as string).searchParams.get('state')!;
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (_input, init) => {
        if (init?.method === 'POST') return { ok: true, json: async () => ({ access_token: 'provider-token' }) } as Response;
        return { ok: true, json: async () => ({ sub: `google-link-${verified}`, email: credentials.email, email_verified: true, name: credentials.name }) } as Response;
      }) as typeof fetch;

      await request(http)
        .get(`/auth/oauth/google/callback?code=code1&state=${encodeURIComponent(state)}`)
        .expect(303);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const updated = await database.getRepository(User)
      .createQueryBuilder('user')
      .addSelect('user.passwordHash')
      .where('user.email = :email', { email: credentials.email })
      .getOneOrFail();
    expect(updated.emailVerified).toBe(true);
    if (verified) expect(updated.passwordHash).toEqual(expect.any(String));
    else expect(updated.passwordHash).toBeNull();

    await request(http)
      .post('/auth/login')
      .send(loginPayload(credentials))
      .expect(verified ? 200 : 401);
    await request(http)
      .post('/auth/refresh')
      .set('Cookie', priorCookies.header)
      .set('X-CSRF-Token', priorCookies.csrf)
      .expect(verified ? 200 : 401);
  });

  (process.env.POSTGRES_INTEGRATION_TESTS === '1' ? it : it.skip)('revokes an uncommitted refresh replacement when OAuth verifies its owner', async () => {
    const auth = app.get(AuthService);
    const database = app.get(DataSource);
    const credentials = { email: 'oauth-refresh-race@example.com', password: 'password123', name: 'Race' };
    await auth.register(credentials);
    const original = await auth.login(credentials);
    const user = await database.getRepository(User).findOneByOrFail({ email: credentials.email });
    let ready!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { ready = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const runner = database.createQueryRunner();
    const commit = runner.commitTransaction.bind(runner);
    jest.spyOn(runner, 'commitTransaction').mockImplementation(async () => {
      ready();
      await resume;
      await commit();
    });
    const runnerSpy = jest.spyOn(database, 'createQueryRunner').mockReturnValueOnce(runner);
    const rotation = auth.refresh(original.refreshToken);
    const completion = auth as unknown as {
      completeOAuthAuthentication: (user: User) => ReturnType<AuthService['login']>;
    };
    let linking: ReturnType<AuthService['login']> | undefined;
    let outcomes: Awaited<ReturnType<AuthService['login']>>[] = [];
    try {
      await Promise.race([paused, rotation.then(() => { throw new Error('Rotation did not pause before commit.'); })]);
      linking = completion.completeOAuthAuthentication(user);
      // Wait for actual lock contention, not a timing-based guess about SQL.
      const deadline = Date.now() + 5000;
      for (;;) {
        const rows = await database.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND (query LIKE 'UPDATE "users"%' OR query LIKE 'UPDATE "refresh_sessions"%')`);
        if (rows.length) break;
        if (Date.now() > deadline) throw new Error('OAuth did not wait for the pending rotation.');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
      runnerSpy.mockRestore();
      outcomes = await Promise.all([rotation, ...(linking ? [linking] : [])]);
    }
    const sessions = database.getRepository(RefreshSession);
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const replacement = await sessions.findOneByOrFail({ tokenHash: hash(outcomes[0].refreshToken) });
    expect(replacement.revokedAt).not.toBeNull();
    const oauthSession = await sessions.findOneByOrFail({ tokenHash: hash(outcomes[1].refreshToken) });
    expect(oauthSession.revokedAt).toBeNull();
    await expect(auth.login(credentials)).rejects.toMatchObject({ statusCode: 401 });
    await expect(auth.refresh(outcomes[0].refreshToken)).rejects.toMatchObject({ statusCode: 401 });
  }, 15_000);

  (process.env.POSTGRES_INTEGRATION_TESTS === '1' ? it : it.skip).each([
    '/auth/password/change', '/users/me/password',
  ])('rejects a password change that OAuth verification overtakes (%s)', async (endpoint) => {
    app.get(ConfigService).set('RATE_LIMIT_ENABLED', false);
    const auth = app.get(AuthService);
    const database = app.get(DataSource);
    const http = app.getHttpServer();
    const credentials = { email: 'change-race@example.com', password: 'password123', name: 'Race' };
    const { accessToken } = await registerAndLogin(app, credentials);
    const user = await database.getRepository(User).findOneByOrFail({ email: credentials.email });
    let ready!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { ready = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const runner = database.createQueryRunner();
    const commit = runner.commitTransaction.bind(runner);
    jest.spyOn(runner, 'commitTransaction').mockImplementation(async () => {
      ready();
      await resume;
      await commit();
    });
    const runnerSpy = jest.spyOn(database, 'createQueryRunner').mockReturnValueOnce(runner);
    // Hold OAuth before it commits the cleared password, with the user row locked.
    const linking = (auth as unknown as {
      completeOAuthAuthentication: (user: User) => ReturnType<AuthService['login']>;
    }).completeOAuthAuthentication(user);
    let change: Promise<request.Response> | undefined;
    try {
      await Promise.race([paused, linking.then(() => { throw new Error('OAuth did not pause before commit.'); })]);
      runnerSpy.mockRestore();
      change = request(http).post(endpoint).set('Authorization', `Bearer ${accessToken}`)
        .send({ currentPassword: credentials.password, newPassword: 'attacker-pass2' })
        .then((response) => response);
      const deadline = Date.now() + 5000;
      for (;;) {
        const rows: unknown[] = await database.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (rows.length) break;
        if (Date.now() > deadline) throw new Error('The password change did not wait for OAuth.');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
      await Promise.allSettled([linking, change]);
    }

    const changed = await change;
    expect([changed.status, changed.body.error?.code]).toEqual([401, 'INVALID_CREDENTIALS']);
    const [current] = await database.query('SELECT password_hash, email_verified FROM users WHERE id = $1', [user.id]);
    expect(current).toEqual({ password_hash: null, email_verified: true });
    for (const password of [credentials.password, 'attacker-pass2']) {
      await request(http).post('/auth/login').send({ email: credentials.email, password }).expect(401);
    }
    await expect(auth.refresh((await linking).refreshToken)).resolves.toHaveProperty('refreshToken');
  }, 15_000);

  (process.env.POSTGRES_INTEGRATION_TESTS === '1' ? it : it.skip).each([
    '/auth/password/reset/confirm', '/users/password-reset/confirm',
  ])('revokes a session refreshed while a password reset runs (%s)', async (endpoint) => {
    app.get(ConfigService).set('RATE_LIMIT_ENABLED', false);
    const auth = app.get(AuthService);
    const database = app.get(DataSource);
    const http = app.getHttpServer();
    const credentials = { email: 'reset-race@example.com', password: 'password123', name: 'Race' };
    await auth.register(credentials);
    const stolen = await auth.login(credentials);
    await auth.requestPasswordReset(credentials.email);
    const token = tokenFrom(deliveries.at(-1)?.text);
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      return { open, opened };
    };
    const [saved, revoke, release] = [gate(), gate(), gate()];
    const reached = new Set<string>();
    const waitFor = async (step: string) => {
      const deadline = Date.now() + 5000;
      while (!reached.has(step)) {
        const rows: unknown[] = await database.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (rows.length) break;
        if (Date.now() > deadline) throw new Error(`Neither ${step} nor a lock wait happened.`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // Hold the reset once the new password is written, before it revokes sessions.
    const internals = auth as unknown as { revokeUserSessions: (...args: unknown[]) => Promise<unknown> };
    const revokeUserSessions = internals.revokeUserSessions.bind(auth);
    const revokeSpy = jest.spyOn(internals, 'revokeUserSessions').mockImplementation(async (...args) => {
      saved.open();
      await revoke.opened;
      return revokeUserSessions(...args);
    });
    const reset = request(http).post(endpoint).send({ token, newPassword: 'new-password2' })
      .then((response) => { reached.add('reset'); return response; });
    let rotation: ReturnType<AuthService['refresh']> | undefined;
    let runnerSpy: { mockRestore: () => void } | undefined;
    try {
      await Promise.race([saved.opened, reset.then(() => { throw new Error('The reset did not pause.'); })]);
      const runner = database.createQueryRunner();
      const commit = runner.commitTransaction.bind(runner);
      jest.spyOn(runner, 'commitTransaction').mockImplementation(async () => {
        reached.add('rotation');
        await release.opened;
        await commit();
      });
      runnerSpy = jest.spyOn(database, 'createQueryRunner').mockReturnValueOnce(runner);
      rotation = auth.refresh(stolen.refreshToken);
      runnerSpy.mockRestore();
      // Either the refresh waits for the reset, or it is about to commit a
      // session the reset cannot see.
      await waitFor('rotation');
      revoke.open();
      await waitFor('reset');
    } finally {
      revoke.open();
      release.open();
      await Promise.allSettled([reset, rotation]);
      revokeSpy.mockRestore();
    }

    expect((await reset).status).toBe(204);
    await expect(rotation).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_REFRESH_TOKEN' });
    expect(await database.query('SELECT id FROM refresh_sessions WHERE revoked_at IS NULL')).toEqual([]);
    const owner = await auth.login({ ...credentials, password: 'new-password2' });
    // Replaying the revoked token must not end the owner's new session.
    await expect(auth.refresh(stolen.refreshToken)).rejects.toMatchObject({ statusCode: 401 });
    await expect(auth.refresh(owner.refreshToken)).resolves.toHaveProperty('refreshToken');
  }, 15_000);

  it('persists an S256 PKCE state in PostgreSQL and permits exactly one OAuth callback', async () => {
    const config = app.get(ConfigService);
    config.set('OAUTH_ENABLED', true);
    config.set('OAUTH_GOOGLE_CLIENT_ID', 'e2e-google-client');
    config.set('OAUTH_GOOGLE_CLIENT_SECRET', 'e2e-google-secret');
    config.set('OAUTH_GOOGLE_AUTHORIZATION_URL', 'https://oauth.test/authorize');
    config.set('OAUTH_GOOGLE_TOKEN_URL', 'https://oauth.test/token');
    config.set('OAUTH_GOOGLE_USERINFO_URL', 'https://oauth.test/userinfo');
    config.set('OAUTH_GOOGLE_REDIRECT_URI', 'https://api.test/auth/oauth/google/callback');
    const start = await request(app.getHttpServer()).get('/auth/oauth/google').expect(200);
    const authorizationUrl = new URL(start.body.authorizationUrl);
    const state = authorizationUrl.searchParams.get('state');
    const challenge = authorizationUrl.searchParams.get('code_challenge');
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(state).toEqual(expect.any(String));
    expect(challenge).toEqual(expect.any(String));

    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (String(url) === 'https://oauth.test/token') {
        expect(String(options?.body)).toContain('code_verifier=');
        return new Response(JSON.stringify({ access_token: 'provider-access-token' }), { status: 200 });
      }
      if (String(url) === 'https://oauth.test/userinfo') {
        return new Response(JSON.stringify({ sub: 'google-subject-1', email: 'oauth@example.com', email_verified: true, name: 'OAuth User' }), { status: 200 });
      }
      throw new Error(`Unexpected OAuth request: ${String(url)}`);
    });

    try {
      const callbacks = await Promise.all([
        request(app.getHttpServer()).get(`/auth/oauth/google/callback?code=code-1&state=${encodeURIComponent(state ?? '')}`),
        request(app.getHttpServer()).get(`/auth/oauth/google/callback?code=code-1&state=${encodeURIComponent(state ?? '')}`),
      ]);
      expect(callbacks.map((callback) => callback.status).sort()).toEqual([303, 400]);
      expect(callbacks.find((callback) => callback.status === 400)?.body).toEqual({
        error: { code: 'OAUTH_STATE_INVALID', message: expect.any(String) },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const stored = await app.get(DataSource).getRepository(OAuthState).findOneByOrFail({
        stateHash: createHash('sha256').update(state ?? '').digest('hex'),
      });
      expect(stored.usedAt).toBeInstanceOf(Date);
      expect(createHash('sha256').update(stored.codeVerifier).digest('base64url')).toBe(challenge);
      expect(authorizationUrl.toString()).not.toContain(stored.codeVerifier);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('rejects expired GitHub state before contacting GitHub and converges concurrent first links', async () => {
    const config = app.get(ConfigService);
    const auth = app.get(AuthService);
    const database = app.get(DataSource);
    const users = app.get(UsersService);
    config.set('OAUTH_ENABLED', true);
    config.set('OAUTH_GITHUB_CLIENT_ID', 'github-client');
    config.set('OAUTH_GITHUB_CLIENT_SECRET', 'github-secret');
    config.set('OAUTH_GITHUB_AUTHORIZATION_URL', 'https://github.test/authorize');
    config.set('OAUTH_GITHUB_TOKEN_URL', 'https://github.test/token');
    config.set('OAUTH_GITHUB_USERINFO_URL', 'https://github.test/user');
    config.set('OAUTH_GITHUB_REDIRECT_URI', 'https://api.test/auth/oauth/github/callback');

    const expiredState = 'expired-github-state';
    await database.getRepository(OAuthState).save({
      id: randomUUID(), provider: 'github', stateHash: createHash('sha256').update(expiredState).digest('hex'),
      codeVerifier: 'v'.repeat(86), expiresAt: new Date(Date.now() - 1_000), usedAt: null,
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      throw new Error('An expired OAuth state must not contact GitHub.');
    });
    await expect(auth.oauthCallback('github', expiredState, 'expired-code')).rejects.toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await database.getRepository(OAuthState).countBy({
      stateHash: createHash('sha256').update(expiredState).digest('hex'),
    })).toBe(0);

    const expiredOnStartHash = createHash('sha256').update('expired-before-start').digest('hex');
    await database.getRepository(OAuthState).save({
      id: randomUUID(), provider: 'github', stateHash: expiredOnStartHash,
      codeVerifier: 'u'.repeat(86), expiresAt: new Date(Date.now() - 5_000), usedAt: null,
    });

    const [first, second] = await Promise.all([auth.oauthStart('github'), auth.oauthStart('github')]);
    const states = [first, second].map(({ authorizationUrl }) => new URL(authorizationUrl).searchParams.get('state')!);
    expect(await database.getRepository(OAuthState).countBy({ stateHash: expiredOnStartHash })).toBe(0);
    const originalFindByEmail = users.findByEmail.bind(users);
    let pendingReads = 0;
    let releaseReads!: () => void;
    const bothReads = new Promise<void>((resolve) => { releaseReads = resolve; });
    const findByEmail = jest.spyOn(users, 'findByEmail').mockImplementation(async (...args) => {
      if (args[0] === 'first-link@example.com' && ++pendingReads <= 2) {
        if (pendingReads === 2) releaseReads();
        await bothReads;
      }
      return originalFindByEmail(...args);
    });
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url) === 'https://github.test/token') {
        expect(options?.method).toBe('POST');
        return new Response(JSON.stringify({ access_token: 'github-access' }), { status: 200 });
      }
      if (String(url) === 'https://github.test/user') {
        return new Response(JSON.stringify({ id: 100, login: 'first-link' }), { status: 200 });
      }
      if (String(url) === 'https://api.github.com/user/emails') {
        return new Response(JSON.stringify([{ email: 'first-link@example.com', primary: true, verified: true }]), { status: 200 });
      }
      throw new Error(`Unexpected OAuth request: ${String(url)}`);
    });
    try {
      const results = await Promise.all(states.map((state) => auth.oauthCallback('github', state, 'code')));
      expect(results).toHaveLength(2);
      expect(await database.getRepository(User).countBy({ email: 'first-link@example.com' })).toBe(1);
      expect(await database.getRepository(OAuthAccount).countBy({ provider: 'github', providerAccountId: '100' })).toBe(1);
    } finally {
      findByEmail.mockRestore();
      fetchMock.mockRestore();
    }
  });

  it('verifies raw Stripe signatures and persists each webhook delivery exactly once', async () => {
    const config = app.get(ConfigService);
    const owner = await registerAndLogin(app, { email: 'billing-owner@example.com', password: 'password123', name: 'Billing owner' });
    const organization = await request(app.getHttpServer())
      .post('/organizations')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: 'Webhook persistence', slug: 'webhook-persistence' })
      .expect(201);
    const stripeKey = 'sk_test_123456789012345678901234';
    const webhookSecret = 'whsec_webhook_persistence';
    config.set('STRIPE_SECRET_KEY', stripeKey);
    config.set('STRIPE_WEBHOOK_SECRET', webhookSecret);
    config.set('STRIPE_PRICE_PLANS', '{"price_pro":{"name":"pro","entitlements":{}}}');
    const payload = JSON.stringify({
      id: 'evt_webhook_persistence', object: 'event', type: 'checkout.session.completed',
      data: { object: { object: 'checkout.session', metadata: { organization_id: organization.body.id }, client_reference_id: organization.body.id, customer: 'cus_webhook_persistence' } },
    });
    const signature = new Stripe(stripeKey).webhooks.generateTestHeaderString({ payload, secret: webhookSecret });

    await request(app.getHttpServer()).post('/billing/webhooks/stripe').set('stripe-signature', signature).set('content-type', 'application/json').send(payload).expect(200, { accepted: true, duplicate: false });
    await request(app.getHttpServer()).post('/billing/webhooks/stripe').set('stripe-signature', signature).set('content-type', 'application/json').send(payload).expect(200, { accepted: true, duplicate: true });

    expect(await app.get(DataSource).getRepository(BillingWebhookEvent).countBy({ provider: 'stripe', providerEventId: 'evt_webhook_persistence' })).toBe(1);
    await expect(app.get(DataSource).getRepository(BillingCustomer).findOneByOrFail({ provider: 'stripe', providerCustomerId: 'cus_webhook_persistence' }))
      .resolves.toMatchObject({ organizationId: organization.body.id });
  });

  it('transfers organization ownership only to an active member and lets the previous owner leave', async () => {
    const owner = await registerAndLogin(app, { email: 'org-owner@example.com', password: 'password123', name: 'Owner' });
    const admin = await registerAndLogin(app, { email: 'org-admin@example.com', password: 'password123', name: 'Admin' });
    const member = await registerAndLogin(app, { email: 'org-member@example.com', password: 'password123', name: 'Member' });
    const organization = await request(app.getHttpServer())
      .post('/organizations')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: 'Ownership E2E', slug: 'ownership-e2e' })
      .expect(201);

    for (const invited of [
      { account: admin, email: 'org-admin@example.com', role: 'admin' },
      { account: member, email: 'org-member@example.com', role: 'member' },
    ] as const) {
      await request(app.getHttpServer())
        .post(`/organizations/${organization.body.id}/invitations`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: invited.email, role: invited.role })
        .expect(201);
      const invitation = deliveries.findLast((delivery) =>
        delivery.recipient === invited.email && delivery.subject.includes('Organization invitation'));
      const token = invitation?.text.match(/token: (\S+)/)?.[1];
      if (!token) throw new Error('Organization invitation token was not delivered');
      await request(app.getHttpServer())
        .post('/organizations/invitations/accept')
        .set('Authorization', `Bearer ${invited.account.accessToken}`)
        .send({ token })
        .expect(204);
    }

    await request(app.getHttpServer())
      .get(`/organizations/${organization.body.id}/audit-logs`)
      .set('Authorization', `Bearer ${member.accessToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .patch(`/organizations/${organization.body.id}/members/${admin.userId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ role: 'member' })
      .expect(204);

    for (const account of [admin, member]) {
      await request(app.getHttpServer())
        .post(`/organizations/${organization.body.id}/ownership/transfer`)
        .set('Authorization', `Bearer ${account.accessToken}`)
        .send({ userId: member.userId })
        .expect(403)
        .expect({ error: { code: 'INSUFFICIENT_ROLE', message: 'This organization role cannot perform that action.' } });
    }

    await request(app.getHttpServer())
      .delete('/users/me')
      .set('Authorization', `Bearer ${member.accessToken}`)
      .expect(204);
    for (const userId of [member.userId, randomUUID()]) {
      await request(app.getHttpServer())
        .post(`/organizations/${organization.body.id}/ownership/transfer`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ userId })
        .expect(409)
        .expect({ error: { code: 'OWNERSHIP_TARGET_NOT_ELIGIBLE', message: 'Ownership can only be transferred to an active organization member.' } });
    }

    await request(app.getHttpServer())
      .post(`/organizations/${organization.body.id}/ownership/transfer`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ userId: admin.userId })
      .expect(204);
    const transferredMembers = await request(app.getHttpServer())
      .get(`/organizations/${organization.body.id}/members`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(transferredMembers.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ user_id: owner.userId, role: 'admin' }),
      expect.objectContaining({ user_id: admin.userId, role: 'owner' }),
    ]));

    await request(app.getHttpServer())
      .delete(`/organizations/${organization.body.id}/members/${owner.userId}`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(204);
    await request(app.getHttpServer())
      .delete('/users/me')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .expect(204);
    const remainingMembers = await request(app.getHttpServer())
      .get(`/organizations/${organization.body.id}/members`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(remainingMembers.body.some((membership: { user_id: string }) => membership.user_id === owner.userId)).toBe(false);
    expect(remainingMembers.body.filter((membership: { role: string }) => membership.role === 'owner')).toHaveLength(1);

    const firstAuditPage = await request(app.getHttpServer())
      .get(`/organizations/${organization.body.id}/audit-logs?limit=2`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    expect(firstAuditPage.body.items).toHaveLength(2);
    expect(firstAuditPage.body.nextCursor).toEqual(expect.any(String));
    const secondAuditPage = await request(app.getHttpServer())
      .get(`/organizations/${organization.body.id}/audit-logs?limit=100&cursor=${firstAuditPage.body.nextCursor}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .expect(200);
    const auditItems = [...firstAuditPage.body.items, ...secondAuditPage.body.items];
    expect(new Set(auditItems.map((item: { id: string }) => item.id)).size).toBe(auditItems.length);
    expect(auditItems.map((item: { action: string }) => item.action)).toEqual(expect.arrayContaining([
      'organization.invitation.created',
      'organization.invitation.accepted',
      'organization.member.role_changed',
      'organization.ownership.transferred',
      'organization.member.removed',
    ]));
    const serializedAudit = JSON.stringify(auditItems);
    for (const delivery of deliveries) {
      const deliveredToken = delivery.text.match(/[?&]token=([^\s]+)/)?.[1] ?? delivery.text.match(/token: (\S+)/)?.[1];
      if (deliveredToken) expect(serializedAudit).not.toContain(decodeURIComponent(deliveredToken));
    }
    expect(serializedAudit).not.toMatch(/tokenHash|sessionId|providerCustomerId|paymentMethod|card/i);
  });

  it('matches the public organization and billing contract while retaining deprecated aliases', async () => {
    const configService = app.get(ConfigService);
    configService.set('STRIPE_SECRET_KEY', '');
    configService.set('STRIPE_WEBHOOK_SECRET', '');
    configService.set('STRIPE_PRICE_PLANS', '{"price_contract":{"name":"Pro","entitlements":{"api_calls":null}}}');
    const owner = await registerAndLogin(app, { email: 'contract-owner@example.com', password: 'password123', name: 'Contract owner' });
    const invited = await registerAndLogin(app, { email: 'contract-member@example.com', password: 'password123', name: 'Contract member' });
    const outside = await registerAndLogin(app, { email: 'outside@example.com', password: 'password123', name: 'Outside' });
    const http = app.getHttpServer();
    const ownerHeader = 'Bearer ' + owner.accessToken;
    const created = await request(http).post('/organizations').set('Authorization', ownerHeader).send({ name: 'Contract', slug: 'contract' }).expect(201);
    const organizationId = created.body.id;
    expect(created.body).toEqual({ id: expect.any(String), name: 'Contract', slug: 'contract' });
    await request(http).post('/organizations').set('Authorization', ownerHeader).send({ name: 'Duplicate', slug: 'contract' }).expect(409)
      .expect({ error: { code: 'SLUG_ALREADY_EXISTS', message: 'Organization slug is already in use.' } });
    await request(http).get('/organizations').set('Authorization', ownerHeader).expect(200, [created.body]);
    for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'limit=invalid', 'cursor=invalid']) {
      await request(http).get('/organizations/' + organizationId + '/audit-logs?' + query).set('Authorization', ownerHeader).expect(422)
        .expect({ error: { code: 'HTTP_422', message: 'The request payload is invalid.' } });
    }
    await request(http).get('/billing/organizations/not-a-uuid').set('Authorization', ownerHeader).expect(422);
    await request(http).post('/organizations/' + organizationId + '/ownership/transfer').set('Authorization', ownerHeader).send({}).expect(422);
    const canonical = '/billing/organizations/' + organizationId;
    const legacy = '/organizations/' + organizationId + '/billing';
    const snapshot = await request(http).get(canonical).set('Authorization', ownerHeader).expect(200);
    expect(snapshot.body).toEqual({ organizationId, provider: 'manual', plan: 'free', status: 'active', seats: 1, currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, entitlements: [], usage: [] });
    await request(http).get(legacy + '/subscription').set('Authorization', ownerHeader).expect(200, snapshot.body);
    const config = await request(http).get(canonical + '/configuration').set('Authorization', ownerHeader).expect(200);
    expect(config.body).toEqual({ configured: false, provider: 'stripe', usageMeterConfigured: false,
      plans: [{ priceId: 'price_contract', name: 'Pro', entitlements: { api_calls: null }, labels: {}, price: null }] });
    await request(http).get(legacy + '/configuration').set('Authorization', ownerHeader).expect(200, config.body);
    for (const path of [canonical, legacy]) {
      await request(http).post(path + '/checkout').set('Authorization', ownerHeader).send({ priceId: 'price_contract' }).expect(200, { configured: false, url: null, sessionId: null });
      await request(http).post(path + '/checkout').set('Authorization', ownerHeader).send({ price_id: 'price_contract' }).expect(200, { configured: false, url: null, sessionId: null });
      await request(http).post(path + '/portal').set('Authorization', ownerHeader).expect(200, { configured: false, url: null, reason: 'Stripe billing is not configured.' });
    }
    await request(http).get(canonical).set('Authorization', 'Bearer ' + outside.accessToken).expect(403)
      .expect({ error: { code: 'MEMBERSHIP_REQUIRED', message: 'Organization membership is required.' } });
    const invitationPath = '/organizations/' + organizationId + '/invitations';
    await request(http).post(invitationPath).set('Authorization', ownerHeader).send({ email: 'contract-member@example.com', role: 'owner' }).expect(400).expect({ error: { code: 'OWNER_ROLE_PROTECTED', message: 'Owner invitations are not permitted.' } });
    const invitation = await request(http).post(invitationPath).set('Authorization', ownerHeader).send({ email: 'contract-member@example.com' }).expect(201);
    expect(invitation.body).toEqual({ id: expect.any(String), accepted: false });
    const delivered = deliveries.findLast((message) => message.subject.includes('Organization invitation'));
    const token = delivered?.text.match(/token: (\S+)/)?.[1];
    expect(token).toBeDefined();
    await request(http).post(invitationPath).set('Authorization', ownerHeader).send({ email: 'contract-member@example.com' }).expect(201, invitation.body);
    const accepted = await request(http).post('/organizations/invitations/accept').set('Authorization', 'Bearer ' + invited.accessToken).send({ token }).expect(204);
    expect(accepted.text).toBe('');
    await request(http).post('/organizations/invitations/accept').set('Authorization', 'Bearer ' + invited.accessToken).send({ token }).expect(204);
    const members = await request(http).get('/organizations/' + organizationId + '/members').set('Authorization', ownerHeader).expect(200);
    const membership = members.body.find((item: { user_id: string }) => item.user_id === invited.userId);
    expect(membership).toEqual({ id: expect.any(String), user_id: invited.userId, email: 'contract-member@example.com', name: 'Contract member', role: 'member' });
    await request(http).get(canonical).set('Authorization', 'Bearer ' + invited.accessToken).expect(403)
      .expect({ error: { code: 'INSUFFICIENT_ROLE', message: 'This organization role cannot perform that action.' } });
    await request(http).patch('/organizations/' + organizationId + '/members/' + membership.id).set('Authorization', ownerHeader).send({ role: 'owner' }).expect(400).expect({ error: { code: 'OWNER_ROLE_PROTECTED', message: 'Owner role cannot be changed through this endpoint.' } });
    await request(http).patch('/organizations/' + organizationId + '/members/' + membership.id).set('Authorization', ownerHeader).send({ role: 'admin' }).expect(204);
    await request(http).get(canonical).set('Authorization', 'Bearer ' + invited.accessToken).expect(200);
    await request(http).delete('/organizations/' + organizationId + '/members/' + randomUUID()).set('Authorization', ownerHeader).expect(404)
      .expect(({ body }) => expect(body.error.code).toBe('MEMBERSHIP_NOT_FOUND'));
    const ownerMembership = members.body.find((item: { user_id: string }) => item.user_id === owner.userId);
    await request(http).delete('/organizations/' + organizationId + '/members/' + ownerMembership.id).set('Authorization', ownerHeader).expect(409)
      .expect({ error: { code: 'OWNER_REQUIRED', message: 'Transfer ownership before removing the owner.' } });
    await request(http).post('/users/me/deactivate').set('Authorization', ownerHeader).expect(409)
      .expect(({ body }) => expect(body.error.code).toBe('LAST_ACTIVE_OWNER'));
    await request(http).post('/users/me/deactivate').set('Authorization', 'Bearer ' + invited.accessToken).expect(204);
    await request(http).delete('/users/me').set('Authorization', 'Bearer ' + outside.accessToken).expect(204);
  });

  it('exposes the users recovery, password and verification routes from FastAPI', async () => {
    const credentials = { email: 'users-contract@example.com', password: 'password123', name: 'Users contract' };
    const account = await registerAndLogin(app, credentials);
    const http = app.getHttpServer();
    const token = tokenFrom(deliveries.at(-1)?.text);
    await request(http).patch('/users/me').set('Authorization', 'Bearer ' + account.accessToken).send({ name: null }).expect(200).expect(({ body }) => expect(body.name).toBe(credentials.name));
    const verified = await request(http).post('/users/email-verification/confirm').send({ token }).expect(200);
    expect(verified.body).toEqual({ id: account.userId, email: credentials.email, name: credentials.name, email_verified: true, is_active: true });
    await request(http).post('/users/email-verification/request').set('Authorization', 'Bearer ' + account.accessToken).expect(202, { accepted: true });
    for (const email of [credentials.email, 'missing@example.com']) {
      await request(http).post('/users/password-reset/request').send({ email }).expect(202, { accepted: true });
    }
    const resetToken = tokenFrom(deliveries.at(-1)?.text);
    await request(http).post('/users/password-reset/confirm').send({ token: resetToken, new_password: 'next-password1' }).expect(204);
    await request(http).post('/users/password-reset/confirm').send({ token: resetToken, newPassword: 'next-password1' }).expect(400)
      .expect({ error: { code: 'INVALID_RESET_TOKEN', message: 'Reset token is invalid or expired.' } });
    const login = await request(http).post('/auth/login').send({ email: credentials.email, password: 'next-password1' }).expect(200);
    expect(login.body).toEqual({ accessToken: expect.any(String), access_token: login.body.accessToken, token_type: 'bearer', expires_in: 900, user: verified.body });
    await request(http).post('/users/me/password').set('Authorization', 'Bearer ' + login.body.accessToken).send({ current_password: 'next-password1', new_password: 'last-password1' }).expect(204);
    await request(http).post('/auth/login').send({ email: credentials.email, password: 'last-password1' }).expect(200);
    await request(http).post('/users/email-verification/confirm').send({ token }).expect(400)
      .expect({ error: { code: 'INVALID_VERIFICATION_TOKEN', message: 'Verification token is invalid or expired.' } });
  });

  it('supports the redirect-based OAuth start route without removing the JSON route', async () => {
    const config = app.get(ConfigService);
    config.set('OAUTH_ENABLED', true);
    config.set('OAUTH_GOOGLE_CLIENT_ID', 'google-client');
    config.set('OAUTH_GOOGLE_CLIENT_SECRET', 'google-secret');
    config.set('OAUTH_GOOGLE_REDIRECT_URI', 'https://app.example/auth/oauth/google/callback');
    const http = app.getHttpServer();
    const redirect = await request(http).get('/auth/oauth/google/start').expect(307);
    const url = new URL(redirect.headers.location);
    expect(url.searchParams.get('client_id')).toBe('google-client');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toEqual(expect.any(String));
    await request(http).get('/auth/oauth/google').expect(200).expect(({ body }) => expect(body.authorizationUrl).toEqual(expect.any(String)));
    await request(http).get('/auth/oauth/google/callback').expect(422).expect({ error: { code: 'HTTP_422', message: 'The request payload is invalid.' } });
  });

  afterEach(async () => {
    await app?.close();
  });
});

function cookieValues(response: request.Response): { refresh: string; csrf: string; header: string } {
  const cookies = response.headers['set-cookie'];
  const values = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
  const refresh = cookieValue(values, 'refresh_token');
  const csrf = cookieValue(values, 'csrf_token');
  return { refresh, csrf, header: `refresh_token=${refresh}; csrf_token=${csrf}` };
}

function cookieValue(cookies: string[], name: string): string {
  const value = cookies.find((cookie) => cookie.startsWith(`${name}=`))?.split(';', 1)[0].slice(name.length + 1);
  if (!value) throw new Error(`${name} cookie was not set`);
  return value;
}

function tokenFrom(text: string | undefined): string {
  const value = text?.match(/[?&]token=([^\s]+)/)?.[1];
  if (!value) throw new Error('A one-time token was not delivered');
  return decodeURIComponent(value);
}

function loginPayload(credentials: { email: string; password: string }): { email: string; password: string } {
  return { email: credentials.email, password: credentials.password };
}

async function registerAndLogin(
  app: INestApplication<App>,
  credentials: { email: string; password: string; name: string },
): Promise<{ userId: string; accessToken: string }> {
  const registration = await request(app.getHttpServer()).post('/auth/register').send(credentials).expect(201);
  const login = await request(app.getHttpServer()).post('/auth/login').send(loginPayload(credentials)).expect(200);
  return { userId: registration.body.id, accessToken: login.body.accessToken };
}

async function resetDatabase(dataSource: DataSource): Promise<void> {
  if (dataSource.options.type === 'postgres') {
    await dataSource.query('TRUNCATE TABLE "billing_webhook_events", "oauth_states", "users" RESTART IDENTITY CASCADE');
    return;
  }
  await dataSource.synchronize(true);
}
