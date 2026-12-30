import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  DriverStatus,
  Prisma,
  ServiceAssignmentStatus,
  ServiceRunSource,
  ServiceRunStatus,
  VehicleStatus,
} from "@prisma/client";
import { PrismaService } from "../../database/prisma.service";
import { AuditLogsService } from "../audit-logs/audit-logs.service";
import {
  AdminOperationalAssignmentsResponseDto,
  AdminOperationalAssignmentsQueryDto,
  AdminOperationalAssignmentDto,
  AdminOperationalCampusDto,
  AdminOperationalServiceLineDto,
  AdminOperationalServiceLineTimetableDto,
  CreateServiceAssignmentDto,
} from "./dto/operational.dto";
import {
  calculatePlannedWindow,
  civilDateToIso,
  guayaquilToday,
  nextCivilDate,
  parseCivilDate,
} from "./operational-time.functions";
import {
  AssignmentOperationalState,
  deriveScheduledDepartureState,
} from "./operational-state.functions";

import { suspendedDepartureWhere } from "./suspended-departure.functions";

const assignmentInclude = {
  scheduledDeparture: {
    select: {
      id: true,
      serviceDate: true,
      scheduledTime: true,
      direction: true,
      serviceLine: {
        select: {
          id: true,
          code: true,
          name: true,
          description: true,
          campus: { select: { id: true, code: true, name: true } },
        },
      },
    },
  },
  vehicle: { select: { id: true, code: true, plate: true, capacity: true } },
  driver: { select: { id: true, name: true } },
  journeyTemplate: {
    select: {
      id: true,
      stopTimes: {
        orderBy: { offsetMinutes: "asc" },
        select: {
          offsetMinutes: true,
          routePathStop: {
            select: {
              stopOrder: true,
              stop: {
                select: {
                  id: true,
                  name: true,
                  reference: true,
                  latitude: true,
                  longitude: true,
                },
              },
            },
          },
        },
      },
      routePath: {
        select: {
          id: true,
          code: true,
          displayName: true,
          direction: true,
          stops: {
            orderBy: { stopOrder: "asc" },
            select: {
              stopOrder: true,
              stop: {
                select: {
                  id: true,
                  name: true,
                  reference: true,
                  latitude: true,
                  longitude: true,
                },
              },
            },
          },
        },
      },
    },
  },
  serviceRun: {
    select: {
      id: true,
      status: true,
      startedAt: true,
      completedAt: true,
      startSource: true,
      completionSource: true,
    },
  },
} satisfies Prisma.ServiceAssignmentInclude;

type AssignmentRecord = Prisma.ServiceAssignmentGetPayload<{
  include: typeof assignmentInclude;
}>;

const formatTime = (value: Date): string => value.toISOString().slice(11, 19);
// Hora "HH:MM" de una hora del día (Date en UTC) desplazada N minutos, con vuelta a las 24 h.
const addMinutesToClock = (value: Date, minutes: number): string => {
  const total =
    (((value.getUTCHours() * 60 + value.getUTCMinutes() + minutes) % 1440) +
      1440) %
    1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

const operationalState = (assignment: {
  serviceRun?: { status: "IN_PROGRESS" | "COMPLETED" } | null;
}): "ASSIGNED" | "IN_PROGRESS" | "COMPLETED" => {
  if (!assignment.serviceRun) return "ASSIGNED";
  return assignment.serviceRun.status;
};

const conflictMessage = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null;
  if (error.message.includes("service_assignments_vehicle_window_excl")) {
    return "VEHICLE_CONFLICT: vehicle has an incompatible planned window";
  }
  if (error.message.includes("service_assignments_driver_window_excl")) {
    return "DRIVER_CONFLICT: driver has an incompatible planned window";
  }
  return null;
};

