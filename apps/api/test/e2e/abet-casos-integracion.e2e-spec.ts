import { INestApplication } from '@nestjs/common';
import { Direction, SchedulePublicationStatus, UserRole, Weekday } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { PrismaService } from '../../src/database/prisma.service';
import { MailService } from '../../src/modules/auth/mail/mail.service';
import { shiftCivilDate } from '../../src/modules/calendar/schedule-dates.functions';
import { ScheduleMaintenanceService } from '../../src/modules/calendar/schedule-maintenance.service';
import { guayaquilToday } from '../../src/modules/operational/operational-time.functions';
import { OperationsAutoRunService } from '../../src/modules/tracking/operations-auto-run.service';
import { TrackingService } from '../../src/modules/tracking/tracking.service';
import { cleanDatabase, createTestApp, seedTestDatabase } from '../helpers/e2e.helper';
import { Evidence, MemoryLogger } from '../helpers/evidence.helper';

jest.setTimeout(60_000);

const KEY = process.env.HUNTER_WEBHOOK_TOKEN!;
const MINUTE = 60_000;
const DAY = 86_400_000;
const dbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (value: Date): string => value.toISOString().slice(0, 10);

/** FechaHora de Hunter: UTC, `yyyyMMdd HH:mm:ss`. */
const hunterDate = (at: Date): string => at.toISOString().slice(0, 19).replace(/-/g, '').replace('T', ' ');

