import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Direction, SchedulePublicationStatus, ServiceExceptionStatus, Weekday } from '@prisma/client';
import * as request from 'supertest';
import { createTestApp } from '../../../test/helpers/e2e.helper';
import { PrismaService } from '../../database/prisma.service';
import { guayaquilToday } from '../operational/operational-time.functions';
import { shiftCivilDate } from './schedule-dates.functions';
import { OperationalService } from '../operational/operational.service';
import { ScheduleMaintenanceService } from './schedule-maintenance.service';
import { ScheduledDepartureMaterializerService } from './scheduled-departure-materializer.service';

const describeIntegration = process.env.RUN_SCHEDULE_MAINTENANCE_INTEGRATION === 'true' ? describe : describe.skip;

const databaseDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const isoDate = (value: Date): string => value.toISOString().slice(0, 10);
/** 20:00 en Guayaquil: en UTC ya es el día siguiente. */
const evening = (date: string): Date => new Date(`${shiftCivilDate(date, 1)}T01:00:00.000Z`);

jest.setTimeout(60_000);

describeIntegration('Schedule maintenance PostgreSQL integration', () => {
  const campusId = randomUUID();
  const stopIds = [randomUUID(), randomUUID()];
  const adminId = randomUUID();
  const vehicleId = randomUUID();
  const driverId = randomUUID();
  const today = guayaquilToday();
  const day = (offset: number): string => shiftCivilDate(today, offset);

  let app: INestApplication;
  let prisma: PrismaService;
  let maintenance: ScheduleMaintenanceService;
  let token: string;
  const lineIds: string[] = [];

  const createLine = async (): Promise<{ id: string; pathId: string }> => {
    const id = randomUUID();
    const pathId = randomUUID();
    await prisma.serviceLine.create({ data: { id, campusId, code: `SM-${id.slice(0, 8)}`, name: `SM ${id.slice(0, 8)}` } });
    await prisma.routePath.create({
      data: {
        id: pathId,
        serviceLineId: id,
        code: `SM-${pathId.slice(0, 8)}`,
        displayName: 'SM Ida',
        direction: Direction.IDA,
        stops: { create: stopIds.map((stopId, index) => ({ stopId, stopOrder: index + 1 })) },
      },
    });
    lineIds.push(id);
    return { id, pathId };
  };

  /** Calendario con una salida diaria de IDA a las 06:40. */
  const createCalendar = async (
    line: { id: string; pathId: string },
    validFrom: string,
    validUntil: string,
    overrides: { autoRenew?: boolean; status?: SchedulePublicationStatus } = {},
  ): Promise<string> => {
    const status = overrides.status ?? SchedulePublicationStatus.PUBLISHED;
    const stops = await prisma.routePathStop.findMany({ where: { routePathId: line.pathId }, orderBy: { stopOrder: 'asc' } });
    const calendar = await prisma.serviceCalendar.create({
      data: {
        serviceLineId: line.id,
        name: `SM ${validFrom}`,
        validFrom: databaseDate(validFrom),
        validUntil: databaseDate(validUntil),
        status,
        ...(overrides.autoRenew === undefined ? {} : { autoRenew: overrides.autoRenew }),
      },
    });
    await prisma.schedulePattern.create({
      data: {
        serviceCalendarId: calendar.id,
        direction: Direction.IDA,
        type: 'EXPLICIT_TIMES',
        status,
        days: { create: Object.values(Weekday).map((weekday) => ({ weekday })) },
        times: {
          create: {
            departureTime: new Date('1970-01-01T06:40:00.000Z'),
            journeyTemplates: {
              create: {
                routePathId: line.pathId,
                stopTimes: { create: stops.map((stop, index) => ({ routePathStopId: stop.id, offsetMinutes: index * 15 })) },
              },
            },
          },
        },
      },
    });
    return calendar.id;
  };

  const validUntilOf = async (id: string): Promise<string> =>
    isoDate((await prisma.serviceCalendar.findUniqueOrThrow({ where: { id } })).validUntil);

  const departuresOf = (serviceLineId: string) =>
    prisma.scheduledDeparture.findMany({ where: { serviceLineId }, orderBy: { serviceDate: 'asc' } });

  const datesOf = async (serviceLineId: string): Promise<string[]> =>
    (await departuresOf(serviceLineId)).map((row) => isoDate(row.serviceDate));

  const assignBus = async (serviceLineId: string, serviceDate: string): Promise<string> => {
    const departure = await prisma.scheduledDeparture.findFirstOrThrow({
      where: { serviceLineId, serviceDate: databaseDate(serviceDate) },
      include: { sourceScheduleTime: { include: { journeyTemplates: true } } },
    });
    await prisma.serviceAssignment.create({
      data: {
        scheduledDepartureId: departure.id,
        vehicleId,
        driverId,
        journeyTemplateId: departure.sourceScheduleTime.journeyTemplates[0]!.id,
        plannedStartAt: new Date(`${serviceDate}T11:40:00.000Z`),
        plannedEndAt: new Date(`${serviceDate}T11:55:00.000Z`),
      },
    });
    return departure.id;
  };

  const api = (method: 'post' | 'patch' | 'get', path: string, body?: object) => {
    const call = request(app.getHttpServer())[method](`/admin/schedules/${path}`).set('Authorization', `Bearer ${token}`);
    return body ? call.send(body) : call;
  };

  beforeAll(async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    prisma = testApp.prisma;
    maintenance = testApp.moduleRef.get(ScheduleMaintenanceService);
    token = testApp.moduleRef.get(JwtService).sign({ sub: adminId, email: `sm-${adminId}@ups.edu.ec`, role: 'ADMIN' });
    await prisma.campus.create({ data: { id: campusId, code: `SM-${campusId.slice(0, 8)}`, name: 'SM Campus' } });
    await prisma.stop.createMany({ data: stopIds.map((id, index) => ({ id, name: `SM Stop ${index + 1} ${id}`, latitude: -2.1, longitude: -79.9 })) });
    await prisma.user.create({ data: { id: adminId, email: `sm-${adminId}@ups.edu.ec`, role: 'ADMIN', emailVerified: true } });
    await prisma.vehicle.create({ data: { id: vehicleId, code: `SM-${vehicleId.slice(0, 8)}`, plate: `SM-${vehicleId.slice(0, 8)}`, capacity: 40 } });
    await prisma.driver.create({ data: { id: driverId, name: 'SM Driver', phone: '0000000000', licenseNumber: `SM-${driverId}` } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const byLine = { serviceLineId: { in: lineIds } };
    await prisma.serviceAssignment.deleteMany({ where: { scheduledDeparture: byLine } });
    await prisma.scheduledDeparture.deleteMany({ where: byLine });
    await prisma.schedulePattern.updateMany({ where: { serviceCalendar: byLine }, data: { exceptionId: null } });
    await prisma.serviceException.deleteMany({ where: { serviceCalendar: byLine } });
    await prisma.scheduledStopTime.deleteMany({ where: { journeyTemplate: { routePath: byLine } } });
    await prisma.scheduleJourneyTemplate.deleteMany({ where: { routePath: byLine } });
    await prisma.scheduleTime.deleteMany({ where: { pattern: { serviceCalendar: byLine } } });
    await prisma.schedulePatternDay.deleteMany({ where: { pattern: { serviceCalendar: byLine } } });
    await prisma.schedulePattern.deleteMany({ where: { serviceCalendar: byLine } });
    await prisma.serviceCalendar.deleteMany({ where: byLine });
    await prisma.routePathStop.deleteMany({ where: { routePath: byLine } });
    await prisma.routePath.deleteMany({ where: byLine });
    await prisma.serviceLine.deleteMany({ where: { id: { in: lineIds } } });
    lineIds.length = 0;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.auditLog.deleteMany({ where: { actorId: adminId } });
    await prisma.user.deleteMany({ where: { id: adminId } });
    await prisma.vehicle.deleteMany({ where: { id: vehicleId } });
    await prisma.driver.deleteMany({ where: { id: driverId } });
    await prisma.stop.deleteMany({ where: { id: { in: stopIds } } });
    await prisma.campus.deleteMany({ where: { id: campusId } });
    await app.close();
  });

  describe('automatic renewal', () => {
    it('renews on the last day of the year and fills the window across the new year, once', async () => {
      const line = await createLine();
      const calendarId = await createCalendar(line, '2026-09-01', '2026-12-31');

      await maintenance.run(evening('2026-12-31'));
      expect(await validUntilOf(calendarId)).toBe('2027-12-31');
      const dates = await datesOf(line.id);
      expect(dates).toHaveLength(31);
      expect(dates[0]).toBe('2026-12-31');
      expect(dates[30]).toBe('2027-01-30');
      expect(await prisma.auditLog.findMany({ where: { entityId: calendarId } })).toEqual([
        expect.objectContaining({ action: 'AUTO_RENEW', actorId: null, metadata: { previousValidUntil: '2026-12-31', validUntil: '2027-12-31' } }),
      ]);

      await maintenance.run(evening('2026-12-31'));
      expect(await datesOf(line.id)).toEqual(dates);
      expect(await prisma.auditLog.count({ where: { entityId: calendarId } })).toBe(1);
      await prisma.auditLog.deleteMany({ where: { entityId: calendarId } });
    });

    it('recovers a calendar that expired yesterday', async () => {
      const line = await createLine();
      const calendarId = await createCalendar(line, '2026-09-01', '2026-12-31');
      await maintenance.run(new Date('2027-01-01T05:00:00.000Z'));
      expect(await validUntilOf(calendarId)).toBe('2027-12-31');
      expect((await datesOf(line.id))[0]).toBe('2027-01-01');
      expect(await datesOf(line.id)).toHaveLength(31);
    });

    it('keeps renewing in the following years, including February 29', async () => {
      const line = await createLine();
      const calendarId = await createCalendar(line, '2026-09-01', '2027-12-31');
      await maintenance.run(evening('2027-10-01'));
      expect(await validUntilOf(calendarId)).toBe('2027-12-31');
      await maintenance.run(evening('2027-12-20'));
      expect(await validUntilOf(calendarId)).toBe('2028-12-31');
      await maintenance.run(evening('2028-02-10'));
      expect(await datesOf(line.id)).toEqual(expect.arrayContaining(['2028-02-28', '2028-02-29', '2028-03-01']));
    });

    it('stops before a published successor and hands over without gaps or duplicates', async () => {
      const line = await createLine();
      const current = await createCalendar(line, '2026-09-01', '2026-12-31');
      const successor = await createCalendar(line, '2027-01-11', '2027-06-30');
      await maintenance.run(evening('2026-12-31'));
      expect(await validUntilOf(current)).toBe('2027-01-10');
      expect(await validUntilOf(successor)).toBe('2027-06-30');
      const departures = await departuresOf(line.id);
      expect(new Set(departures.map((row) => isoDate(row.serviceDate))).size).toBe(31);
      expect(departures).toHaveLength(31);
      expect(departures.filter((row) => row.serviceCalendarId === current)).toHaveLength(11);
    });

    it('leaves calendars with autoRenew off and unpublished ones alone', async () => {
      const line = await createLine();
      const fixed = await createCalendar(line, '2026-09-01', '2026-12-31', { autoRenew: false });
      const draft = await createCalendar(line, '2026-09-01', '2026-12-31', { status: SchedulePublicationStatus.DRAFT });
      await maintenance.run(evening('2026-12-30'));
      expect(await validUntilOf(fixed)).toBe('2026-12-31');
      expect(await validUntilOf(draft)).toBe('2026-12-31');
      expect(await datesOf(line.id)).toEqual(['2026-12-30', '2026-12-31']);
    });

    it('tolerates two instances at the same time', async () => {
      const line = await createLine();
      const calendarId = await createCalendar(line, '2026-09-01', '2026-12-31');
      await Promise.all([maintenance.run(evening('2026-12-31')), maintenance.run(evening('2026-12-31'))]);
      expect(await validUntilOf(calendarId)).toBe('2027-12-31');
      expect(await datesOf(line.id)).toHaveLength(31);
      expect(await prisma.auditLog.count({ where: { entityId: calendarId, action: 'AUTO_RENEW' } })).toBe(1);
      await prisma.auditLog.deleteMany({ where: { entityId: calendarId } });
    });

    it('does not let one failing line stop the others', async () => {
      const broken = await createLine();
      const healthy = await createLine();
      await createCalendar(broken, '2026-09-01', '2026-12-31');
      await createCalendar(healthy, '2026-09-01', '2026-12-31');
      const materializer = app.get(ScheduledDepartureMaterializerService);
      const original = materializer.materialize.bind(materializer);
      jest.spyOn(materializer, 'materialize').mockImplementation((input) =>
        input.serviceLineId === broken.id ? Promise.reject(new Error('boom')) : original(input),
      );
      const result = await maintenance.run(evening('2026-12-31'));
      expect(result.errors).toBe(1);
      expect(await datesOf(broken.id)).toHaveLength(0);
      expect(await datesOf(healthy.id)).toHaveLength(31);
    });
  });

  describe('holidays over generated departures', () => {
    it('removes unassigned departures, reports assigned ones and restores service when cancelled', async () => {
      const free = await createLine();
      const busy = await createLine();
      for (const line of [free, busy]) await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      const assignedId = await assignBus(busy.id, day(5));

      const response = await api('post', 'holidays', { serviceDate: day(5), description: 'Feriado de prueba' }).expect(200);
      const resultOf = (id: string) => response.body.lines.find((item: { serviceLine: { id: string } }) => item.serviceLine.id === id);
      expect(resultOf(free.id)).toMatchObject({ status: 'REGISTERED', departures: { removed: 1, created: 0, retained: [] } });
      expect(resultOf(busy.id)).toMatchObject({
        status: 'REGISTERED',
        departures: { removed: 0, retained: [{ id: assignedId, serviceDate: day(5), scheduledTime: '06:40:00', direction: 'IDA' }] },
      });
      expect(await datesOf(free.id)).not.toContain(day(5));
      expect(await datesOf(free.id)).toHaveLength(30);
      expect(await datesOf(busy.id)).toContain(day(5));

      await maintenance.run();
      expect(await datesOf(free.id)).not.toContain(day(5));

      const repeated = await api('post', 'holidays', { serviceDate: day(5), description: 'Otra vez', serviceLineId: free.id }).expect(200);
      expect(repeated.body.lines).toHaveLength(1);
      expect(repeated.body.lines[0].status).toBe('ALREADY_REGISTERED');

      const exception = await prisma.serviceException.findFirstOrThrow({ where: { serviceCalendar: { serviceLineId: free.id } } });
      const cancelled = await api('post', `exceptions/${exception.id}/cancel`).expect(200);
      expect(cancelled.body.departures).toMatchObject({ removed: 0, created: 1 });
      expect(await datesOf(free.id)).toHaveLength(31);
    });

    it('applies the same rule through the draft and publish flow, and publishes an existing draft', async () => {
      const line = await createLine();
      const calendarId = await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      const body = { serviceDate: day(3), reason: 'HOLIDAY', effect: 'NO_SERVICE', description: 'Borrador' };
      const first = await api('post', `calendars/${calendarId}/exceptions`, body).expect(201);
      expect(await datesOf(line.id)).toContain(day(3));
      const published = await api('post', `exceptions/${first.body.id}/publish`).expect(200);
      expect(published.body.departures.removed).toBe(1);
      expect(await datesOf(line.id)).not.toContain(day(3));

      await api('post', `exceptions/${first.body.id}/cancel`).expect(200);
      const draft = await api('post', `calendars/${calendarId}/exceptions`, body).expect(201);
      const holiday = await api('post', 'holidays', { serviceDate: day(3), description: 'Definitivo', serviceLineId: line.id }).expect(200);
      expect(holiday.body.lines[0]).toMatchObject({ status: 'REGISTERED', departures: { removed: 1 } });
      expect(await prisma.serviceException.findUniqueOrThrow({ where: { id: draft.body.id } })).toMatchObject({ status: 'PUBLISHED', description: 'Definitivo' });
      await api('post', `exceptions/${first.body.id}/publish`).expect(409);
    });

    it('rejects past dates and reports lines without a calendar', async () => {
      const line = await createLine();
      await api('post', 'holidays', { serviceDate: day(-1), description: 'Ayer', serviceLineId: line.id }).expect(400);
      const response = await api('post', 'holidays', { serviceDate: day(1), description: 'Mañana', serviceLineId: line.id }).expect(200);
      expect(response.body.lines).toEqual([expect.objectContaining({ status: 'NO_PUBLISHED_CALENDAR' })]);
    });
  });

  describe('calendar lifecycle', () => {
    it('hands over to a newly published calendar and carries future holidays', async () => {
      const line = await createLine();
      const current = await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      await api('post', 'holidays', { serviceDate: day(15), description: 'Feriado', serviceLineId: line.id }).expect(200);
      const next = await createCalendar(line, day(10), day(100), { status: SchedulePublicationStatus.DRAFT });

      const response = await api('post', `calendars/${next}/publish`).expect(200);
      expect(response.body.departures).toMatchObject({ removed: 20, created: 20, retained: [] });
      expect(await validUntilOf(current)).toBe(day(9));
      const departures = await departuresOf(line.id);
      expect(departures).toHaveLength(30);
      expect(departures.map((row) => isoDate(row.serviceDate))).not.toContain(day(15));
      expect(departures.filter((row) => row.serviceCalendarId === next)).toHaveLength(20);
      const exception = await prisma.serviceException.findFirstOrThrow({ where: { serviceCalendarId: next } });
      expect(exception.status).toBe(ServiceExceptionStatus.PUBLISHED);
    });

    it('refuses a temporary calendar that would leave the line without a schedule', async () => {
      const line = await createLine();
      const current = await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      const before = await departuresOf(line.id);
      const temporary = await createCalendar(line, day(5), day(10), { status: SchedulePublicationStatus.DRAFT, autoRenew: false });

      const response = await api('post', `calendars/${temporary}/publish`).expect(409);
      expect(response.body.message).toContain('CALENDAR_ENDS_BEFORE_CURRENT');
      expect(await validUntilOf(current)).toBe(day(200));
      expect(await departuresOf(line.id)).toHaveLength(before.length);
    });

    it('a replacement with automatic renewal inherits the end of the previous calendar', async () => {
      const line = await createLine();
      await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      const next = await createCalendar(line, day(5), day(10), { status: SchedulePublicationStatus.DRAFT });

      await api('post', `calendars/${next}/publish`).expect(200);
      expect(await validUntilOf(next)).toBe(day(200));
      expect(await departuresOf(line.id)).toHaveLength(31);
    });

    it('hides from students a replaced departure whose only assignment was cancelled', async () => {
      const line = await createLine();
      await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      await assignBus(line.id, day(12));
      await prisma.serviceAssignment.updateMany({ where: { scheduledDeparture: { serviceLineId: line.id } }, data: { status: 'CANCELLED' } });
      const next = await createCalendar(line, day(10), day(200), { status: SchedulePublicationStatus.DRAFT });
      await api('post', `calendars/${next}/publish`).expect(200);

      const stored = (await departuresOf(line.id)).filter((row) => isoDate(row.serviceDate) === day(12));
      expect(stored).toHaveLength(2);
      const visible = await app.get(OperationalService).getStudentDepartures(line.id, day(12), undefined);
      expect(visible).toHaveLength(1);
    });

    it('refuses to publish over a calendar that starts later', async () => {
      const line = await createLine();
      await createCalendar(line, day(20), day(100));
      const draft = await createCalendar(line, day(1), day(50), { status: SchedulePublicationStatus.DRAFT });
      const response = await api('post', `calendars/${draft}/publish`).expect(409);
      expect(response.body.message).toContain('CALENDAR_OVERLAP');
    });

    it('extends a published calendar without overlapping and toggles automatic renewal', async () => {
      const line = await createLine();
      const current = await createCalendar(line, day(-10), day(5));
      await createCalendar(line, day(50), day(100));
      const path = `calendars/${current}/validity`;
      await api('patch', path, {}).expect(400);
      await api('patch', path, { validUntil: day(4) }).expect(400);
      await api('patch', path, { validUntil: day(50) }).expect(409);
      const extended = await api('patch', path, { validUntil: day(49), autoRenew: false }).expect(200);
      expect(extended.body).toMatchObject({ validUntil: day(49), autoRenew: false, departures: { created: 31 } });
      const [log] = await prisma.auditLog.findMany({ where: { entityId: current, action: 'UPDATE_VALIDITY' } });
      expect(log).toMatchObject({ actorId: adminId, metadata: { previousValidUntil: day(5), validUntil: day(49), previousAutoRenew: true, autoRenew: false } });
      const list = await api('get', `calendars?serviceLineId=${line.id}`).expect(200);
      expect(list.body.map((item: { autoRenew: boolean }) => item.autoRenew)).toEqual([true, false]);
    });

    it('withdraws unassigned departures when the calendar is archived', async () => {
      const line = await createLine();
      const calendarId = await createCalendar(line, day(-10), day(200));
      await maintenance.run();
      await assignBus(line.id, day(2));
      const response = await api('post', `calendars/${calendarId}/archive`).expect(200);
      expect(response.body.departures).toMatchObject({ removed: 30, retained: [{ serviceDate: day(2) }] });
      expect(await datesOf(line.id)).toEqual([day(2)]);
    });
  });
});
