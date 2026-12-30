import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as request from 'supertest';
import { GlobalExceptionFilter } from '../../src/common/filters/http-exception.filter';
import { PrismaService } from '../../src/database/prisma.service';
import { SESSION_RETENTION_DAYS, SessionCleanupService } from '../../src/modules/auth/session-cleanup.service';
import { cleanDatabase, createTestApp, seedTestDatabase } from '../helpers/e2e.helper';

jest.setTimeout(60_000);

const ANY_ID = '00000000-0000-4000-8000-000000000000';
/** Únicas rutas sin sesión. El webhook de Hunter (fuera de OpenAPI) usa su propia clave. */
const PUBLIC_ROUTES = [
  'GET /health',
  'GET /health/db',
  'POST /auth/refresh',
  'POST /auth/request-code',
  'POST /auth/verify-code',
];

/** Reglas transversales: rutas públicas, roles, vigencia de permisos, intentos de OTP y limpieza. */
describe('Security (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cleanup: SessionCleanupService;
  let routes: Array<{ method: string; path: string }>;
  let ip = 1;

  const http = () => request(app.getHttpServer());
  const requestCode = (email: string) =>
    http().post('/auth/request-code').set('X-Forwarded-For', `192.0.2.${ip++}`).send({ email });
  const login = async (email: string) => {
    const code = await requestCode(email).expect(201);
    const session = await http()
      .post('/auth/verify-code')
      .set('X-Forwarded-For', `192.0.2.${ip++}`)
      .send({ email, code: code.body.devCode })
      .expect(201);
    return session.body as { accessToken: string; refreshToken: string; user: { id: string } };
  };
  const send = (method: string, path: string, token?: string) => {
    const url = path.replace(/\{[^}]+\}/g, ANY_ID);
    const verb = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    const req = http()[verb](url).set('X-Forwarded-For', `192.0.2.${ip++ % 250}`);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  beforeAll(async () => {
    let moduleRef;
    ({ app, prisma, moduleRef } = await createTestApp());
    app.useGlobalFilters(new GlobalExceptionFilter());
    // Puerto real: las solicitudes simultáneas comparten el servidor en vez de abrir uno por solicitud.
    await app.listen(0);
    cleanup = moduleRef.get(SessionCleanupService);
    await cleanDatabase(prisma);
    await seedTestDatabase(prisma);
    const document = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    routes = Object.entries(document.paths).flatMap(([path, item]) =>
      Object.keys(item).map((method) => ({ method: method.toUpperCase(), path })),
    );
  });

  afterAll(async () => {
    await cleanDatabase(prisma);
    await app.close();
  });

  it('requires a session everywhere except the known public routes', async () => {
    expect(routes.length).toBeGreaterThan(50);
    const open: string[] = [];
    for (const { method, path } of routes) {
      if ((await send(method, path)).status !== 401) open.push(`${method} ${path}`);
    }
    expect(open.sort()).toEqual(PUBLIC_ROUTES);
  });

  it('keeps each role inside its own area', async () => {
    const student = (await login('student@est.ups.edu.ec')).accessToken;
    const admin = (await login('admin@ups.edu.ec')).accessToken;
    for (const { method, path } of routes) {
      if (path.startsWith('/admin') || path.startsWith('/driver')) {
        expect(`${method} ${path} ${(await send(method, path, student)).status}`).toBe(`${method} ${path} 403`);
      }
      if (path.startsWith('/student') || path.startsWith('/driver')) {
        expect(`${method} ${path} ${(await send(method, path, admin)).status}`).toBe(`${method} ${path} 403`);
      }
    }
  });

  it('removes admin permissions immediately, even with a live access token', async () => {
    const root = (await login('super@ups.edu.ec')).accessToken;
    const user = await prisma.user.create({ data: { email: 'saliente@ups.edu.ec', role: 'ADMIN' } });
    const session = await login('saliente@ups.edu.ec');
    await send('GET', '/admin/users', session.accessToken).expect(200);

    await send('PATCH', `/admin/users/${user.id}`, root).send({ role: 'STUDENT' }).expect(200);
    await send('GET', '/admin/users', session.accessToken).expect(403);
    await http().post('/auth/refresh').send({ refreshToken: session.refreshToken }).expect(401);

    await send('PATCH', `/admin/users/${user.id}`, root).send({ isActive: false }).expect(200);
    await send('GET', '/auth/me', session.accessToken).expect(401);
  });

  it('limits OTP guesses per email no matter how many IPs are used, and codes requested per email', async () => {
    const email = 'victima@est.ups.edu.ec';
    const { body } = await requestCode(email).expect(201);
    const wrong = body.devCode === '111111' ? '222222' : '111111';
    const guesses = await Promise.all(
      Array.from({ length: 20 }, () =>
        http().post('/auth/verify-code').set('X-Forwarded-For', `192.0.2.${ip++ % 250}`).send({ email, code: wrong }),
      ),
    );
    expect(guesses.filter((r) => r.body.message === 'Invalid verification code')).toHaveLength(5);

    const codes = [];
    for (let i = 0; i < 4; i += 1) codes.push((await requestCode(email)).status);
    expect(codes).toEqual([201, 201, 429, 429]);
  });

  it('answers simultaneous first logins without a conflict', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 3 }, async () => (await requestCode('nueva@est.ups.edu.ec')).status),
    );
    expect(statuses).toEqual([201, 201, 201]);
  });

  it('answers 400 to malformed ids', async () => {
    const admin = (await login('admin@ups.edu.ec')).accessToken;
    for (const path of ['/admin/vehicles/abc', '/admin/drivers/abc', '/admin/stops/abc']) {
      await send('GET', path, admin).expect(400);
    }
  });

  it('purges old sessions but keeps the latest one of each user', async () => {
    const user = await prisma.user.create({ data: { email: 'antiguo@est.ups.edu.ec' } });
    const old = new Date(Date.now() - (SESSION_RETENTION_DAYS + 1) * 86_400_000);
    const recent = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    const at = (hours: number) => new Date(Date.now() - 30 * 86_400_000 + hours * 3_600_000);
    await prisma.session.createMany({
      data: [
        { userId: user.id, refreshTokenHash: 'revocada-vieja', revokedAt: old, expiresAt: future, createdAt: at(1) },
        { userId: user.id, refreshTokenHash: 'vencida-vieja', expiresAt: old, createdAt: at(2) },
        { userId: user.id, refreshTokenHash: 'revocada-reciente', revokedAt: recent, expiresAt: future, createdAt: at(3) },
        { userId: user.id, refreshTokenHash: 'activa', expiresAt: future, createdAt: at(4) },
        { userId: user.id, refreshTokenHash: 'ultima-vencida', expiresAt: old, createdAt: at(5) },
      ],
    });

    await cleanup.purge();

    const left = await prisma.session.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
    expect(left.map((session) => session.refreshTokenHash)).toEqual(['revocada-reciente', 'activa', 'ultima-vencida']);
  });
});
