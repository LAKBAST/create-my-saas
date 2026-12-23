import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { jest } from '@jest/globals';
import { AppModule } from '../src/app.module';
import { AuditLogService } from '../src/audit/audit-log.service';
import { SecureEmailService } from '../src/auth/secure-email.service';
import { Membership } from '../src/organizations/membership.entity';
import { Organization } from '../src/organizations/organization.entity';
import { OrganizationsService } from '../src/organizations/organizations.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';

// Row locks only exist in PostgreSQL: sql.js runs one transaction at a time.
(process.env.POSTGRES_INTEGRATION_TESTS === '1' ? describe : describe.skip)('Organization locks (PostgreSQL)', () => {
  let app: INestApplication;
  let database: DataSource;
  let organizations: OrganizationsService;
  let users: Record<'owner' | 'admin' | 'member', User>;
  let organization: Organization;

  beforeEach(async () => {
    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SecureEmailService)
      .useValue({ send: async () => {} })
      .compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    database = app.get(DataSource);
    organizations = app.get(OrganizationsService);
    await database.query('TRUNCATE TABLE "users", "organizations" RESTART IDENTITY CASCADE');
    const create = (name: string) => app.get(UsersService).create({ email: `${name}@example.com`, name, passwordHash: null });
    users = { owner: await create('owner'), admin: await create('admin'), member: await create('member') };
    organization = await organizations.create(users.owner, 'Locks');
    const memberships = database.getRepository(Membership);
    for (const role of ['admin', 'member'] as const) {
      await memberships.save(memberships.create({ organizationId: organization.id, userId: users[role].id, role }));
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  // Runs `first` up to its audit event, whose foreign key needs the actor's user
  // row, and continues only when `second` is waiting for a lock `first` holds.
  async function interleave(first: () => Promise<unknown>, second: () => Promise<unknown>) {
    const audit = app.get(AuditLogService);
    const record = audit.record.bind(audit);
    let ready!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { ready = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    jest.spyOn(audit, 'record').mockImplementationOnce(async (...args: Parameters<typeof record>) => {
      ready();
      await resume;
      return record(...args);
    });
    const pending = [first()];
    try {
      await Promise.race([paused, pending[0].then(() => { throw new Error('The first operation did not record an audit event.'); })]);
      pending.push(second());
      const deadline = Date.now() + 5000;
      for (;;) {
        const rows: unknown[] = await database.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (rows.length) break;
        if (Date.now() > deadline) throw new Error('The second operation did not wait for the first one.');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
      await Promise.allSettled(pending);
    }
    return Promise.allSettled(pending);
  }

  it.each([
    ['a role change', () => organizations.changeRole(organization.id, users.owner.id, users.member.id, 'admin')],
    ['a member removal', () => organizations.removeMember(organization.id, users.owner.id, users.member.id)],
    ['an invitation', () => organizations.invite(organization.id, users.owner.id, 'new@example.com', 'member')],
  ])('completes %s and an ownership transfer by the same owner', async (_name, operation) => {
    const outcomes = await interleave(operation, () => organizations.transferOwnership(organization.id, users.owner.id, users.admin.id));

    expect(outcomes).toEqual([expect.objectContaining({ status: 'fulfilled' }), expect.objectContaining({ status: 'fulfilled' })]);
    const owners = await database.getRepository(Membership).findBy({ organizationId: organization.id, role: 'owner' });
    expect(owners.map((membership) => membership.userId)).toEqual([users.admin.id]);
  }, 15_000);

  it('completes a role change while the last owner tries to deactivate the account', async () => {
    const outcomes = await interleave(
      () => organizations.changeRole(organization.id, users.owner.id, users.member.id, 'admin'),
      () => app.get(UsersService).deactivate(users.owner),
    );

    expect(outcomes[0].status).toBe('fulfilled');
    expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: { code: 'LAST_ACTIVE_OWNER' } });
  }, 15_000);
});
