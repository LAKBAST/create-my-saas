import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { createApp } from '../src/app.js';
import { AuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { PostgresSessionRepository } from '../src/db/postgres-repository.js';
import type { StoredUser } from '../src/types.js';

const databaseUrl = process.env.DATABASE_URL;
const integration = databaseUrl && databaseUrl !== 'postgresql://unused' ? test : test.skip;

integration('a password change cannot overwrite a concurrent OAuth verification', { timeout: 15_000 }, async () => {
  const applicationName = `change-race-${randomUUID()}`;
  const sql = postgres(databaseUrl!, { max: 4, connection: { application_name: applicationName } });
  const config = loadConfig({
    APP_ENV: 'test', NODE_ENV: 'test', DATABASE_URL: databaseUrl, RATE_LIMIT_ENABLED: 'false',
    FRONTEND_URL: 'http://localhost:3000', CORS_ORIGINS: 'http://localhost:3000',
    SECRET_KEY: 'test-secret-that-is-long-enough-for-validation',
  });
  const emailSender = { send: async () => {} };
  const repository = new PostgresSessionRepository(sql);
  const auth = new AuthService(config, repository, emailSender);
  const app = await createApp({ config, repository, databaseReady: async () => {}, emailSender });
  const email = `${applicationName}@example.com`;
  let release!: () => void;
  const resume = new Promise<void>((resolve) => { release = resolve; });
  let ready!: () => void;
  const paused = new Promise<void>((resolve) => { ready = resolve; });
  let linking: Promise<{ accessToken: string; refreshToken: string }> | undefined;
  let change: ReturnType<typeof request> | undefined;
  const request = async (url: string, payload: object, accessToken?: string) => app.inject({
    method: 'POST', url, payload, headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
  });
  try {
    const user = await auth.register({ email, name: 'Race', password: 'password123' });
    const attacker = await auth.login(email, 'password123');

    // Hold OAuth before it commits the cleared password, with the user row locked.
    const pausingRepository = new PostgresSessionRepository({
      begin: (work: (transaction: postgres.TransactionSql) => Promise<unknown>) => sql.begin(async (transaction) => {
        const result = await work(transaction);
        ready();
        await resume;
        return result;
      }),
    } as unknown as postgres.Sql);
    const oauthRepository = new PostgresSessionRepository(sql);
    oauthRepository.secureUnverifiedOAuthUser = (userId) => pausingRepository.secureUnverifiedOAuthUser(userId);
    linking = (new AuthService(config, oauthRepository, emailSender) as unknown as {
      completeOAuthSession: (user: StoredUser) => NonNullable<typeof linking>;
    }).completeOAuthSession(user);
    await Promise.race([paused, linking.then(() => { throw new Error('OAuth did not pause before commit.'); })]);

    change = request('/auth/password/change', { currentPassword: 'password123', newPassword: 'attacker-pass2' }, attacker.accessToken);
    const deadline = Date.now() + 5000;
    for (;;) {
      const waiting = await sql`select 1 from pg_stat_activity
        where application_name = ${applicationName} and wait_event_type = 'Lock'`;
      if (waiting.length) break;
      if (Date.now() > deadline) throw new Error('The password change did not wait for OAuth.');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release();
    const [owner, changed] = await Promise.all([linking, change]);

    assert.equal(changed.statusCode, 401);
    assert.equal(changed.json().error.code, 'INVALID_CREDENTIALS');
    const current = await repository.findUserById(user.id);
    assert.equal(current?.passwordHash, null);
    assert.equal(current?.emailVerified, true);
    for (const password of ['password123', 'attacker-pass2']) {
      assert.equal((await request('/auth/login', { email, password })).statusCode, 401);
    }
    assert.equal((await auth.currentUser(`Bearer ${owner.accessToken}`)).id, user.id);
    await auth.refresh(owner.refreshToken);
  } finally {
    release();
    await Promise.allSettled([linking, change]);
    await app.close();
    await sql`delete from users where email = ${email}`;
    await sql.end();
  }
});
