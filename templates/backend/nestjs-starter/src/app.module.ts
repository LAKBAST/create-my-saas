import { extensionModules } from './extensions/modules.generated';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { AuthModule } from './auth/auth.module';
import { RequestContextMiddleware } from './common/middleware/request-context.middleware';
import { DatabaseModule } from './database/database.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { OrganizationsModule } from './organizations/organizations.module';
import { BillingModule } from './billing/billing.module';
import { ReadinessService } from './common/readiness/readiness.service';
import { RateLimitGuard } from './common/rate-limit/rate-limit.guard';
import { AdminModule } from './admin/admin.module';
import { WorkspacesController } from './workspaces/workspaces.controller';

import { validateEnvironment } from './config';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnvironment,
    }),
    DatabaseModule,
    AuthModule,
    OrganizationsModule,
    BillingModule,
    AdminModule,
    ...extensionModules,
  ],
  controllers: [AppController, WorkspacesController],
  providers: [AppService, ReadinessService, { provide: APP_GUARD, useClass: RateLimitGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
