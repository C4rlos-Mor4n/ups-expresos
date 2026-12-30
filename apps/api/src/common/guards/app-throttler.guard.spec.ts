import 'reflect-metadata';
import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
  Post,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Throttle, ThrottlerModule } from '@nestjs/throttler';
import * as request from 'supertest';
import { RateLimit } from '../decorators/rate-limit.decorator';
import { MemoryThrottlerStorage } from '../throttling/memory-throttler.storage';
import { AppThrottlerGuard } from './app-throttler.guard';

/** Hace de JwtAuthGuard: `x-session` es una sesión válida; cualquier Authorization no crea usuario. */
@Injectable()
class FakeSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string>; user?: { sub: string } }>();
    const sub = req.headers['x-session'];
    if (sub) req.user = { sub };
    return true;
  }
}

@Controller()
class DemoController {
  @Get('data')
  data(): string {
    return 'ok';
  }

  @Post('code')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @RateLimit({ by: 'email', limit: 2, ttl: 60_000 })
  code(@Body() _body: unknown): string {
    return 'ok';
  }

  @Post('verify')
  @Throttle({ default: { limit: 50, ttl: 60_000 } })
  @RateLimit({ by: 'email-ip', limit: 2, ttl: 60_000 })
  verify(@Body() _body: unknown): string {
    return 'ok';
  }
}

describe('AppThrottlerGuard', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({ storage: new MemoryThrottlerStorage(), throttlers: [{ ttl: 60_000, limit: 3 }] }),
      ],
      controllers: [DemoController],
      providers: [
        { provide: APP_GUARD, useClass: FakeSessionGuard },
        { provide: APP_GUARD, useClass: AppThrottlerGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    await app.init();
  });

  afterEach(() => app.close());

  const statuses = async (count: number, send: (i: number) => request.Test): Promise<number[]> => {
    const result: number[] = [];
    for (let i = 0; i < count; i += 1) result.push((await send(i)).status);
    return result;
  };
  const get = (ip: string, session?: string) => {
    const req = request(app.getHttpServer()).get('/data').set('X-Forwarded-For', ip);
    return session ? req.set('X-Session', session) : req;
  };
  const code = (ip: string, email: unknown) =>
    request(app.getHttpServer()).post('/code').set('X-Forwarded-For', ip).send({ email });

  it('does not let one student exhaust the limit of others behind the same campus IP', async () => {
    expect(await statuses(4, () => get('203.0.113.1', 'ana'))).toEqual([200, 200, 200, 429]);
    expect(await statuses(3, () => get('203.0.113.1', 'luis'))).toEqual([200, 200, 200]);
  });

  it('follows the user when the IP changes', async () => {
    expect(await statuses(4, (i) => get(`203.0.113.${i}`, 'ana'))).toEqual([200, 200, 200, 429]);
  });

  it('falls back to the IP without a verified session, whatever the token says', async () => {
    const forged = (i: number) => get('203.0.113.1').set('Authorization', `Bearer falso-${i}`);
    expect(await statuses(4, forged)).toEqual([200, 200, 200, 429]);
    expect((await get('203.0.113.2')).status).toBe(200);
  });

  it('limits each email strictly across IPs and spellings', async () => {
    const spellings = ['ana@ups.edu.ec', ' ANA@ups.edu.ec ', 'Ana@UPS.edu.ec'];
    const send = (i: number) => code(`203.0.113.${i}`, spellings[i]);
    expect(await statuses(3, send)).toEqual([201, 201, 429]);
    const blocked = await code('203.0.113.9', 'ana@ups.edu.ec');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('keeps a looser limit per IP for different emails and ignores a missing email', async () => {
    expect(await statuses(7, (i) => code('203.0.113.1', i === 0 ? 5 : `e${i}@ups.edu.ec`))).toEqual([
      201, 201, 201, 201, 201, 201, 429,
    ]);
  });

  it('counts a whole IPv6 /64 as one client', async () => {
    expect(await statuses(4, (i) => get(`2001:db8:1:2::${i + 1}`))).toEqual([200, 200, 200, 429]);
    expect((await get('2001:db8:1:3::1')).status).toBe(200);
  });

  it('email-ip: another network cannot exhaust the limit of the owner of the email', async () => {
    const verify = (ip: string) => request(app.getHttpServer()).post('/verify').set('X-Forwarded-For', ip).send({ email: 'ana@ups.edu.ec' });
    expect(await statuses(3, () => verify('198.51.100.7'))).toEqual([201, 201, 429]);
    expect((await verify('203.0.113.1')).status).toBe(201);
  });
});
