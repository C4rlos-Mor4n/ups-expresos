import { LoggerService } from '@nestjs/common';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Response, Test } from 'supertest';

const SECRET_FIELDS = new Set(['accessToken', 'refreshToken', 'devCode']);
const MAX_ITEMS = 5;

/** Oculta tokens y códigos, y acorta las listas largas: la evidencia se adjunta a un documento. */
function clean(value: unknown, key = ''): unknown {
  // `code` es también el código de un bus o de una línea; solo se oculta el de acceso, de 6 dígitos.
  if (typeof value === 'string' && (SECRET_FIELDS.has(key) || (key === 'code' && /^\d{6}$/.test(value)))) return '[oculto]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => clean(item));
    return value.length > MAX_ITEMS ? [...items, `… ${value.length - MAX_ITEMS} más`] : items;
  }
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
  }
  return value;
}

/** Guarda en memoria lo que la API escribe en su registro. */
export class MemoryLogger implements LoggerService {
  readonly lines: string[] = [];
  private add(level: string, args: unknown[]): void {
    this.lines.push(`${level} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
  }
  log(...args: unknown[]): void { this.add('LOG', args); }
  error(...args: unknown[]): void { this.add('ERROR', args); }
  warn(...args: unknown[]): void { this.add('WARN', args); }
}

/** Bitácora de un caso de prueba. Solo se escribe a disco si existe ABET_EVIDENCE_DIR. */
export class Evidence {
  private readonly lines: string[] = [];
  constructor(private readonly id: string, private readonly name: string) {}

  note(label: string, value?: unknown): void {
    this.lines.push(value === undefined ? label : `${label}: ${JSON.stringify(clean(value))}`);
  }

  async send(label: string, test: Test, body?: object): Promise<Response> {
    const response = await (body ? test.send(body) : test);
    const url = new URL(test.url);
    this.lines.push(
      `> ${label}`,
      `  ${test.method} ${url.pathname}${url.search}`,
      ...(body ? [`  cuerpo: ${JSON.stringify(clean(body))}`] : []),
      `  respuesta ${response.status}: ${JSON.stringify(clean(response.body))}`,
    );
    return response;
  }

  write(result: 'APROBADO' | 'FALLIDO', startedAt: Date, detail?: string): void {
    const dir = process.env.ABET_EVIDENCE_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${this.id}.txt`),
      [`Caso: ${this.id}`, `Nombre: ${this.name}`, `Inicio (UTC): ${startedAt.toISOString()}`, `Resultado: ${result}`, '', ...this.lines, ...(detail ? ['', detail] : []), ''].join('\n'),
    );
  }
}