/** Congela solo la fecha; los temporizadores reales siguen funcionando. */
const freezeDate = (at: Date): void => {
  jest.useFakeTimers({
    now: at,
    doNotFake: [
      'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
      'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    ],
  });
};

/**
 * Casos de prueba de integración del documento de Casos de Prueba (CP) de UPS GO. Cada prueba lleva
 * el identificador de su caso y sigue sus pasos. Con ABET_EVIDENCE_DIR se guarda la evidencia.
 */
describe('Casos de prueba de integración (CP)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let maintenance: ScheduleMaintenanceService;
  let autoRun: OperationsAutoRunService;
  let tracking: TrackingService;
  let mail: MailService;
  const logger = new MemoryLogger();

  let ip = 1;
  let serial = 1;
  const nextIp = (): string => `198.51.${100 + Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

  let superToken: string;
  let adminToken: string;
  let studentToken: string;

  const http = () => request(app.getHttpServer());
  const as = (test: request.Test, token: string) => test.set('Authorization', `Bearer ${token}`);
  const requestCode = (email: string) =>
    http().post('/auth/request-code').set('X-Forwarded-For', nextIp()).send({ email }).expect(201);
  const login = async (email: string) => {
    const code = await requestCode(email);
    const session = await http()
      .post('/auth/verify-code')
      .set('X-Forwarded-For', nextIp())
      .send({ email, code: code.body.devCode })
      .expect(201);
    return session.body as { accessToken: string; refreshToken: string };
  };
  const hunter = (key: string | null = KEY) => {
    const test = http().post('/integrations/hunter/dataforward');
    return key === null ? test : test.set('X-API-Key', key);
  };
  const report = (overrides: Record<string, unknown> = {}) => ({
    AliasEtiqueta: 'UPS-01/BUS01',
    FechaHora: hunterDate(new Date(Date.now() - 5_000)),
    Id: 900_000_000 + serial,
    Evento: 1,
    Suceso: 7,
    Latitud: -2.19,
    Longitud: -79.89,
    CalidadGPS: 1,
    EstadoIgnicion: 1,
    Velocidad: 15,
    Rumbo: 90,
    ...overrides,
  });

  /** Línea con una ruta de dos paradas y, si se pide, un calendario diario publicado a las 06:40. */
  const createLine = async (calendar?: { from: string; until: string; autoRenew?: boolean }) => {
    const code = `CP-${serial++}`;
    const campus = await prisma.campus.create({ data: { code, name: `Campus ${code}` } });
    const line = await prisma.serviceLine.create({ data: { campusId: campus.id, code, name: `Línea ${code}` } });
    const stops = await Promise.all(
      [1, 2].map((n) => prisma.stop.create({ data: { name: `${code} parada ${n}`, latitude: -2.1, longitude: -79.9 } })),
    );
    const path = await prisma.routePath.create({
      data: {
        serviceLineId: line.id, code, displayName: 'Ida', direction: Direction.IDA,
        stops: { create: stops.map((stop, index) => ({ stopId: stop.id, stopOrder: index + 1 })) },
      },
      include: { stops: { orderBy: { stopOrder: 'asc' } } },
    });
    if (!calendar) return { lineId: line.id, path, calendarId: '' };
    const created = await prisma.serviceCalendar.create({
      data: {
        serviceLineId: line.id, name: `Calendario ${code}`, validFrom: dbDate(calendar.from), validUntil: dbDate(calendar.until),
        status: SchedulePublicationStatus.PUBLISHED, autoRenew: calendar.autoRenew ?? true,
      },
    });
    await prisma.schedulePattern.create({
      data: {
        serviceCalendarId: created.id, direction: Direction.IDA, type: 'EXPLICIT_TIMES', status: SchedulePublicationStatus.PUBLISHED,
        days: { create: Object.values(Weekday).map((weekday) => ({ weekday })) },
        times: {
          create: {
            departureTime: new Date('1970-01-01T06:40:00.000Z'),
            journeyTemplates: {
              create: {
                routePathId: path.id,
                stopTimes: { create: path.stops.map((stop, index) => ({ routePathStopId: stop.id, offsetMinutes: index * 15 })) },
              },
            },
          },
        },
      },
    });
    return { lineId: line.id, path, calendarId: created.id };
  };

  const createDriver = async () => {
    const n = serial++;
    const email = `conductor${n}@ups.edu.ec`;
    const user = await prisma.user.create({ data: { email, role: UserRole.DRIVER, name: `Conductor ${n}`, emailVerified: true } });
    const driver = await prisma.driver.create({ data: { name: `Conductor ${n}`, userId: user.id } });
    return { driverId: driver.id, token: (await login(email)).accessToken };
  };

  /** Servicio completo: línea, salida del día, bus, conductor con sesión y asignación. */
  const createService = async (planned: { start: Date; end: Date }) => {
    const date = guayaquilToday();
    const line = await createLine({ from: date, until: shiftCivilDate(date, 5) });
    await as(http().post('/admin/schedules/materialization'), adminToken)
      .send({ serviceLineId: line.lineId, direction: Direction.IDA, fromDate: date, toDate: date })
      .expect(200);
    const departure = await prisma.scheduledDeparture.findFirstOrThrow({
      where: { serviceLineId: line.lineId },
      include: { sourceScheduleTime: { include: { journeyTemplates: true } } },
    });
    const n = serial++;
    const vehicle = await prisma.vehicle.create({ data: { code: `BUS-${n}`, plate: `GTN-${1000 + n}`, capacity: 40 } });
    const driver = await createDriver();
    /** `shiftHours` mueve la ventana: la base no admite dos asignaciones del mismo bus a la misma hora. */
    const assign = (shiftHours = 0) =>
      prisma.serviceAssignment.create({
        data: {
          scheduledDepartureId: departure.id, vehicleId: vehicle.id, driverId: driver.driverId,
          journeyTemplateId: departure.sourceScheduleTime.journeyTemplates[0]!.id,
          plannedStartAt: new Date(planned.start.getTime() + shiftHours * 60 * MINUTE),
          plannedEndAt: new Date(planned.end.getTime() + shiftHours * 60 * MINUTE),
        },
      });
    return { ...line, departureId: departure.id, vehicleId: vehicle.id, driver, assign, assignmentId: (await assign()).id };
  };

  /** El equipo reporta y la administración lo vincula al bus, como en la operación real. */
  const bindDevice = async (vehicleId: string, overrides: Record<string, unknown> = {}): Promise<string> => {
    const externalId = 900_000_000 + serial++;
    await hunter().send(report({ Id: externalId, ...overrides })).expect(200);
    const device = await prisma.trackingDevice.findFirstOrThrow({ where: { externalId: String(externalId) } });
    await as(http().put(`/admin/tracking/devices/${device.id}/vehicle`), adminToken).send({ vehicleId }).expect(200);
    return device.id;
  };
  const live = (departureId: string) => as(http().get(`/student/scheduled-departures/${departureId}/live`), studentToken);

  const caso = (id: string, name: string, run: (ev: Evidence) => Promise<void>): void => {
    it(`${id}: ${name}`, async () => {
      const evidence = new Evidence(id, name);
      const startedAt = new Date();
      try {
        await run(evidence);
        evidence.write('APROBADO', startedAt);
      } catch (error) {
        evidence.write('FALLIDO', startedAt, error instanceof Error ? error.message : String(error));
        throw error;
      }
    });
  };

  beforeAll(async () => {
    let moduleRef;
    ({ app, prisma, moduleRef } = await createTestApp());
    app.useLogger(logger);
    await app.listen(0);
    maintenance = moduleRef.get(ScheduleMaintenanceService);
    autoRun = moduleRef.get(OperationsAutoRunService);
    tracking = moduleRef.get(TrackingService);
    mail = moduleRef.get(MailService);
    await cleanDatabase(prisma);
    await seedTestDatabase(prisma);
    superToken = (await login('super@ups.edu.ec')).accessToken;
    adminToken = (await login('admin@ups.edu.ec')).accessToken;
    studentToken = (await login('student@est.ups.edu.ec')).accessToken;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await cleanDatabase(prisma);
    await app.close();
  });

  caso('CU-001-EE-1-PP-2', 'Dos primeros ingresos simultáneos del mismo correo', async (ev) => {
    const email = 'primer.ingreso@est.ups.edu.ec';
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    const send = (n: number) =>
      ev.send(`Solicitud simultánea ${n}`, http().post('/auth/request-code').set('X-Forwarded-For', nextIp()), { email });
    const responses = await Promise.all([send(1), send(2)]);
    const users = await prisma.user.findMany({ where: { email }, select: { email: true, emailVerified: true } });
    ev.note('Cuentas en la base', users);
    expect(responses.map((r) => r.status)).toEqual([201, 201]);
    expect(users).toEqual([{ email, emailVerified: false }]);
  });

  caso('CU-001-EE-2-PP-2', 'Agotamiento de los 5 intentos del código', async (ev) => {
    const email = 'intentos@est.ups.edu.ec';
    const { devCode } = (await requestCode(email)).body as { devCode: string };
    const wrong = devCode === '000000' ? '111111' : '000000';
    const address = nextIp();
    const verify = (label: string, code: string) =>
      ev.send(label, http().post('/auth/verify-code').set('X-Forwarded-For', address), { email, code });
    for (let i = 1; i <= 5; i += 1) expect((await verify(`Intento ${i}, código incorrecto`, wrong)).status).toBe(401);
    const sixth = await verify('Intento 6, código correcto', devCode);
    expect([401, 429]).toContain(sixth.status);
    // Desde otra dirección no interviene el límite por minuto: rechaza el propio contador de intentos.
    const other = await ev.send('Código correcto desde otra dirección IP', http().post('/auth/verify-code').set('X-Forwarded-For', nextIp()), { email, code: devCode });
    expect(other.status).toBe(401);
    const sessions = await prisma.session.count({ where: { user: { email } } });
    ev.note('Sesiones del usuario', sessions);
    expect(sessions).toBe(0);
  });

  caso('CU-001-EE-2-PP-3', 'Intentos simultáneos sobre el mismo código', async (ev) => {
    const email = 'simultaneos@est.ups.edu.ec';
    const { devCode } = (await requestCode(email)).body as { devCode: string };
    const codes = Array.from({ length: 41 }, (_, i) => String(100_000 + i)).filter((c) => c !== devCode).slice(0, 40);
    const responses = await Promise.all(
      codes.map((code) => http().post('/auth/verify-code').set('X-Forwarded-For', nextIp()).send({ email, code })),
    );
    const compared = responses.filter((r) => r.body.message === 'Invalid verification code').length;
    const row = await prisma.authVerificationCode.findUniqueOrThrow({ where: { email }, select: { attempts: true } });
    ev.note('Solicitudes simultáneas', responses.length);
    ev.note('Estados HTTP', responses.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {}));
    ev.note('Mensajes', responses.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.body.message]: (acc[r.body.message] ?? 0) + 1 }), {}));
    ev.note('Intentos guardados en la base', row.attempts);
    expect(responses.every((r) => r.status === 401 || r.status === 429)).toBe(true);
    expect(compared).toBeLessThanOrEqual(5);
    expect(row.attempts).toBe(5);
    expect(await prisma.session.count({ where: { user: { email } } })).toBe(0);
  });

  caso('CU-001-EE-2-PP-4', 'Ingreso con un código vencido', async (ev) => {
    const email = 'vencido@est.ups.edu.ec';
    const issued = new Date();
    freezeDate(issued);
    const { devCode } = (await requestCode(email)).body as { devCode: string };
    jest.setSystemTime(new Date(issued.getTime() + 10 * MINUTE + 1_000));
    ev.note('Código emitido', issued);
    ev.note('Hora simulada de la verificación (10 min y 1 s después)', new Date());
    const response = await ev.send('Código correcto, vencido', http().post('/auth/verify-code').set('X-Forwarded-For', nextIp()), { email, code: devCode });
    expect(response.status).toBe(401);
    expect(response.body.message).toBe('Invalid or expired verification code');
    expect(await prisma.session.count({ where: { user: { email } } })).toBe(0);
  });

  caso('CU-001-EE-3-PP-2', 'Más de 3 solicitudes de código por minuto para un correo', async (ev) => {
    const email = 'limite@est.ups.edu.ec';
    const sent = jest.spyOn(mail, 'sendOtp');
    const responses = [];
    for (let i = 1; i <= 4; i += 1) {
      responses.push(await ev.send(`Solicitud ${i}`, http().post('/auth/request-code').set('X-Forwarded-For', nextIp()), { email }));
    }
    ev.note('Cabecera Retry-After de la cuarta respuesta', responses[3]!.headers['retry-after']);
    ev.note('Correos enviados', sent.mock.calls.length);
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 429]);
    expect(Number(responses[3]!.headers['retry-after'])).toBeGreaterThan(0);
    expect(sent).toHaveBeenCalledTimes(3);
  });

  caso('CU-002-EE-1-PP-2', 'Uso único del token de renovación', async (ev) => {
    const session = await login('renovacion@est.ups.edu.ec');
    const refresh = (label: string, refreshToken: string) =>
      ev.send(label, http().post('/auth/refresh').set('X-Forwarded-For', nextIp()), { refreshToken });
    const first = await refresh('Renovación con el token vigente', session.refreshToken);
    const reused = await refresh('Renovación con el token ya usado', session.refreshToken);
    const latest = await refresh('Renovación con el último token entregado', first.body.refreshToken);
    expect(first.status).toBe(201);
    expect(first.body.refreshToken).not.toBe(session.refreshToken);
    expect(reused.status).toBe(401);
    expect(latest.status).toBe(201);
  });

  caso('CU-003-EE-2-PP-2', 'Consulta sin sesión iniciada', async (ev) => {
    const response = await ev.send('Sin cabecera de autorización', http().get('/student/campuses'));
    expect(response.status).toBe(401);
    expect(Array.isArray(response.body)).toBe(false);
  });

  caso('CU-004-EE-2-PP-1', 'Detalle de una salida retirada por feriado con asignación cancelada', async (ev) => {
    const now = Date.now();
    const service = await createService({ start: new Date(now + 2 * 60 * MINUTE), end: new Date(now + 3 * 60 * MINUTE) });
    const date = guayaquilToday();
    const detail = (label: string) => ev.send(label, as(http().get(`/student/scheduled-departures/${service.departureId}`), studentToken));
    const list = (label: string) =>
      ev.send(label, as(http().get(`/student/service-lines/${service.lineId}/departures?date=${date}`), studentToken));
    expect((await detail('Detalle antes del feriado')).status).toBe(200);
    expect((await ev.send('Cancelar la asignación', as(http().post(`/admin/operational/service-assignments/${service.assignmentId}/cancel`), adminToken))).status).toBe(200);
    expect((await ev.send('Registrar el feriado', as(http().post('/admin/schedules/holidays'), adminToken), { serviceDate: date, description: 'Feriado de prueba', serviceLineId: service.lineId })).status).toBe(200);
    expect((await detail('Detalle después del feriado')).status).toBe(404);
    const after = await list('Lista del día después del feriado');
    expect(after.status).toBe(200);
    expect(after.body.some((d: { id: string }) => d.id === service.departureId)).toBe(false);
    const kept = await prisma.scheduledDeparture.count({ where: { id: service.departureId } });
    ev.note('Salidas conservadas en la base', kept);
    expect(kept).toBe(1);
  });

  caso('CU-005-EE-2-PP-1', 'Clasificación según la antigüedad de la posición', async (ev) => {
    const now = Date.now();
    const service = await createService({ start: new Date(now - MINUTE), end: new Date(now + 60 * MINUTE) });
    const deviceId = await bindDevice(service.vehicleId);
    await as(http().post(`/driver/operational/assignments/${service.assignmentId}/start`), service.driver.token).expect(200);
    const at = new Date();
    freezeDate(at);
    const result: Record<number, string> = {};
    for (const age of [119, 120, 121, 899, 900, 901]) {
      await prisma.trackingDevice.update({ where: { id: deviceId }, data: { lastOccurredAt: new Date(at.getTime() - age * 1000) } });
      const { body } = await ev.send(`Posición con ${age} s de antigüedad`, live(service.departureId));
      const { status, position } = body.buses[0].tracking;
      result[age] = position ? `${status} ${position.freshness}` : `${status} sin posición`;
    }
    ev.note('Clasificación', result);
    expect(result).toEqual({
      119: 'AVAILABLE LIVE', 120: 'AVAILABLE LIVE',
      121: 'AVAILABLE STALE', 899: 'AVAILABLE STALE', 900: 'AVAILABLE STALE',
      901: 'NO_SIGNAL sin posición',
    });
  });

  caso('CU-005-EE-3-PP-1', 'Visibilidad de la ubicación antes y después del servicio', async (ev) => {
    const at = new Date();
    const service = await createService({ start: new Date(at.getTime() + 31 * MINUTE), end: new Date(at.getTime() + 90 * MINUTE) });
    await bindDevice(service.vehicleId);
    freezeDate(at);
    const early = await ev.send('31 minutos antes de la salida', live(service.departureId));
    jest.setSystemTime(new Date(at.getTime() + 2 * MINUTE));
    await prisma.trackingDevice.updateMany({ where: { vehicleId: service.vehicleId }, data: { lastOccurredAt: new Date() } });
    const near = await ev.send('29 minutos antes de la salida', live(service.departureId));
    const started = await ev.send('El conductor inicia', as(http().post(`/driver/operational/assignments/${service.assignmentId}/start`), service.driver.token));
    await ev.send('El conductor finaliza', as(http().post(`/driver/operational/service-runs/${started.body.run.id}/finish`), service.driver.token));
    const after = await ev.send('Después de finalizar', live(service.departureId));
    expect(early.body.buses[0].tracking.position).toBeNull();
    expect(near.body.buses[0].tracking.position).not.toBeNull();
    expect(after.body.buses[0].tracking.position).toBeNull();
  });

  caso('CU-007-EE-2-PP-1', 'Un estudiante no accede a los servicios del conductor', async (ev) => {
    const response = await ev.send('Con sesión de estudiante', as(http().get('/driver/operational/assignments/today'), studentToken));
    expect(response.status).toBe(403);
  });

  caso('CU-008-EE-2-PP-1', 'Inicio de una asignación de otro conductor', async (ev) => {
    const now = Date.now();
    const service = await createService({ start: new Date(now), end: new Date(now + 60 * MINUTE) });
    const other = await createDriver();
    const response = await ev.send('Inicio con la sesión de otro conductor', as(http().post(`/driver/operational/assignments/${service.assignmentId}/start`), other.token));
    const runs = await prisma.serviceRun.count({ where: { serviceAssignmentId: service.assignmentId } });
    ev.note('Recorridos creados', runs);
    expect(response.status).toBe(403);
    expect(runs).toBe(0);
  });

  caso('CU-008-EE-2-PP-2', 'Inicio y cancelación simultáneos de una asignación', async (ev) => {
    const now = Date.now();
    const service = await createService({ start: new Date(now), end: new Date(now + 60 * MINUTE) });
    for (let round = 1; round <= 12; round += 1) {
      const id = round === 1 ? service.assignmentId : (await service.assign(round)).id;
      const start = () => as(http().post(`/driver/operational/assignments/${id}/start`), service.driver.token).then((r) => r.status);
      const cancel = () => as(http().post(`/admin/operational/service-assignments/${id}/cancel`), adminToken).then((r) => r.status);
      // La cancelación hace menos consultas y ganaría siempre: se retrasa unos milisegundos, distintos
      // en cada repetición, para que las dos operaciones se crucen y a veces gane cada una.
      const delay = round - 1;
      const [startStatus, cancelStatus] = await Promise.all([start(), sleep(delay).then(cancel)]);
      const final = await prisma.serviceAssignment.findUniqueOrThrow({ where: { id }, include: { serviceRun: true } });
      ev.note(`Repetición ${round}`, { retrasoCancelacionMs: delay, inicio: startStatus, cancelacion: cancelStatus, asignacion: final.status, recorrido: final.serviceRun?.status ?? null });
      expect([startStatus, cancelStatus].sort()).toEqual([200, 409]);
      expect(final.status === 'CANCELLED' && final.serviceRun !== null).toBe(false);
      if (final.serviceRun) {
        await as(http().post(`/driver/operational/service-runs/${final.serviceRun.id}/finish`), service.driver.token).expect(200);
      }
    }
  });

  caso('CU-009-EE-1-PP-1', 'Recepción de un evento válido', async (ev) => {
    const body = report({ Id: 868264081440821 });
    const response = await ev.send('Reporte con la clave correcta', hunter(), body);
    const devices = await as(http().get('/admin/tracking/devices'), adminToken).expect(200);
    const device = devices.body.find((d: { externalId: string }) => d.externalId === '868264081440821');
    ev.note('Equipo en el panel', device);
    const points = await prisma.trackingPoint.findMany({ where: { device: { externalId: '868264081440821' } }, select: { occurredAt: true, receivedAt: true, speedKph: true } });
    ev.note('Puntos guardados', points.map((p) => ({ ...p, speedKph: Number(p.speedKph) })));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: 1, accepted: 1, duplicates: 0 });
    expect(device.position.speedKph).toBeCloseTo(24.14, 2);
    expect(device.position).toMatchObject({ latitude: -2.19, longitude: -79.89 });
    expect(points).toHaveLength(1);
    expect(points[0]!.receivedAt).toBeInstanceOf(Date);
  });

  caso('CU-009-EE-2-PP-1', 'Reporte sin clave o con clave incorrecta', async (ev) => {
    const before = await prisma.trackingPoint.count();
    const from = logger.lines.length;
    const wrongKey = `clave-incorrecta-${randomUUID()}`;
    const missing = await ev.send('Caso a: sin cabecera X-API-Key', hunter(null), report());
    const wrong = await ev.send('Caso b: clave incorrecta', hunter(wrongKey), report());
    const lines = logger.lines.slice(from);
    const added = (await prisma.trackingPoint.count()) - before;
    ev.note('Puntos guardados', added);
    ev.note('Líneas del registro de la API', lines);
    expect([missing.status, wrong.status]).toEqual([401, 401]);
    expect(added).toBe(0);
    expect(lines.join('\n')).not.toContain(wrongKey);
  });

  caso('CU-009-EE-2-PP-2', 'Reporte con campos no documentados o valores fuera de rango', async (ev) => {
    const before = await prisma.trackingPoint.count();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['Caso a: campo «Prueba» no documentado', { Prueba: 'x' }],
      ['Caso b: latitud 91', { Latitud: 91 }],
      ['Caso c: fecha 11 minutos en el futuro', { FechaHora: hunterDate(new Date(Date.now() + 11 * MINUTE)) }],
      ['Caso d: fecha de hace 8 días', { FechaHora: hunterDate(new Date(Date.now() - 8 * DAY)) }],
    ];
    for (const [label, overrides] of cases) expect((await ev.send(label, hunter(), report(overrides))).status).toBe(400);
    const added = (await prisma.trackingPoint.count()) - before;
    ev.note('Puntos guardados', added);
    expect(added).toBe(0);
  });

  caso('CU-009-EE-3-PP-1', 'Reenvío del mismo reporte', async (ev) => {
    const body = report({ Id: 868264081440822 });
    const responses = [];
    for (let i = 1; i <= 3; i += 1) responses.push(await ev.send(`Envío ${i}`, hunter(), body));
    const points = await prisma.trackingPoint.count({ where: { device: { externalId: '868264081440822' } } });
    ev.note('Puntos guardados', points);
    expect(responses.map((r) => r.body)).toEqual([
      { received: 1, accepted: 1, duplicates: 0 },
      { received: 1, accepted: 0, duplicates: 1 },
      { received: 1, accepted: 0, duplicates: 1 },
    ]);
    expect(points).toBe(1);
  });

  caso('CU-009-EE-3-PP-2', 'Reporte anterior a la última posición', async (ev) => {
    const externalId = '868264081440823';
    const yesterday = shiftCivilDate(guayaquilToday(), -1);
    const at = (time: string) => new Date(`${yesterday}T${time}:00-05:00`);
    await ev.send('Reporte de las 10:05', hunter(), report({ Id: Number(externalId), FechaHora: hunterDate(at('10:05')), Latitud: -2.16 }));
    await ev.send('Reporte de las 10:03', hunter(), report({ Id: Number(externalId), FechaHora: hunterDate(at('10:03')), Latitud: -2.5 }));
    const device = await prisma.trackingDevice.findFirstOrThrow({ where: { externalId }, select: { lastOccurredAt: true, lastLatitude: true } });
    const points = await prisma.trackingPoint.count({ where: { device: { externalId } } });
    ev.note('Última posición', { lastOccurredAt: device.lastOccurredAt, lastLatitude: Number(device.lastLatitude) });
    ev.note('Puntos en el historial', points);
    expect(device.lastOccurredAt).toEqual(at('10:05'));
    expect(Number(device.lastLatitude)).toBeCloseTo(-2.16, 5);
    expect(points).toBe(2);
  });

  caso('CU-009-EE-4-PP-1', 'Eliminación de posiciones con más de 30 días', async (ev) => {
    const externalId = '868264081440824';
    for (const minutes of [1, 2]) {
      await hunter().send(report({ Id: Number(externalId), FechaHora: hunterDate(new Date(Date.now() - minutes * MINUTE)) })).expect(200);
    }
    const points = await prisma.trackingPoint.findMany({ where: { device: { externalId } } });
    await prisma.trackingPoint.update({ where: { id: points[0]!.id }, data: { receivedAt: new Date(Date.now() - 29 * DAY) } });
    await prisma.trackingPoint.update({ where: { id: points[1]!.id }, data: { receivedAt: new Date(Date.now() - 31 * DAY) } });
    const removed = await tracking.purgeHistory();
    const left = await prisma.trackingPoint.findMany({ where: { device: { externalId } }, select: { id: true, receivedAt: true } });
    ev.note('Puntos eliminados por la purga', removed);
    ev.note('Puntos conservados', left.map((p) => p.receivedAt));
    expect(removed).toBe(1);
    expect(left.map((p) => p.id)).toEqual([points[0]!.id]);
  });

  caso('CU-010-EE-2-PP-2', 'Vinculación de un correo que pertenece a un administrador', async (ev) => {
    const driver = await prisma.driver.create({ data: { name: 'Conductor sin cuenta' } });
    const response = await ev.send('Vincular el correo del administrador', as(http().post(`/admin/drivers/${driver.id}/account`), superToken), { email: 'admin@ups.edu.ec' });
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@ups.edu.ec' }, select: { role: true } });
    ev.note('Rol del administrador', user.role);
    expect(response.status).toBe(409);
    expect(response.body.message).toBe('Ese correo pertenece a un administrador');
    expect(user.role).toBe('ADMIN');
  });

  caso('CU-011-EE-1-PP-1', 'Renovación automática al terminar el año', async (ev) => {
    const { lineId, calendarId } = await createLine({ from: '2026-09-01', until: '2026-12-31', autoRenew: true });
    const now = new Date('2026-12-31T20:00:00-05:00');
    const first = await maintenance.run(now);
    const calendar = await prisma.serviceCalendar.findUniqueOrThrow({ where: { id: calendarId } });
    const dates = (await prisma.scheduledDeparture.findMany({ where: { serviceLineId: lineId }, select: { serviceDate: true } })).map((d) => iso(d.serviceDate));
    const second = await maintenance.run(now);
    const total = await prisma.scheduledDeparture.count({ where: { serviceLineId: lineId } });
    const audit = await prisma.auditLog.findMany({ where: { action: 'AUTO_RENEW', entityId: calendarId }, select: { action: true, entity: true, metadata: true } });
    const expected = Array.from({ length: 30 }, (_, i) => shiftCivilDate('2026-12-31', i + 1));
    ev.note('Hora simulada', now);
    ev.note('Primera ejecución', first);
    ev.note('Vigencia del calendario', iso(calendar.validUntil));
    ev.note('Salidas de la línea', { cantidad: dates.length, primera: dates.sort()[0], ultima: dates.at(-1) });
    ev.note('Segunda ejecución', second);
    ev.note('Auditoría', audit);
    expect(iso(calendar.validUntil)).toBe('2027-12-31');
    expect(dates).toEqual(expect.arrayContaining(expected));
    expect(second.created).toBe(0);
    expect(total).toBe(dates.length);
    expect(audit).toHaveLength(1);
  });

  caso('CU-011-EE-3-PP-1', 'Calendario temporal que dejaría la línea sin horario', async (ev) => {
    const today = guayaquilToday();
    const annual = { from: shiftCivilDate(today, -10), until: shiftCivilDate(today, 200) };
    const { lineId, path, calendarId } = await createLine(annual);
    await as(http().post('/admin/schedules/materialization'), adminToken)
      .send({ serviceLineId: lineId, direction: Direction.IDA, fromDate: today, toDate: shiftCivilDate(today, 20) }).expect(200);
    const before = await prisma.scheduledDeparture.count({ where: { serviceLineId: lineId } });
    const post = (path_: string, body: object, status: number) => as(http().post(`/admin/schedules/${path_}`), adminToken).send(body).expect(status);
    const put = (path_: string, body: object) => as(http().put(`/admin/schedules/${path_}`), adminToken).send(body).expect(200);
    const temporary = await ev.send('Crear el calendario temporal', as(http().post('/admin/schedules/calendars'), adminToken), {
      serviceLineId: lineId, name: 'Semana especial', validFrom: shiftCivilDate(today, 5), validUntil: shiftCivilDate(today, 9), autoRenew: false,
    });
    expect(temporary.status).toBe(201);
    const pattern = await post(`calendars/${temporary.body.id}/patterns`, { direction: Direction.IDA }, 201);
    await put(`patterns/${pattern.body.id}/days`, { days: Object.values(Weekday) });
    const time = await post(`patterns/${pattern.body.id}/times`, { departureTime: '08:00:00' }, 201);
    const journey = await post(`times/${time.body.id}/journeys`, { routePathId: path.id }, 201);
    await put(`journeys/${journey.body.journeyTemplates[0].id}/stop-times`, {
      stopTimes: path.stops.map((stop, index) => ({ routePathStopId: stop.id, offsetMinutes: index * 15 })),
    });
    const response = await ev.send('Publicar el calendario temporal', as(http().post(`/admin/schedules/calendars/${temporary.body.id}/publish`), adminToken));
    const current = await prisma.serviceCalendar.findUniqueOrThrow({ where: { id: calendarId } });
    const after = await prisma.scheduledDeparture.count({ where: { serviceLineId: lineId } });
    ev.note('Calendario anual', { desde: iso(current.validFrom), hasta: iso(current.validUntil), estado: current.status });
    ev.note('Salidas antes y después', [before, after]);
    expect(response.status).toBe(409);
    expect(response.body.message).toContain('CALENDAR_ENDS_BEFORE_CURRENT');
    expect([iso(current.validFrom), iso(current.validUntil), current.status]).toEqual([annual.from, annual.until, 'PUBLISHED']);
    expect(after).toBe(before);
  });

  caso('CU-012-EE-2-PP-2', 'Cancelación de un recorrido ya iniciado', async (ev) => {
    const now = Date.now();
    const service = await createService({ start: new Date(now), end: new Date(now + 60 * MINUTE) });
    await ev.send('El conductor inicia', as(http().post(`/driver/operational/assignments/${service.assignmentId}/start`), service.driver.token));
    const response = await ev.send('Cancelación', as(http().post(`/admin/operational/service-assignments/${service.assignmentId}/cancel`), adminToken));
    const run = await prisma.serviceRun.findUniqueOrThrow({ where: { serviceAssignmentId: service.assignmentId }, select: { status: true } });
    ev.note('Estado del recorrido', run.status);
    expect(response.status).toBe(409);
    expect(response.body.message).toContain('ASSIGNMENT_ALREADY_STARTED');
    expect(run.status).toBe('IN_PROGRESS');
  });

  caso('CU-014-EE-1-PP-2', 'Consulta de alertas y del trayecto de un bus', async (ev) => {
    const n = serial++;
    const vehicle = await prisma.vehicle.create({ data: { code: `BUS-${n}`, plate: `GTN-${1000 + n}`, capacity: 40 } });
    const deviceId = await bindDevice(vehicle.id);
    const { externalId } = await prisma.trackingDevice.findUniqueOrThrow({ where: { id: deviceId } });
    await hunter().send(report({ Id: Number(externalId), FechaHora: hunterDate(new Date(Date.now() - 1_000)) })).expect(200);
    const alert = await ev.send('Alerta del proveedor', http().post('/integrations/hunter/dataforward/alerts').set('X-API-Key', KEY), {
      FechaHora: hunterDate(new Date(Date.now() - 1_000)), IdActivo: Number(externalId), Alias: 'UPS-01', Etiqueta: 'BUS01',
      Descripcion: 'ALERTA EXCESO DE VELOCIDAD', Latitud: -2.17, Longitud: -79.9, NumeroSatelites: 12, EstadoGPS: 1, Velocidad: 60, Rumbo: 90,
    });
    expect(alert.status).toBe(200);
    const alerts = await ev.send('Lista de alertas', as(http().get('/admin/tracking/alerts'), adminToken));
    const to = new Date(Date.now() + MINUTE);
    const trail = (label: string, hours: number) =>
      ev.send(label, as(http().get(`/admin/tracking/vehicles/${vehicle.id}/trail`), adminToken)
        .query({ from: new Date(to.getTime() - hours * 3_600_000).toISOString(), to: to.toISOString() }));
    const day = await trail('Trayecto de 24 horas', 24);
    const over = await trail('Trayecto de 25 horas', 25);
    expect(alerts.body.some((a: { description: string; vehicle: { id: string } | null }) => a.description === 'ALERTA EXCESO DE VELOCIDAD' && a.vehicle?.id === vehicle.id)).toBe(true);
    expect(day.status).toBe(200);
    expect(day.body.length).toBeGreaterThanOrEqual(2);
    expect(over.status).toBe(400);
  });

  caso('CU-015-EE-2-PP-1', 'Un administrador no modifica cuentas de administrador', async (ev) => {
    const target = await prisma.user.findUniqueOrThrow({ where: { email: 'super@ups.edu.ec' } });
    const response = await ev.send('Cambio con la sesión del administrador', as(http().patch(`/admin/users/${target.id}`), adminToken), { isActive: false });
    const after = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    ev.note('Cuenta después del intento', { role: after.role, isActive: after.isActive });
    expect(response.status).toBe(403);
    expect([after.role, after.isActive]).toEqual([target.role, target.isActive]);
  });

  caso('CU-016-EE-1-PP-1', 'Inicio y cierre automáticos', async (ev) => {
    const start = new Date(Date.now() + 5 * MINUTE);
    const end = new Date(start.getTime() + 60 * MINUTE);
    const service = await createService({ start, end });
    const deviceId = await bindDevice(service.vehicleId, { EstadoIgnicion: 1 });
    const run = () => prisma.serviceRun.findMany({ where: { serviceAssignmentId: service.assignmentId }, select: { status: true, startSource: true, completionSource: true } });
    freezeDate(start);
    await prisma.trackingDevice.update({ where: { id: deviceId }, data: { lastOccurredAt: new Date(start.getTime() - 60_000) } });
    await autoRun.tick(new Date());
    const started = await run();
    ev.note('Hora simulada de salida', start);
    ev.note('Recorrido', started);
    jest.setSystemTime(new Date(end.getTime() + 31 * MINUTE));
    await autoRun.tick(new Date());
    const finished = await run();
    ev.note('Hora simulada de cierre (fin más 31 minutos)', new Date());
    ev.note('Recorrido', finished);
    expect(started).toEqual([{ status: 'IN_PROGRESS', startSource: 'SYSTEM', completionSource: null }]);
    expect(finished).toEqual([{ status: 'COMPLETED', startSource: 'SYSTEM', completionSource: 'SYSTEM' }]);
  });

  caso('CU-016-EE-2-PP-1', 'Sin inicio automático cuando el bus no está en vivo', async (ev) => {
    const at = new Date();
    const service = await createService({ start: at, end: new Date(at.getTime() + 60 * MINUTE) });
    await bindDevice(service.vehicleId, { FechaHora: hunterDate(new Date(at.getTime() - 20 * MINUTE)), EstadoIgnicion: 1 });
    await autoRun.tick(new Date());
    const runs = await prisma.serviceRun.count({ where: { serviceAssignmentId: service.assignmentId } });
    ev.note('Recorridos tras el ciclo automático', runs);
    expect(runs).toBe(0);
    const manual = await ev.send('El conductor inicia desde la aplicación', as(http().post(`/driver/operational/assignments/${service.assignmentId}/start`), service.driver.token));
    expect(manual.status).toBe(200);
    expect(manual.body.run.startSource).toBe('DRIVER');
  });
});
