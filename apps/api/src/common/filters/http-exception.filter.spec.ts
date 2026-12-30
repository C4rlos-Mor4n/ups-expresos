import { ArgumentsHost, BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalExceptionFilter } from './http-exception.filter';

describe('GlobalExceptionFilter', () => {
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  const run = (exception: unknown, headersSent = false) => {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const request = { method: 'POST', originalUrl: '/integrations/hunter/dataforward?api_key=clave-secreta' };
    const host = {
      switchToHttp: () => ({ getResponse: () => ({ status, headersSent }), getRequest: () => request }),
    } as unknown as ArgumentsHost;
    new GlobalExceptionFilter().catch(exception, host);
    return { status: status.mock.calls[0]?.[0] as number | undefined, body: json.mock.calls[0]?.[0] };
  };
  const prismaError = (code: string) =>
    new Prisma.PrismaClientKnownRequestError('detalle interno', { code, clientVersion: 'test' });

  it('keeps HTTP exceptions as they are and does not log client errors', () => {
    expect(run(new BadRequestException(['name is required']))).toMatchObject({
      status: 400,
      body: { statusCode: 400, message: ['name is required'] },
    });
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['P2002', 409],
    ['P2025', 404],
    ['P2023', 400],
    ['P2024', 503],
    ['P2010', 500],
  ])('maps Prisma %s to %i without exposing details', (code, status) => {
    const result = run(prismaError(code));
    expect(result.status).toBe(status);
    expect(JSON.stringify(result.body)).not.toContain('detalle interno');
  });

  it('answers 413 (not 500) when the body parser rejects the size', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), { status: 413, expose: true });
    expect(run(tooLarge).status).toBe(413);
    expect(error).not.toHaveBeenCalled();
  });

  it('logs server errors with the route but never the query string', () => {
    expect(run(new Error('boom')).body).toMatchObject({ statusCode: 500, message: 'Internal server error' });
    run(new ServiceUnavailableException('sin servicio'));
    expect(error).toHaveBeenCalledWith('500 POST /integrations/hunter/dataforward', expect.stringContaining('boom'));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([...error.mock.calls, ...warn.mock.calls])).not.toContain('clave-secreta');
  });

  it('does not write twice when the response already started', () => {
    expect(run(new Error('boom'), true).status).toBeUndefined();
  });
});
