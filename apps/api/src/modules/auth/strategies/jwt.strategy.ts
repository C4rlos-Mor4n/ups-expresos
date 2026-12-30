import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { JwtPayload } from '../../../common/types/jwt-payload.type';
import { AppConfig } from '../../../config/app.config';
import { PrismaService } from '../../../database/prisma.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const appConfig = configService.get<AppConfig>('app', { infer: true });
    const jwtConfig = appConfig?.jwt;

    if (!jwtConfig) {
      throw new Error('JWT configuration is missing');
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtConfig.accessSecret,
    });
  }

  async validate(payload: JwtPayload): Promise<JwtPayload> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { isActive: true, email: true, role: true },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('User is no longer active');
    }

    // El rol sale de la base y no del token: quitar permisos surte efecto de inmediato, sin esperar a
    // que venza el access token.
    return {
      sub: payload.sub,
      email: user.email,
      role: user.role,
    };
  }
}
