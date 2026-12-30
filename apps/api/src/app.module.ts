import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerModule } from "@nestjs/throttler";
import { appConfig, AppConfig } from "./config/app.config";
import { PrismaModule } from "./database/prisma.module";
import { HealthModule } from "./modules/health/health.module";
import { AuthModule } from "./modules/auth/auth.module";
import { AuditLogsModule } from "./modules/audit-logs/audit-logs.module";
import { StopsModule } from "./modules/stops/stops.module";
import { VehiclesModule } from "./modules/vehicles/vehicles.module";
import { DriversModule } from "./modules/drivers/drivers.module";
import { CalendarModule } from "./modules/calendar/calendar.module";
import { OperationalModule } from "./modules/operational/operational.module";
import { TrackingModule } from "./modules/tracking/tracking.module";
import { AdminModule } from "./modules/admin/admin.module";
import { JwtAuthGuard } from "./common/guards/jwt-auth.guard";
import { RolesGuard } from "./common/guards/roles.guard";
import { AppThrottlerGuard } from "./common/guards/app-throttler.guard";
import { MemoryThrottlerStorage } from "./common/throttling/memory-throttler.storage";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: process.env.API_ENV_FILE ?? ".env",
      load: [appConfig],
    }),
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig>) => {
        const app = configService.get<AppConfig>("app", { infer: true });
        const throttle = app?.throttle;

        return {
          storage: new MemoryThrottlerStorage(),
          throttlers: [
            {
              ttl: throttle?.ttl ?? 60000,
              limit: throttle?.limit ?? 60,
            },
          ],
        };
      },
    }),
    PrismaModule,
    HealthModule,
    AuthModule,
    AuditLogsModule,
    StopsModule,
    VehiclesModule,
    DriversModule,
    CalendarModule,
    OperationalModule,
    TrackingModule,
    AdminModule,
  ],
  // El orden importa: primero se verifica la sesión, después se cuenta la solicitud (por usuario, o por
  // IP si la ruta es pública) y al final se comprueba el rol, para que los 403 también cuenten.
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: AppThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
})
export class AppModule {}
