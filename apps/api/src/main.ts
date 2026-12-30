import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { setupSwagger } from './config/swagger.config';
import { GlobalExceptionFilter } from './common/filters/http-exception.filter';
import { AppConfig } from './config/app.config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  const appConfig = configService.get<AppConfig>('app', { infer: true });

  if (!appConfig) {
    throw new Error('Application configuration is missing');
  }

  const { port, cors, swagger, trustProxyHops } = appConfig;

  // Trust proxy solo la cantidad configurada de hops (0 = sin proxy, cliente directo).
  // Evita que un cliente forje X-Forwarded-For y bypasee el rate limiting.
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', trustProxyHops);

  // Security headers
  app.use(helmet());

  // Hunter DataForward puede enviar el JSON sin `Content-Type: application/json`: los cuerpos
  // text/* se aceptan como texto y el controlador del webhook los parsea.
  app.useBodyParser('text', { type: 'text/*', limit: '256kb' });

  app.enableCors({
    origin: cors.origins,
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new GlobalExceptionFilter());

  setupSwagger(app, swagger.enabled, swagger.path);

  // SIGTERM (docker stop, redespliegue): termina las solicitudes en curso y cierra la base. Como PID 1 del
  // contenedor, sin este manejador Node ignora la señal y Docker lo mata a los 10 s.
  app.enableShutdownHooks();

  const server = await app.listen(port);
  // Mayor que los 2 min que Caddy conserva sus conexiones ociosas: si Node las cierra antes (5 s por
  // defecto), el proxy puede reutilizar una recién cerrada y devolver 502 (p. ej. al webhook).
  server.keepAliveTimeout = 125_000;
  server.headersTimeout = 130_000;
}

bootstrap();