@Injectable()
export class OperationalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogsService: AuditLogsService,
  ) {}

  async createAssignment(
    dto: CreateServiceAssignmentDto,
    actorId: string,
  ): Promise<AdminOperationalAssignmentDto> {
    const [departure, journeyTemplate, vehicle, driver] = await Promise.all([
      this.prisma.scheduledDeparture.findUnique({
        where: { id: dto.scheduledDepartureId },
        select: {
          id: true,
          sourceScheduleTimeId: true,
          serviceLineId: true,
          serviceDate: true,
          scheduledTime: true,
          direction: true,
        },
      }),
      this.prisma.scheduleJourneyTemplate.findUnique({
        where: { id: dto.journeyTemplateId },
        include: {
          routePath: { select: { serviceLineId: true, direction: true } },
          stopTimes: { select: { offsetMinutes: true } },
        },
      }),
      this.prisma.vehicle.findUnique({ where: { id: dto.vehicleId } }),
      this.prisma.driver.findUnique({ where: { id: dto.driverId } }),
    ]);

    if (!departure)
      throw new NotFoundException("Scheduled departure not found");
    if (!journeyTemplate)
      throw new NotFoundException("Schedule journey template not found");
    if (!vehicle) throw new NotFoundException("Vehicle not found");
    if (!driver) throw new NotFoundException("Driver not found");
    if (vehicle.status !== VehicleStatus.ACTIVE)
      throw new BadRequestException("Vehicle is not active");
    if (driver.status !== DriverStatus.ACTIVE)
      throw new BadRequestException("Driver is not active");

    if (
      journeyTemplate.scheduleTimeId !== departure.sourceScheduleTimeId ||
      journeyTemplate.routePath.serviceLineId !== departure.serviceLineId ||
      journeyTemplate.routePath.direction !== departure.direction
    ) {
      throw new ConflictException(
        "INVALID_JOURNEY: journey template does not belong to this departure",
      );
    }

    const maximumOffsetMinutes = Math.max(
      ...journeyTemplate.stopTimes.map((stopTime) => stopTime.offsetMinutes),
    );
    const plannedWindow = calculatePlannedWindow(
      departure.serviceDate,
      departure.scheduledTime,
      maximumOffsetMinutes,
    );
    if (!plannedWindow) {
      throw new ConflictException(
        "INVALID_JOURNEY: journey template needs a positive final scheduled stop offset",
      );
    }

    let assignment: AssignmentRecord;
    try {
      assignment = await this.prisma.serviceAssignment.create({
        data: {
          scheduledDepartureId: departure.id,
          vehicleId: vehicle.id,
          driverId: driver.id,
          journeyTemplateId: journeyTemplate.id,
          plannedStartAt: plannedWindow.plannedStartAt,
          plannedEndAt: plannedWindow.plannedEndAt,
        },
        include: assignmentInclude,
      });
    } catch (error) {
      const message = conflictMessage(error);
      if (message) throw new ConflictException(message);
      throw error;
    }

    await this.auditLogsService.logAction(
      actorId,
      "SERVICE_ASSIGNMENT_CREATE",
      "ServiceAssignment",
      assignment.id,
      {
        scheduledDepartureId: assignment.scheduledDepartureId,
        vehicleId: assignment.vehicleId,
        driverId: assignment.driverId,
        journeyTemplateId: assignment.journeyTemplateId,
      },
    );
    return this.mapAdminAssignment(assignment);
  }

  async listAdminAssignments(
    query: AdminOperationalAssignmentsQueryDto,
  ): Promise<AdminOperationalAssignmentsResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const date = query.date ? this.requiredCivilDate(query.date) : null;
    const where: Prisma.ServiceAssignmentWhereInput = {
      ...(date
        ? {
            scheduledDeparture: {
              serviceDate: { gte: date, lt: nextCivilDate(date) },
              ...(query.serviceLineId
                ? { serviceLineId: query.serviceLineId }
                : {}),
            },
          }
        : query.serviceLineId
          ? { scheduledDeparture: { serviceLineId: query.serviceLineId } }
          : {}),
    };
    const [assignments, total] = await Promise.all([
      this.prisma.serviceAssignment.findMany({
        where,
        orderBy: { plannedStartAt: "asc" },
        skip: (page - 1) * limit,
        take: limit,
        include: assignmentInclude,
      }),
      this.prisma.serviceAssignment.count({ where }),
    ]);
    return {
      data: assignments.map((assignment) =>
        this.mapAdminAssignment(assignment),
      ),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async listAdminRuns(
    query: AdminOperationalAssignmentsQueryDto,
  ): Promise<AdminOperationalAssignmentsResponseDto> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const civilDate = query.date ? this.requiredCivilDate(query.date) : null;
    const where: Prisma.ServiceAssignmentWhereInput = {
      serviceRun: { isNot: null },
      ...(civilDate
        ? {
            scheduledDeparture: {
              serviceDate: { gte: civilDate, lt: nextCivilDate(civilDate) },
              ...(query.serviceLineId
                ? { serviceLineId: query.serviceLineId }
                : {}),
            },
          }
        : query.serviceLineId
          ? { scheduledDeparture: { serviceLineId: query.serviceLineId } }
          : {}),
    };
    const [assignments, total] = await Promise.all([
      this.prisma.serviceAssignment.findMany({
        where,
        orderBy: { plannedStartAt: "asc" },
        include: assignmentInclude,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.serviceAssignment.count({ where }),
    ]);
    return {
      data: assignments.map((assignment) =>
        this.mapAdminAssignment(assignment),
      ),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getStudentCampuses(): Promise<
    Array<{ id: string; code: string; name: string; address: string | null }>
  > {
    return this.prisma.campus.findMany({
      where: { isActive: true },
      select: { id: true, code: true, name: true, address: true },
      orderBy: { name: "asc" },
    });
  }

  async getAdminCampuses(): Promise<AdminOperationalCampusDto[]> {
    return this.prisma.campus.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        address: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { name: "asc" },
    });
  }

  async getAdminServiceLines(
    campusId?: string,
  ): Promise<AdminOperationalServiceLineDto[]> {
    return this.prisma.serviceLine.findMany({
      where: campusId ? { campusId } : undefined,
      select: {
        id: true,
        code: true,
        name: true,
        description: true,
        type: true,
        isActive: true,
        campus: { select: { id: true, code: true, name: true } },
        destinationCampus: { select: { id: true, code: true, name: true } },
      },
      orderBy: [{ campus: { name: "asc" } }, { name: "asc" }],
    });
  }

  async getAdminServiceLineTimetable(
    serviceLineId: string,
    dateValue?: string,
  ): Promise<AdminOperationalServiceLineTimetableDto> {
    const serviceDate = this.requiredCivilDate(dateValue ?? guayaquilToday());
    const line = await this.prisma.serviceLine.findUnique({
      where: { id: serviceLineId },
      select: {
        id: true,
        code: true,
        name: true,
        description: true,
        isActive: true,
        campus: { select: { id: true, code: true, name: true } },
        paths: {
          select: {
            id: true,
            code: true,
            displayName: true,
            direction: true,
            isActive: true,
            stops: {
              orderBy: { stopOrder: "asc" },
              select: {
                stopOrder: true,
                stop: { select: { id: true, name: true, reference: true } },
              },
            },
          },
          orderBy: [{ direction: "asc" }, { code: "asc" }],
        },
        calendars: {
          select: {
            id: true,
            name: true,
            validFrom: true,
            validUntil: true,
            timezone: true,
            status: true,
            patterns: {
              select: {
                id: true,
                direction: true,
                status: true,
                days: { select: { weekday: true } },
                times: {
                  select: {
                    id: true,
                    departureTime: true,
                    approximateArrivalTime: true,
                    journeyTemplates: {
                      select: { id: true, routePathId: true },
                    },
                  },
                  orderBy: { departureTime: "asc" },
                },
              },
            },
          },
          orderBy: { validFrom: "desc" },
        },
      },
    });
    if (!line) throw new NotFoundException("Service line not found");
    const departures = await this.prisma.scheduledDeparture.findMany({
      where: { serviceLineId, serviceDate },
      orderBy: [{ direction: "asc" }, { scheduledTime: "asc" }],
      include: {
        serviceAssignments: {
          include: assignmentInclude,
          orderBy: { plannedStartAt: "asc" },
        },
        sourceScheduleTime: {
          select: {
            journeyTemplates: {
              select: {
                id: true,
                routePathId: true,
                routePath: { select: { displayName: true } },
              },
            },
          },
        },
      },
    });
    return {
      serviceDate: civilDateToIso(serviceDate),
      line,
      scheduledDepartures: departures.map((departure) => ({
        id: departure.id,
        scheduledTime: formatTime(departure.scheduledTime),
        direction: departure.direction,
        journeyTemplates: (departure.sourceScheduleTime?.journeyTemplates ?? []).map(
          (template) => ({
            id: template.id,
            routePathId: template.routePathId,
            routePathName: template.routePath.displayName,
          }),
        ),
        assignments: departure.serviceAssignments.map((assignment) =>
          this.mapAdminAssignment(assignment),
        ),
      })),
    };
  }

  async getStudentServiceLines(campusId: string): Promise<
    Array<{
      id: string;
      code: string;
      name: string;
      description: string | null;
    }>
  > {
    const campus = await this.prisma.campus.findFirst({
      where: { id: campusId, isActive: true },
    });
    if (!campus) throw new NotFoundException("Active campus not found");
    return this.prisma.serviceLine.findMany({
      where: {
        isActive: true,
        servedCampuses: {
          some: {
            campusId,
            campus: { isActive: true },
          },
        },
      },
      select: { id: true, code: true, name: true, description: true },
      orderBy: { name: "asc" },
    });
  }

  async getStudentDepartures(
    serviceLineId: string,
    dateValue: string,
    direction?: "IDA" | "RETORNO",
  ): Promise<
    Array<{
      id: string;
      serviceDate: string;
      scheduledTime: string;
      direction: "IDA" | "RETORNO";
      state: "SCHEDULED" | "ASSIGNED" | "IN_PROGRESS" | "COMPLETED";
      assignmentCount: number;
      originStop: string | null;
      destinationStop: string | null;
      stopsCount: number;
      stopTimes: Array<{
        stopId: string;
        name: string;
        order: number;
        time: string;
      }>;
      assignedVehicles: Array<{
        id: string;
        code: string;
        plate: string;
        driverName: string | null;
      }>;
    }>
  > {
    const serviceDate = this.requiredCivilDate(dateValue);
    const serviceLine = await this.prisma.serviceLine.findFirst({
      where: { id: serviceLineId, isActive: true, campus: { isActive: true } },
      select: { id: true },
    });
    if (!serviceLine)
      throw new NotFoundException("Active service line not found");

    const departures = await this.prisma.scheduledDeparture.findMany({
      where: {
        serviceLineId,
        serviceDate,
        ...(direction ? { direction } : {}),
        NOT: {
          OR: [
            suspendedDepartureWhere(serviceDate, "IDA"),
            suspendedDepartureWhere(serviceDate, "RETORNO"),
          ],
        },
      },
      orderBy: [{ scheduledTime: "asc" }, { id: "asc" }],
      include: {
        serviceAssignments: {
          where: { status: ServiceAssignmentStatus.ASSIGNED },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            status: true,
            vehicle: { select: { code: true, plate: true } },
            driver: {
              select: { name: true, user: { select: { name: true } } },
            },
            serviceRun: { select: { status: true } },
          },
        },
        sourceScheduleTime: {
          include: {
            journeyTemplates: {
              include: {
                routePath: {
                  include: {
                    stops: {
                      orderBy: { stopOrder: "asc" },
                      include: { stop: { select: { name: true } } },
                    },
                  },
                },
                stopTimes: {
                  orderBy: { offsetMinutes: "asc" },
                  select: {
                    offsetMinutes: true,
                    routePathStop: {
                      select: {
                        stopOrder: true,
                        stop: { select: { id: true, name: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    return departures.map((departure) => {
      const assignmentStates: AssignmentOperationalState[] =
        departure.serviceAssignments.map(
          (assignment) => assignment.serviceRun?.status ?? "ASSIGNED",
        );
      const state = deriveScheduledDepartureState(assignmentStates);

      const assignedVehicles = (departure.serviceAssignments || []).map(
        (a) => ({
          id: a.id,
          code: a.vehicle?.code ?? "BUS",
          plate: a.vehicle?.plate ?? "S/P",
          driverName: a.driver?.user?.name ?? a.driver?.name ?? null,
        }),
      );

      const templates = departure.sourceScheduleTime?.journeyTemplates ?? [];
      let originStop: string | null = null;
      let destinationStop: string | null = null;
      let stopsCount = 0;

      let stopTimes: Array<{
        stopId: string;
        name: string;
        order: number;
        time: string;
      }> = [];

      if (templates.length === 1) {
        const stops = templates[0]?.routePath?.stops ?? [];
        originStop = stops[0]?.stop?.name ?? null;
        destinationStop =
          stops.length > 1
            ? (stops[stops.length - 1]?.stop?.name ?? null)
            : null;
        stopsCount = stops.length;
        // Hora programada de paso por cada parada (salida + offset del horario).
        stopTimes = (templates[0]?.stopTimes ?? [])
          .map((stopTime) => ({
            stopId: stopTime.routePathStop.stop.id,
            name: stopTime.routePathStop.stop.name,
            order: stopTime.routePathStop.stopOrder,
            time: addMinutesToClock(
              departure.scheduledTime,
              stopTime.offsetMinutes,
            ),
          }))
          .sort((a, b) => a.order - b.order);
      }

      return {
        id: departure.id,
        serviceDate: civilDateToIso(departure.serviceDate),
        scheduledTime: formatTime(departure.scheduledTime),
        direction: departure.direction,
        state,
        assignmentCount: departure.serviceAssignments.length,
        originStop,
        destinationStop,
        stopsCount,
        stopTimes,
        assignedVehicles,
      };
    });
  }

  async getStudentDepartureDetail(
    id: string,
  ): Promise<ReturnType<OperationalService["mapStudentDeparture"]>> {
    const departure = await this.prisma.scheduledDeparture.findFirst({
      where: {
        id,
        serviceLine: { isActive: true, campus: { isActive: true } },
      },
      include: {
        serviceLine: {
          select: {
            id: true,
            code: true,
            name: true,
            description: true,
            campus: { select: { id: true, code: true, name: true } },
          },
        },
        sourceScheduleTime: {
          include: {
            journeyTemplates: {
              include: {
                stopTimes: {
                  orderBy: { offsetMinutes: "asc" },
                  include: {
                    routePathStop: {
                      include: {
                        stop: {
                          select: {
                            id: true,
                            name: true,
                            reference: true,
                            latitude: true,
                            longitude: true,
                          },
                        },
                      },
                    },
                  },
                },
                routePath: {
                  include: {
                    stops: {
                      orderBy: { stopOrder: "asc" },
                      include: {
                        stop: {
                          select: {
                            id: true,
                            name: true,
                            reference: true,
                            latitude: true,
                            longitude: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        serviceAssignments: {
          where: { status: ServiceAssignmentStatus.ASSIGNED },
          orderBy: { createdAt: "asc" },
          include: assignmentInclude,
        },
      },
    });
    if (!departure || (await this.isSuspended(departure)))
      throw new NotFoundException("Scheduled departure not found");
    return this.mapStudentDeparture(departure);
  }

  /** Día sin servicio. Con una asignación activa no hace falta consultar: la salida se mantiene. */
  async isSuspended(departure: {
    id: string;
    serviceDate: Date;
    direction: "IDA" | "RETORNO";
    serviceAssignments: unknown[];
  }): Promise<boolean> {
    if (departure.serviceAssignments.length > 0) return false;
    const suspended = await this.prisma.scheduledDeparture.count({
      where: {
        id: departure.id,
        ...suspendedDepartureWhere(departure.serviceDate, departure.direction),
      },
    });
    return suspended > 0;
  }

  async getDriverAssignmentsToday(
    userId: string,
  ): Promise<Array<ReturnType<OperationalService["mapDriverAssignment"]>>> {
    const driver = await this.resolveActiveDriver(userId);
    const date = this.requiredCivilDate(guayaquilToday());
    const assignments = await this.prisma.serviceAssignment.findMany({
      where: {
        driverId: driver.id,
        status: ServiceAssignmentStatus.ASSIGNED,
        scheduledDeparture: {
          serviceDate: { gte: date, lt: nextCivilDate(date) },
        },
      },
      orderBy: { plannedStartAt: "asc" },
      include: assignmentInclude,
    });
    return assignments.map((assignment) =>
      this.mapDriverAssignment(assignment),
    );
  }

  async getDriverAssignment(
    userId: string,
    assignmentId: string,
  ): Promise<ReturnType<OperationalService["mapDriverAssignment"]>> {
    const driver = await this.resolveActiveDriver(userId);
    const assignment = await this.prisma.serviceAssignment.findUnique({
      where: { id: assignmentId },
      include: assignmentInclude,
    });
    if (!assignment)
      throw new NotFoundException("Service assignment not found");
    if (assignment.driverId !== driver.id) {
      throw new ForbiddenException(
        "Service assignment does not belong to the authenticated driver",
      );
    }
    return this.mapDriverAssignment(assignment);
  }

  async startDriverRun(
    userId: string,
    assignmentId: string,
  ): Promise<ReturnType<OperationalService["mapDriverAssignment"]>> {
    const driver = await this.resolveActiveDriver(userId);
    const assignment = await this.prisma.serviceAssignment.findUnique({
      where: { id: assignmentId },
      select: { id: true, driverId: true, vehicleId: true },
    });
    if (!assignment)
      throw new NotFoundException("Service assignment not found");
    if (assignment.driverId !== driver.id) {
      throw new ForbiddenException(
        "Service assignment does not belong to the authenticated driver",
      );
    }

    const result = await this.startRunForAssignment(
      assignment.id,
      ServiceRunSource.DRIVER,
    );

    await this.auditLogsService.logAction(
      userId,
      "SERVICE_RUN_START",
      "ServiceRun",
      result.serviceRun?.id,
      {
        serviceAssignmentId: result.id,
        vehicleId: result.vehicleId,
        driverId: result.driverId,
      },
    );
    return this.mapDriverAssignment(result);
  }

  async getCurrentDriverRun(
    userId: string,
  ): Promise<ReturnType<OperationalService["mapDriverAssignment"]> | null> {
    const driver = await this.resolveActiveDriver(userId);
    const assignment = await this.prisma.serviceAssignment.findFirst({
      where: {
        driverId: driver.id,
        serviceRun: { is: { status: ServiceRunStatus.IN_PROGRESS } },
      },
      orderBy: { plannedStartAt: "desc" },
      include: assignmentInclude,
    });
    return assignment ? this.mapDriverAssignment(assignment) : null;
  }

  async finishDriverRun(
    userId: string,
    runId: string,
  ): Promise<ReturnType<OperationalService["mapDriverAssignment"]>> {
    const driver = await this.resolveActiveDriver(userId);
    const run = await this.prisma.serviceRun.findUnique({
      where: { id: runId },
      include: { serviceAssignment: { select: { id: true, driverId: true } } },
    });
    if (!run) throw new NotFoundException("Service run not found");
    if (run.serviceAssignment.driverId !== driver.id) {
      throw new ForbiddenException(
        "Service run does not belong to the authenticated driver",
      );
    }

    const completedAt = new Date();
    const updated = await this.prisma.serviceRun.updateMany({
      where: { id: run.id, status: ServiceRunStatus.IN_PROGRESS },
      data: {
        status: ServiceRunStatus.COMPLETED,
        completedAt,
        completionSource: ServiceRunSource.DRIVER,
      },
    });
    const assignment = await this.prisma.serviceAssignment.findUnique({
      where: { id: run.serviceAssignmentId },
      include: assignmentInclude,
    });
    if (!assignment?.serviceRun)
      throw new NotFoundException("Service assignment for run not found");
    if (
      updated.count === 0 &&
      assignment.serviceRun.status !== ServiceRunStatus.COMPLETED
    ) {
      throw new ConflictException("Service run is not in progress");
    }

    if (updated.count === 1) {
      await this.auditLogsService.logAction(
        userId,
        "SERVICE_RUN_FINISH",
        "ServiceRun",
        run.id,
        {
          serviceAssignmentId: assignment.id,
        },
      );
    }
    return this.mapDriverAssignment(assignment);
  }

  /**
   * Cancela una asignación que aún no inició. Libera la ventana del bus y del conductor
   * (las restricciones de solapamiento solo aplican a asignaciones ASSIGNED).
   */
  async cancelAssignment(assignmentId: string, actorId: string) {
    const { assignment, changed } = await this.prisma.$transaction(
      async (tx) => {
        // Mismo bloqueo que el inicio del recorrido: si el conductor lo inicia a la vez, una de las dos
        // operaciones espera y ve el resultado de la otra (nunca queda cancelada y en curso).
        await this.lockOperationalResources(tx, [`assignment:${assignmentId}`]);
        const current = await tx.serviceAssignment.findUnique({
          where: { id: assignmentId },
          include: assignmentInclude,
        });
        if (!current)
          throw new NotFoundException("Service assignment not found");
        if (current.serviceRun) {
          throw new ConflictException(
            "ASSIGNMENT_ALREADY_STARTED: an assignment with a service run cannot be cancelled",
          );
        }
        if (current.status === ServiceAssignmentStatus.CANCELLED) {
          return { assignment: current, changed: false };
        }
        const updated = await tx.serviceAssignment.update({
          where: { id: assignmentId },
          data: { status: ServiceAssignmentStatus.CANCELLED },
          include: assignmentInclude,
        });
        return { assignment: updated, changed: true };
      },
    );
    if (!changed) return this.mapAdminAssignment(assignment);

    await this.auditLogsService.logAction(
      actorId,
      "SERVICE_ASSIGNMENT_CANCEL",
      "ServiceAssignment",
      assignmentId,
      { vehicleId: assignment.vehicleId, driverId: assignment.driverId },
    );
    return this.mapAdminAssignment(assignment);
  }

  /**
   * Inicia el ServiceRun de una asignación (conductor o sistema). Idempotente si ya está en curso;
   * rechaza asignaciones canceladas, ya completadas o con el conductor/vehículo ocupado.
   */
  private async startRunForAssignment(
    assignmentId: string,
    source: ServiceRunSource,
  ): Promise<AssignmentRecord> {
    const assignment = await this.prisma.serviceAssignment.findUnique({
      where: { id: assignmentId },
      select: { id: true, driverId: true, vehicleId: true },
    });
    if (!assignment)
      throw new NotFoundException("Service assignment not found");
    return this.prisma.$transaction(async (tx) => {
      await this.lockOperationalResources(tx, [
        `assignment:${assignment.id}`,
        `driver:${assignment.driverId}`,
        `vehicle:${assignment.vehicleId}`,
      ]);
      const locked = await tx.serviceAssignment.findUnique({
        where: { id: assignment.id },
        include: assignmentInclude,
      });
      if (!locked) throw new NotFoundException("Service assignment not found");
      if (locked.status !== ServiceAssignmentStatus.ASSIGNED) {
        throw new ConflictException(
          "Service assignment is not available to start",
        );
      }
      if (locked.serviceRun) {
        if (locked.serviceRun.status === ServiceRunStatus.IN_PROGRESS)
          return locked;
        throw new ConflictException(
          "ALREADY_COMPLETED: assignment already has a completed service run",
        );
      }

      const currentRun = await tx.serviceRun.findFirst({
        where: {
          status: ServiceRunStatus.IN_PROGRESS,
          serviceAssignment: {
            OR: [
              { driverId: locked.driverId },
              { vehicleId: locked.vehicleId },
            ],
          },
        },
        select: { id: true },
      });
      if (currentRun) {
        throw new ConflictException(
          "Driver or vehicle already has a service run in progress",
        );
      }

      return tx.serviceAssignment.update({
        where: { id: locked.id },
        data: {
          serviceRun: {
            create: {
              status: ServiceRunStatus.IN_PROGRESS,
              startedAt: new Date(),
              startSource: source,
            },
          },
        },
        include: assignmentInclude,
      });
    });
  }

  /** Inicio automático (OPERATIONS_AUTO_RUN). Devuelve null si no corresponde iniciarlo. */
  async startRunAutomatically(
    assignmentId: string,
  ): Promise<{ runId: string } | null> {
    try {
      const result = await this.startRunForAssignment(
        assignmentId,
        ServiceRunSource.SYSTEM,
      );
      if (result.serviceRun?.startSource !== ServiceRunSource.SYSTEM) return null;
      await this.auditLogsService.logAction(
        undefined,
        "SERVICE_RUN_AUTO_START",
        "ServiceRun",
        result.serviceRun.id,
        { serviceAssignmentId: result.id, vehicleId: result.vehicleId },
      );
      return { runId: result.serviceRun.id };
    } catch (error) {
      if (error instanceof ConflictException || error instanceof NotFoundException)
        return null;
      throw error;
    }
  }

  /** Cierre automático de un run que quedó abierto tras su ventana planificada. */
  async finishRunAutomatically(runId: string): Promise<boolean> {
    const updated = await this.prisma.serviceRun.updateMany({
      where: { id: runId, status: ServiceRunStatus.IN_PROGRESS },
      data: {
        status: ServiceRunStatus.COMPLETED,
        completedAt: new Date(),
        completionSource: ServiceRunSource.SYSTEM,
      },
    });
    if (updated.count === 1) {
      await this.auditLogsService.logAction(
        undefined,
        "SERVICE_RUN_AUTO_FINISH",
        "ServiceRun",
        runId,
        {},
      );
    }
    return updated.count === 1;
  }

  private async resolveActiveDriver(userId: string): Promise<{ id: string }> {
    const driver = await this.prisma.driver.findUnique({
      where: { userId },
      select: { id: true, status: true },
    });
    if (!driver)
      throw new NotFoundException(
        "Driver profile not found for authenticated user",
      );
    if (driver.status !== DriverStatus.ACTIVE)
      throw new ForbiddenException("Driver profile is inactive");
    return driver;
  }

  private requiredCivilDate(value: string): Date {
    const date = parseCivilDate(value);
    if (!date)
      throw new BadRequestException(
        "date must use a real YYYY-MM-DD civil date",
      );
    return date;
  }

  private async lockOperationalResources(
    tx: Prisma.TransactionClient,
    resources: string[],
  ): Promise<void> {
    for (const resource of [...resources].sort()) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${resource}, 0))`;
    }
  }

  private mapAdminAssignment(assignment: AssignmentRecord) {
    return {
      id: assignment.id,
      status: assignment.status,
      plannedStartAt: assignment.plannedStartAt,
      plannedEndAt: assignment.plannedEndAt,
      createdAt: assignment.createdAt,
      updatedAt: assignment.updatedAt,
      departure: {
        id: assignment.scheduledDeparture.id,
        serviceDate: civilDateToIso(assignment.scheduledDeparture.serviceDate),
        scheduledTime: formatTime(assignment.scheduledDeparture.scheduledTime),
        direction: assignment.scheduledDeparture.direction,
        serviceLine: assignment.scheduledDeparture.serviceLine,
      },
      vehicle: assignment.vehicle,
      driver: assignment.driver,
      journeyTemplate: {
        id: assignment.journeyTemplate.id,
        routePath: assignment.journeyTemplate.routePath,
      },
      operation: assignment.serviceRun
        ? {
            id: assignment.serviceRun.id,
            status: assignment.serviceRun.status,
            startedAt: assignment.serviceRun.startedAt,
            completedAt: assignment.serviceRun.completedAt,
          }
        : null,
    };
  }

  mapJourneyFromTemplate(jt?: {
    routePath: {
      id: string;
      code: string;
      displayName: string;
      direction: "IDA" | "RETORNO";
      stops?: Array<{
        stopOrder: number;
        stop: {
          id: string;
          name: string;
          reference: string | null;
          latitude: Prisma.Decimal | number | unknown;
          longitude: Prisma.Decimal | number | unknown;
        };
      }>;
    };
    stopTimes?: Array<{
      offsetMinutes: number;
      routePathStop: {
        stopOrder: number;
        stop: {
          id: string;
          name: string;
          reference: string | null;
          latitude: Prisma.Decimal | number | unknown;
          longitude: Prisma.Decimal | number | unknown;
        };
      };
    }>;
  }) {
    if (!jt) return null;

    if (jt.stopTimes && jt.stopTimes.length > 0) {
      const sorted = [...jt.stopTimes].sort(
        (a, b) => a.routePathStop.stopOrder - b.routePathStop.stopOrder,
      );
      const stops = sorted.map((st) => ({
        order: st.routePathStop.stopOrder,
        id: st.routePathStop.stop.id,
        name: st.routePathStop.stop.name,
        reference: st.routePathStop.stop.reference,
        latitude: Number(st.routePathStop.stop.latitude),
        longitude: Number(st.routePathStop.stop.longitude),
        offsetMinutes: st.offsetMinutes,
      }));
      const durationMinutes =
        stops.length > 0 ? Math.max(...stops.map((s) => s.offsetMinutes)) : 0;
      return {
        routePathId: jt.routePath.id,
        code: jt.routePath.code,
        displayName: jt.routePath.displayName,
        direction: jt.routePath.direction,
        durationMinutes,
        stops,
      };
    }

    const sortedStops = [...(jt.routePath.stops ?? [])].sort(
      (a, b) => a.stopOrder - b.stopOrder,
    );
    const stops = sortedStops.map((rps) => ({
      order: rps.stopOrder,
      id: rps.stop.id,
      name: rps.stop.name,
      reference: rps.stop.reference,
      latitude: Number(rps.stop.latitude),
      longitude: Number(rps.stop.longitude),
      offsetMinutes: 0,
    }));

    return {
      routePathId: jt.routePath.id,
      code: jt.routePath.code,
      displayName: jt.routePath.displayName,
      direction: jt.routePath.direction,
      durationMinutes: 0,
      stops,
    };
  }

  mapStudentDeparture(departure: {
    id: string;
    serviceDate: Date;
    scheduledTime: Date;
    direction: "IDA" | "RETORNO";
    serviceLine: {
      id: string;
      code: string;
      name: string;
      description: string | null;
      campus: { id: string; code: string; name: string };
    };
    sourceScheduleTime?: {
      journeyTemplates?: Array<
        NonNullable<Parameters<OperationalService["mapJourneyFromTemplate"]>[0]>
      >;
    };
    serviceAssignments: Array<{
      id: string;
      status: ServiceAssignmentStatus;
      vehicle: {
        code: string;
        plate: string;
        capacity: number;
      };
      driver: {
        name: string;
      };
      plannedStartAt: Date;
      plannedEndAt: Date;
      journeyTemplate?: Parameters<
        OperationalService["mapJourneyFromTemplate"]
      >[0];
      serviceRun: {
        status: "IN_PROGRESS" | "COMPLETED";
        startedAt: Date;
        completedAt: Date | null;
      } | null;
    }>;
  }) {
    const assignments = departure.serviceAssignments.map((assignment) =>
      this.mapStudentAssignment(assignment),
    );
    const assignmentStates: AssignmentOperationalState[] = assignments.map(
      (assignment) => assignment.operationStatus,
    );
    const state = deriveScheduledDepartureState(assignmentStates);

    let scheduledJourney = null;

    if (assignments.length === 1) {
      // CASE C: 1 assignment -> use assignment's journeyTemplate
      scheduledJourney = assignments[0]?.journey ?? null;
    } else if (assignments.length > 1) {
      // CASE D: Multiple assignments -> if all share same routePath, expose it; otherwise null
      const firstRouteId = assignments[0]?.journey?.routePathId;
      const allSame = assignments.every(
        (a) => a.journey?.routePathId === firstRouteId,
      );
      scheduledJourney = allSame ? (assignments[0]?.journey ?? null) : null;
    } else {
      // CASE A & B: 0 assignments
      const templates = departure.sourceScheduleTime?.journeyTemplates ?? [];
      if (templates.length === 1) {
        // CASE A: exactly 1 template -> unique programmed journey
        scheduledJourney = this.mapJourneyFromTemplate(templates[0]);
      } else {
        // CASE B: >1 templates -> ambiguous / not determined yet -> null
        scheduledJourney = null;
      }
    }

    return {
      id: departure.id,
      serviceDate: civilDateToIso(departure.serviceDate),
      scheduledTime: formatTime(departure.scheduledTime),
      direction: departure.direction,
      state,
      assignmentCount: assignments.length,
      serviceLine: departure.serviceLine,
      journey: scheduledJourney,
      assignments,
    };
  }

  private mapStudentAssignment(assignment: {
    id: string;
    status: ServiceAssignmentStatus;
    vehicle: {
      code: string;
      plate: string;
      capacity: number;
    };
    driver: {
      name: string;
    };
    plannedStartAt: Date;
    plannedEndAt: Date;
    journeyTemplate?: Parameters<
      OperationalService["mapJourneyFromTemplate"]
    >[0];
    serviceRun: {
      status: "IN_PROGRESS" | "COMPLETED";
      startedAt: Date;
      completedAt: Date | null;
    } | null;
  }) {
    return {
      id: assignment.id,
      operationStatus: operationalState(assignment),
      vehicle: {
        code: assignment.vehicle.code,
        plate: assignment.vehicle.plate,
        capacity: assignment.vehicle.capacity,
      },
      driverName: assignment.driver.name,
      plannedStartAt: assignment.plannedStartAt,
      plannedEndAt: assignment.plannedEndAt,
      journey: this.mapJourneyFromTemplate(assignment.journeyTemplate),
      run: assignment.serviceRun
        ? {
            status: assignment.serviceRun.status,
            startedAt: assignment.serviceRun.startedAt,
            completedAt: assignment.serviceRun.completedAt,
          }
        : null,
    };
  }

  private mapDriverAssignment(assignment: AssignmentRecord) {
    return {
      id: assignment.id,
      operationalStatus: operationalState(assignment),
      plannedStartAt: assignment.plannedStartAt,
      plannedEndAt: assignment.plannedEndAt,
      departure: {
        id: assignment.scheduledDeparture.id,
        serviceDate: civilDateToIso(assignment.scheduledDeparture.serviceDate),
        scheduledTime: formatTime(assignment.scheduledDeparture.scheduledTime),
        direction: assignment.scheduledDeparture.direction,
        serviceLine: assignment.scheduledDeparture.serviceLine,
      },
      vehicle: assignment.vehicle,
      journey: {
        id: assignment.journeyTemplate.id,
        routePath: {
          ...assignment.journeyTemplate.routePath,
          // Coordenadas como número (Prisma.Decimal se serializa como texto) para el mapa del conductor.
          stops: assignment.journeyTemplate.routePath.stops.map((routeStop) => ({
            stopOrder: routeStop.stopOrder,
            stop: {
              ...routeStop.stop,
              latitude: Number(routeStop.stop.latitude),
              longitude: Number(routeStop.stop.longitude),
            },
          })),
        },
      },
      run: assignment.serviceRun,
    };
  }
}
