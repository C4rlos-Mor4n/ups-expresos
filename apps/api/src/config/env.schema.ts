import { z } from 'zod';

// Helper para parsear booleanos de variables de entorno
const parseBoolean = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    if (val === 'true' || val === '1') return true;
    if (val === 'false' || val === '0' || val === '') return false;
    return false;
  })
  .default(false);

// Variables opcionales que docker-compose inyecta como cadena vacía cuando no se definen.
const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);

// Lista separada por comas → valores en minúsculas, sin espacios ni vacíos.
// Los correos y dominios se comparan en minúsculas (el DTO normaliza la entrada).
export const parseList = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

const MIN_JWT_SECRET_LENGTH = 32;

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  APP_NAME: z.string().default('UPS GO API'),
  DATABASE_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  OTP_EXPIRES_MINUTES: z.coerce.number().int().positive().default(10),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  AUTH_DEV_EXPOSE_OTP: parseBoolean,
  ALLOWED_EMAIL_DOMAINS: z.string().min(1),
  SUPER_ADMIN_EMAILS: z.string().default(''),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  APP_PUBLIC_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  SWAGGER_ENABLED: parseBoolean.default(false),
  SWAGGER_PATH: z.string().default('docs'),
  THROTTLE_TTL: z.coerce.number().int().positive().default(60000),
  THROTTLE_LIMIT: z.coerce.number().int().positive().default(60),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  SMTP_HOST: z.preprocess(emptyToUndefined, z.string().optional()),
  SMTP_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
  SMTP_SECURE: parseBoolean,
  SMTP_USER: z.preprocess(emptyToUndefined, z.string().optional()),
  SMTP_PASS: z.preprocess(emptyToUndefined, z.string().optional()),
  SMTP_FROM: z.preprocess(emptyToUndefined, z.string().email().optional()),
  // Tracking / Hunter DataForward. Sin token el webhook queda deshabilitado (responde 503).
  HUNTER_WEBHOOK_TOKEN: z.preprocess(emptyToUndefined, z.string().min(24).optional()),
  HUNTER_ALLOWED_IPS: z.string().default(''),
  TRACKING_LIVE_SECONDS: z.coerce.number().int().positive().default(120),
  TRACKING_STALE_SECONDS: z.coerce.number().int().positive().default(900),
  TRACKING_HISTORY_DAYS: z.coerce.number().int().positive().default(30),
  // Operación automática de recorridos: off | schedule | schedule_with_gps
  OPERATIONS_AUTO_RUN: z.enum(['off', 'schedule', 'schedule_with_gps']).default('off'),
  OPERATIONS_AUTO_START_GRACE_MINUTES: z.coerce.number().int().min(1).default(20),
  OPERATIONS_AUTO_FINISH_AFTER_MINUTES: z.coerce.number().int().min(1).default(30),
  // Días de salidas que el mantenimiento de horarios mantiene generados por adelantado. 0 = desactivado.
  SCHEDULE_HORIZON_DAYS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(180).default(30)),
}).refine(
  (data) => {
    if (data.NODE_ENV === 'production') {
      if (data.AUTH_DEV_EXPOSE_OTP) {
        console.error('❌ AUTH_DEV_EXPOSE_OTP must be false in production');
        return false;
      }
      if (data.JWT_ACCESS_SECRET.startsWith('change-me')) {
        console.error('❌ JWT_ACCESS_SECRET cannot use default value in production');
        return false;
      }
      if (data.JWT_REFRESH_SECRET.startsWith('change-me')) {
        console.error('❌ JWT_REFRESH_SECRET cannot use default value in production');
        return false;
      }
      // Con un secreto corto los tokens se pueden falsificar por fuerza bruta sin tocar la API; con el
      // mismo en ambos, un refresh token (7 días) valdría también como access token.
      if (Math.min(data.JWT_ACCESS_SECRET.length, data.JWT_REFRESH_SECRET.length) < MIN_JWT_SECRET_LENGTH) {
        console.error(`❌ JWT_ACCESS_SECRET and JWT_REFRESH_SECRET need at least ${MIN_JWT_SECRET_LENGTH} characters in production`);
        return false;
      }
      if (data.JWT_ACCESS_SECRET === data.JWT_REFRESH_SECRET) {
        console.error('❌ JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different in production');
        return false;
      }
      // En producción, SMTP es obligatorio
      if (!data.SMTP_HOST) {
        console.error('❌ SMTP_HOST is required in production');
        return false;
      }
      if (!data.SMTP_USER) {
        console.error('❌ SMTP_USER is required in production');
        return false;
      }
      if (!data.SMTP_PASS) {
        console.error('❌ SMTP_PASS is required in production');
        return false;
      }
      if (!data.SMTP_FROM) {
        console.error('❌ SMTP_FROM is required in production');
        return false;
      }
    }
    return true;
  },
  { message: 'Production environment validation failed. Check console for details.' },
);
