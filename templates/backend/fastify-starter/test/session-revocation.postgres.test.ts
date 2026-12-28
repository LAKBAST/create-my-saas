import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { AuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { PostgresSessionRepository } from '../src/db/postgres-repository.js';
import type { StoredUser } from '../src/types.js';

const databaseUrl = process.env.DATABASE_URL;
const integration = databaseUrl && databaseUrl !== 'postgresql://unused' ? test : test.skip;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** Holds every transaction of the returned client before it commits. */
function pauseBeforeCommit(sql: postgres.Sql, reached: () => void, resume: Promise<void>): postgres.Sql {
  return new Proxy(sql, {
    get: (target, property, receiver) => property !== 'begin' ? Reflect.get(target, property, receiver)
      : (work: (transaction: postgres.TransactionSql) => Promise<unknown>) => target.begin(async (transaction) => {
        const result = await work(transaction);
        reached();
        await resume;
        return result;
      }),
  });
}

async function setup() {
  const applicationName = `revocation-${randomUUID()}`;
  const sql = postgres(databaseUrl!, { max: 5, connection: { application_name: applicationName } });
  const config = loadConfig({
    APP_ENV: 'test', NODE_ENV: 'test', DATABASE_URL: databaseUrl, RATE_LIMIT_ENABLED: 'false',
    FRONTEND_URL: 'http://localhost:3000', CORS_ORIGINS: 'http://localhost:3000',
    SECRET_KEY: 'test-secret-that-is-long-enough-for-validation',
  });
  const messages: string[] = [];
  const service = (repository: PostgresSessionRepository) => new AuthService(config, repository, {
    send: async (_recipient, _subject, text) => { messages.push(text); },
  });
  const email = `${applicationName}@example.com`;
  const auth = service(new PostgresSessionRepository(sql));
  const user = await auth.register({ email, name: 'Race', password: 'password123' });
  return {
    sql, service, auth, email, user,
    lastToken: () => new URL(messages.at(-1)!.match(/https?:\/\/\S+/)![0]).searchParams.get('token')!,
    /** Waits until `done` holds or one of this test's queries waits for a lock. */
    waitFor: async (done: () => boolean) => {
      const deadline = Date.now() + 5000;
      while (!done()) {
        const waiting = await sql`select 1 from pg_stat_activity
          where application_name = ${applicationName} and wait_event_type = 'Lock'`;
        if (waiting.length) return;
        if (Date.now() > deadline) throw new Error('Neither the expected step nor a lock wait happened.');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    activeSessions: async () => (await sql`
      select id from browser_sessions where user_id = ${user.id} and revoked_at is null
    `).length,
    close: async () => {
      await sql`delete from users where email = ${email}`;
      await sql.end();
    },
  };
}

integration('a password reset revokes a session refreshed while it runs', { timeout: 15_000 }, async () => {
  const context = await setup();
  const { sql, service, auth, email, waitFor } = context;
  const [saved, revoke, release] = [gate(), gate(), gate()];
  let rotated = false;
  let resetDone = false;
  let reset: Promise<void> | undefined;
  let rotation: ReturnType<AuthService['refresh']> | undefined;
  try {
    const stolen = await auth.login(email, 'password123');
    await auth.requestPasswordReset(email);

    // Hold the reset once the new password is written, before its sessions end:
    // at the separate revocation if there is one, otherwise at the commit.
    const resetRepository = new PostgresSessionRepository(pauseBeforeCommit(sql, saved.open, revoke.opened));
    resetRepository.revokeSessionsForUser = async (userId) => {
      saved.open();
      await revoke.opened;
      await new PostgresSessionRepository(sql).revokeSessionsForUser(userId);
    };
    reset = service(resetRepository).confirmPasswordReset(context.lastToken(), 'new-password2')
      .finally(() => { resetDone = true; });
    await Promise.race([saved.opened, reset.then(() => { throw new Error('The reset did not pause.'); })]);

    const pausedSql = pauseBeforeCommit(sql, () => { rotated = true; }, release.opened);
    rotation = service(new PostgresSessionRepository(pausedSql)).refresh(stolen.refreshToken);
    rotation.catch(() => {});
    // Either the refresh waits for the reset, or it is about to commit a
    // session the reset cannot see.
    await waitFor(() => rotated);
    revoke.open();
    await waitFor(() => resetDone);
    release.open();
    await reset;

    await assert.rejects(rotation, { statusCode: 401, code: 'INVALID_REFRESH_TOKEN' });
    assert.equal(await context.activeSessions(), 0);
    await assert.rejects(auth.login(email, 'password123'), { statusCode: 401 });
    const owner = await auth.login(email, 'new-password2');
    // Replaying the revoked token must not end the owner's new session.
    await assert.rejects(auth.refresh(stolen.refreshToken), { statusCode: 401, code: 'INVALID_REFRESH_TOKEN' });
    await auth.refresh(owner.refreshToken);
  } finally {
    revoke.open();
    release.open();
    await Promise.allSettled([reset, rotation]);
    await context.close();
  }
});

integration('a token revoked by OAuth does not end the owner\'s new session', { timeout: 15_000 }, async () => {
  const context = await setup();
  const { auth, email, user } = context;
  try {
    const attacker = await auth.login(email, 'password123');
    const owner = await (auth as unknown as {
      completeOAuthSession: (user: StoredUser) => Promise<{ accessToken: string; refreshToken: string }>;
    }).completeOAuthSession(user);

    await assert.rejects(auth.refresh(attacker.refreshToken), { statusCode: 401, code: 'INVALID_REFRESH_TOKEN' });
    const next = await auth.refresh(owner.refreshToken);
    // A rotated token coming back is still a replay and ends every session.
    await assert.rejects(auth.refresh(owner.refreshToken), { statusCode: 401, code: 'REFRESH_TOKEN_REUSED' });
    await assert.rejects(auth.refresh(next.refreshToken), { statusCode: 401, code: 'INVALID_REFRESH_TOKEN' });
    assert.equal(await context.activeSessions(), 0);
  } finally {
    await context.close();
  }
});

integration('two concurrent refreshes of one token count as a replay', { timeout: 15_000 }, async () => {
  const context = await setup();
  const { auth, email } = context;
  try {
    const { refreshToken } = await auth.login(email, 'password123');
    const outcomes = await Promise.allSettled([auth.refresh(refreshToken), auth.refresh(refreshToken)]);
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    assert.deepEqual(rejected.map((outcome) => outcome.reason.code), ['REFRESH_TOKEN_REUSED']);
    assert.equal(await context.activeSessions(), 0);
  } finally {
    await context.close();
  }
});

integration('a replay ends a session whose rotation has not committed yet', { timeout: 15_000 }, async () => {
  const context = await setup();
  const { sql, service, auth, email, waitFor } = context;
  const release = gate();
  let rotated = false;
  let replayDone = false;
  let rotation: ReturnType<AuthService['refresh']> | undefined;
  let replay: ReturnType<AuthService['refresh']> | undefined;
  try {
    const original = await auth.login(email, 'password123');
    const current = await auth.refresh(original.refreshToken);
    const pausedSql = pauseBeforeCommit(sql, () => { rotated = true; }, release.opened);
    rotation = service(new PostgresSessionRepository(pausedSql)).refresh(current.refreshToken);
    while (!rotated) await new Promise((resolve) => setTimeout(resolve, 5));
    replay = auth.refresh(original.refreshToken).finally(() => { replayDone = true; });
    replay.catch(() => {});
    await waitFor(() => replayDone);
    release.open();

    await rotation;
    await assert.rejects(replay, { statusCode: 401, code: 'REFRESH_TOKEN_REUSED' });
    assert.equal(await context.activeSessions(), 0);
  } finally {
    release.open();
    await Promise.allSettled([rotation, replay]);
    await context.close();
  }
});
