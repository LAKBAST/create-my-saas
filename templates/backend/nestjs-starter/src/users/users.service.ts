import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { AppError } from '../common/errors/app.error';
import { User } from './user.entity';
import { Membership } from '../organizations/membership.entity';
import { Organization } from '../organizations/organization.entity';
import { Subscription } from '../billing/subscription.entity';
import { ensurePersonalWorkspace, ProductModel } from '../workspaces/personal-workspace';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly config: ConfigService = new ConfigService(),
  ) {}

  async findByEmail(email: string, includePassword = false): Promise<User | null> {
    const query = this.users
      .createQueryBuilder('user')
      .where('LOWER(user.email) = LOWER(:email)', { email });

    if (includePassword) {
      query.addSelect('user.passwordHash');
    }
    return query.getOne();
  }

  findById(id: string): Promise<User | null> {
    return this.users.findOneBy({ id });
  }

  async findActiveById(id: string): Promise<User> {
    const user = await this.findById(id);
    if (!user) {
      throw new AppError('USER_NOT_FOUND', 'User not found.', 404);
    }
    if (!user.isActive) {
      throw new AppError('USER_INACTIVE', 'The user account is inactive.', 403);
    }
    return user;
  }

  async create(values: Pick<User, 'email' | 'name' | 'passwordHash'>): Promise<User> {
    const model = this.config.get<ProductModel>('PRODUCT_MODEL', 'teams');
    if (model === 'teams') return this.users.save(this.users.create(values));
    return this.dataSource.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const user = await users.save(users.create(values));
      await ensurePersonalWorkspace(manager, user, model, this.dataSource.options.type === 'postgres');
      return user;
    });
  }

  async updateProfile(user: User, values: Partial<Pick<User, 'name'>>): Promise<User> {
    if (values.name !== undefined) user.name = values.name;
    return this.users.save(user);
  }

  async updatePassword(user: User, passwordHash: string): Promise<void> {
    await this.users.update(user.id, { passwordHash });
  }

  async deactivate(user: User): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const userQuery = manager.getRepository(User).createQueryBuilder('user').where('user.id = :userId', { userId: user.id });
      // Same order and lock mode as transferOwnership, for the same reason.
      if (this.dataSource.options.type !== 'sqljs') userQuery.setLock('for_no_key_update');
      const lockedUser = await userQuery.getOne();
      if (!lockedUser?.isActive) throw new AppError('USER_INACTIVE', 'The user account is inactive.', 403);
      const personal = await manager.getRepository(Organization).findOneBy({ personalOwnerUserId: user.id });
      if (personal) {
        const subscription = await manager.getRepository(Subscription).findOneBy({ organizationId: personal.id });
        if (subscription?.provider === 'stripe' && subscription.providerSubscriptionId && !['canceled', 'incomplete_expired'].includes(subscription.status) && !subscription.cancelAtPeriodEnd) {
          throw new AppError('ACTIVE_PERSONAL_SUBSCRIPTION', 'Schedule cancellation of the personal subscription in the billing portal before deactivating this account.', 409);
        }
      }

      const membershipQuery = manager.getRepository(Membership).createQueryBuilder('membership')
        .innerJoin(Organization, 'ownedOrganization', 'ownedOrganization.id = membership.organization_id AND ownedOrganization.personal_owner_user_id IS NULL')
        .where('membership.user_id = :userId AND membership.role = :role', { userId: user.id, role: 'owner' });
      const ownedMemberships = await membershipQuery.getMany();
      const organizationIds = [...new Set(ownedMemberships.map((membership) => membership.organizationId))].sort();
      if (organizationIds.length) {
        const organizationsQuery = manager.getRepository(Organization).createQueryBuilder('organization')
          .where('organization.id IN (:...organizationIds)', { organizationIds })
          .orderBy('organization.id', 'ASC');
        if (this.dataSource.options.type !== 'sqljs') organizationsQuery.setLock('pessimistic_write');
        await organizationsQuery.getMany();
      }
      for (const membership of ownedMemberships) {
        const activeOwners = manager.getRepository(Membership).createQueryBuilder('membership')
          .innerJoin(User, 'owner', 'owner.id = membership.user_id')
          .where('membership.organization_id = :organizationId AND membership.role = :role AND owner.is_active = true', { organizationId: membership.organizationId, role: 'owner' });
        if (await activeOwners.getCount() <= 1) {
          throw new AppError('LAST_ACTIVE_OWNER', 'Transfer ownership to another active user before deactivating this account.', 409);
        }
      }
      await manager.getRepository(User).update(lockedUser.id, { isActive: false, deactivatedAt: new Date() });
    });
  }

  save(user: User): Promise<User> { return this.users.save(user); }
}
