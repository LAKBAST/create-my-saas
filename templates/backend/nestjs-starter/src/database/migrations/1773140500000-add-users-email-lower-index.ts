import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUsersEmailLowerIndex1773140500000 implements MigrationInterface {
  name = 'AddUsersEmailLowerIndex1773140500000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE INDEX "IDX_users_email_lower" ON "users" (LOWER("email"))');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX "IDX_users_email_lower"');
  }
}
