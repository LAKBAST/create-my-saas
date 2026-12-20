import assert from 'node:assert/strict';
import test from 'node:test';
import type { Config } from '../src/config.js';
import { RateLimiter } from '../src/rate-limit.js';

const memoryConfig: Config = {
  PRODUCT_MODEL: 'individual',
  APP_ENV: 'test', NODE_ENV: 'test', environment: 'test', PORT: 3002, DATABASE_URL: 'postgresql://unused', DATABASE_SSL: false,
  FRONTEND_URL: 'http://localhost:3000', CORS_ORIGINS: 'http://localhost:3000',
  SECRET_KEY: 'test-secret-that-is-long-enough-for-validation',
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

type InspectableRateLimiter = { buckets: Map<string, unknown> };

test('in-memory rate limiter purges expired entries after the window and keeps enforcing limits', async (t) => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const limiter = new RateLimiter(memoryConfig);
  const buckets = (limiter as unknown as InspectableRateLimiter).buckets;

  assert.equal(await limiter.consume('ip:short', { limit: 1, windowSeconds: 10 }), 'allowed');
  assert.equal(await limiter.consume('ip:short', { limit: 1, windowSeconds: 10 }), 'limited');
  assert.equal(await limiter.consume('ip:long', { limit: 1, windowSeconds: 60 }), 'allowed');
  assert.deepEqual([...buckets.keys()], ['ip:short', 'ip:long']);

  now = 111_000;
  assert.equal(await limiter.consume('ip:other', { limit: 1, windowSeconds: 10 }), 'allowed');
  assert.equal(buckets.has('ip:short'), false);
  assert.equal(buckets.has('ip:long'), true);
  assert.equal(buckets.has('ip:other'), true);

  assert.equal(await limiter.consume('ip:short', { limit: 1, windowSeconds: 10 }), 'allowed');
  assert.equal(await limiter.consume('ip:short', { limit: 1, windowSeconds: 10 }), 'limited');
});

test('in-memory rate limiter caps entries with LRU eviction', async (t) => {
  const now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const capped = new RateLimiter(memoryConfig, 3);
  const cappedBuckets = (capped as unknown as InspectableRateLimiter).buckets;

  assert.equal(await capped.consume('k1', { limit: 5, windowSeconds: 60 }), 'allowed');
  assert.equal(await capped.consume('k2', { limit: 5, windowSeconds: 60 }), 'allowed');
  assert.equal(await capped.consume('k3', { limit: 5, windowSeconds: 60 }), 'allowed');
  assert.equal(await capped.consume('k1', { limit: 5, windowSeconds: 60 }), 'allowed');
  assert.equal(await capped.consume('k4', { limit: 5, windowSeconds: 60 }), 'allowed');
  assert.deepEqual([...cappedBuckets.keys()], ['k3', 'k1', 'k4']);

  const defaultLimiter = new RateLimiter(memoryConfig);
  const defaultBuckets = (defaultLimiter as unknown as InspectableRateLimiter).buckets;
  for (let index = 0; index < 10_050; index += 1) {
    await defaultLimiter.consume(`ip:${index}`, { limit: 5, windowSeconds: 60 });
  }
  assert.equal(defaultBuckets.size, 10_000);
});
