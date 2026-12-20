import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { PostgresSessionRepository } from '../src/db/postgres-repository.js';

const databaseUrl = process.env.DATABASE_URL;
const integration = databaseUrl && databaseUrl !== 'postgresql://unused' ? test : test.skip;

integration('PostgreSQL OAuth states prune expired rows on create and consume while keeping active rows', async () => {
  const sql = postgres(databaseUrl!, { ssl: false });
  const repository = new PostgresSessionRepository(sql);
  const expiredOnStartId = randomUUID();
  const expiredOnConsumeId = randomUUID();
  const activeId = randomUUID();
  const activeHash = createHash('sha256').update(`active-${activeId}`).digest('hex');

  try {
    await sql`
      insert into oauth_states (id, provider, state_hash, code_verifier, expires_at)
      values (
        ${expiredOnStartId},
        'google',
        ${createHash('sha256').update(`expired-start-${expiredOnStartId}`).digest('hex')},
        ${'v'.repeat(86)},
        ${new Date(Date.now() - 5_000)}
      )
    `;

    await repository.createOAuthState({
      id: activeId,
      provider: 'google',
      stateHash: activeHash,
      codeVerifier: 'a'.repeat(86),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });

    const afterCreate = await sql<{ id: string }[]>`
      select id from oauth_states where id in (${expiredOnStartId}, ${activeId})
    `;
    assert.deepEqual(afterCreate.map((row) => row.id), [activeId]);

    await sql`
      insert into oauth_states (id, provider, state_hash, code_verifier, expires_at)
      values (
        ${expiredOnConsumeId},
        'google',
        ${createHash('sha256').update(`expired-consume-${expiredOnConsumeId}`).digest('hex')},
        ${'w'.repeat(86)},
        ${new Date(Date.now() - 5_000)}
      )
    `;

    const expiredConsumed = await repository.consumeOAuthState(
      'google',
      createHash('sha256').update(`expired-consume-${expiredOnConsumeId}`).digest('hex'),
    );
    assert.equal(expiredConsumed, undefined);

    const remainingExpired = await sql<{ id: string }[]>`
      select id from oauth_states where id = ${expiredOnConsumeId}
    `;
    assert.equal(remainingExpired.length, 0);

    const activeConsumed = await repository.consumeOAuthState('google', activeHash);
    assert.equal(activeConsumed?.id, activeId);
    assert.ok(activeConsumed?.usedAt instanceof Date);
  } finally {
    await sql`delete from oauth_states where id in (${expiredOnStartId}, ${expiredOnConsumeId}, ${activeId})`;
    await sql.end();
  }
});
