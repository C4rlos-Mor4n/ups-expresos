#!/usr/bin/env node
/**
 * Prueba de carga de UPS GO. SOLO LOCAL: crea datos ficticios en la base y se niega a correr
 * contra un servidor remoto.
 *
 * Reproduce el uso real con todos los estudiantes detrás de la MISMA IP (Wi-Fi del campus):
 *   - cada estudiante con el mapa abierto consulta la posición cada 10 s;
 *   - parte de ellos abre la app (campus → líneas → salidas → detalle);
 *   - los buses reportan por el webhook Hunter cada 30 s;
 *   - varios administradores miran el monitoreo.
 *
 * Requisitos: API levantada sobre una base con migraciones y datos de referencia
 * (scripts/seed-from-reference). Ver docs/operacion.md.
 *
 *   API_URL=http://localhost:3000 DATABASE_URL=postgresql://... \
 *   JWT_ACCESS_SECRET=... HUNTER_WEBHOOK_TOKEN=... \
 *   node scripts/carga/carga.mjs --etapas 300,1000,2000 --segundos 15 --buses 40
 */
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import http from 'node:http';

const requireApi = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { PrismaClient } = requireApi('@prisma/client');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const API = process.env.API_URL ?? 'http://localhost:3000';
const SECRET = process.env.JWT_ACCESS_SECRET;
const HUNTER = process.env.HUNTER_WEBHOOK_TOKEN;
const etapas = arg('etapas', '300,1000,2000').split(',').map(Number);
const SEGUNDOS = Number(arg('segundos', '15'));
const BUSES = Number(arg('buses', '40'));
const LOCALES = new Set(['localhost', '127.0.0.1']);
if (!LOCALES.has(new URL(API).hostname) || !LOCALES.has(new URL(process.env.DATABASE_URL).hostname)) {
  console.error('Esta prueba solo corre contra localhost.');
  process.exit(2);
}
if (!SECRET || !HUNTER) { console.error('Faltan JWT_ACCESS_SECRET y HUNTER_WEBHOOK_TOKEN.'); process.exit(2); }

const prisma = new PrismaClient();
const agent = new http.Agent({ keepAlive: true, maxSockets: 400 });
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const token = (u) => {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: u.id, email: u.email, role: u.role, iat: now, exp: now + 3600 })}`;
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
};

let muestras = [];
function pedir(nombre, metodo, ruta, headers = {}, cuerpo) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const datos = cuerpo ? JSON.stringify(cuerpo) : undefined;
    const fin = (estado, texto = '') => { muestras.push([nombre, performance.now() - t0, estado]); resolve({ estado, texto }); };
    const req = http.request(API + ruta, {
      method: metodo, agent, timeout: 15_000,
      headers: { 'x-forwarded-for': '190.15.1.1', ...(datos ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(datos) } : {}), ...headers },
    }, (res) => { let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => fin(res.statusCode, s)); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => fin(e.code ?? e.message));
    req.end(datos);
  });
}

async function preparar(maximo) {
  const usuarios = Array.from({ length: maximo }, (_, i) => ({ email: `carga-${i}@est.ups.edu.ec`, role: 'STUDENT', emailVerified: true }));
  usuarios.push(...Array.from({ length: 5 }, (_, i) => ({ email: `carga-admin-${i}@ups.edu.ec`, role: 'ADMIN', emailVerified: true })));
  await prisma.user.createMany({ data: usuarios, skipDuplicates: true });
  const filas = await prisma.user.findMany({ where: { email: { startsWith: 'carga-' } }, select: { id: true, email: true, role: true } });
  const estudiantes = filas.filter((u) => u.role === 'STUDENT').map((u) => ({ authorization: `Bearer ${token(u)}` }));
  const admins = filas.filter((u) => u.role === 'ADMIN').map((u) => ({ authorization: `Bearer ${token(u)}` }));

  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' });
  const salidas = await prisma.scheduledDeparture.findMany({
    where: { serviceDate: new Date(`${hoy}T00:00:00Z`), serviceAssignments: { none: {} } },
    select: { id: true, sourceScheduleTime: { select: { journeyTemplates: { select: { id: true }, take: 1 } } } }, take: BUSES,
  });
  if (!salidas.length) throw new Error('No hay salidas hoy: carga los datos de referencia primero.');
  const conAsignacion = [];
  for (const [i, salida] of salidas.entries()) {
    const vehiculo = await prisma.vehicle.upsert({ where: { plate: `CRG-${1000 + i}` }, update: {}, create: { plate: `CRG-${1000 + i}`, code: `CRG${1000 + i}`, capacity: 40 } });
    const correo = `carga-conductor-${i}@ups.edu.ec`;
    const usuario = await prisma.user.upsert({ where: { email: correo }, update: {}, create: { email: correo, role: 'DRIVER', emailVerified: true } });
    const conductor = await prisma.driver.upsert({ where: { userId: usuario.id }, update: {}, create: { userId: usuario.id, name: `Carga ${i}` } });
    await prisma.trackingDevice.upsert({ where: { provider_externalId: { provider: 'HUNTER', externalId: String(990000 + i) } }, update: { vehicleId: vehiculo.id }, create: { provider: 'HUNTER', externalId: String(990000 + i), vehicleId: vehiculo.id } });
    await prisma.serviceAssignment.create({ data: {
      scheduledDepartureId: salida.id, vehicleId: vehiculo.id, driverId: conductor.id, journeyTemplateId: salida.sourceScheduleTime.journeyTemplates[0].id,
      plannedStartAt: new Date(Date.now() - 600_000), plannedEndAt: new Date(Date.now() + 3_600_000),
      serviceRun: { create: { status: 'IN_PROGRESS', startedAt: new Date(Date.now() - 600_000) } },
    } });
    conAsignacion.push(salida.id);
  }
  return { estudiantes, admins, salidas: conAsignacion, hoy };
}

const p2 = (n) => String(n).padStart(2, '0');
let segundo = 0;
function reporteBus(i) {
  const d = new Date(Date.now() - (segundo++ % 3) * 1000);
  return { AliasEtiqueta: `CRG-${1000 + i}/`, FechaHora: `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`,
    Id: 990000 + i, Evento: 0, Suceso: 7, Latitud: -2.19 + Math.random() / 50, Longitud: -79.89 + Math.random() / 50, NumeroSatelites: 12, CalidadGPS: 1, EstadoIgnicion: 1, Velocidad: 15, Rumbo: 90, Altitud: 5 };
}

async function abrirApp(auth, hoy) {
  const campus = await pedir('campus', 'GET', '/student/campuses', auth);
  if (campus.estado !== 200) return;
  const lista = JSON.parse(campus.texto); if (!lista.length) return;
  const lineas = await pedir('lineas', 'GET', `/student/campuses/${lista[Math.floor(Math.random() * lista.length)].id}/service-lines`, auth);
  if (lineas.estado !== 200) return;
  // La pantalla de inicio pide las salidas de todas las líneas del campus en ambos sentidos.
  await Promise.all(JSON.parse(lineas.texto).flatMap((l) => ['IDA', 'RETORNO'].map((s) => pedir('salidas', 'GET', `/student/service-lines/${l.id}/departures?date=${hoy}&direction=${s}`, auth))));
}

const pct = (v, q) => v[Math.min(v.length - 1, Math.floor(v.length * q))];
function resumen(titulo, ms) {
  console.log(`\n== ${titulo}: ${muestras.length} solicitudes, ${(muestras.length / (ms / 1000)).toFixed(0)}/s`);
  const grupos = Map.groupBy(muestras, (m) => m[0]);
  const tabla = {};
  for (const [nombre, xs] of grupos) {
    const t = xs.map((x) => x[1]).sort((a, b) => a - b);
    const estados = {}; for (const x of xs) estados[x[2]] = (estados[x[2]] ?? 0) + 1;
    tabla[nombre] = { n: xs.length, p50: +pct(t, .5).toFixed(1), p95: +pct(t, .95).toFixed(1), p99: +pct(t, .99).toFixed(1), max: +t.at(-1).toFixed(1), estados: JSON.stringify(estados) };
  }
  console.table(tabla);
  muestras = [];
}

const { estudiantes, admins, salidas, hoy } = await preparar(Math.max(...etapas));
console.log(`Preparado: ${estudiantes.length} estudiantes, ${salidas.length} buses en recorrido, fecha ${hoy}`);
for (let i = 0; i < salidas.length; i++) await pedir('webhook', 'POST', '/integrations/hunter/dataforward', { 'x-api-key': HUNTER }, reporteBus(i));
muestras = [];

for (const n of etapas) {
  const pendientes = []; const t0 = performance.now(); let hechas = { live: 0, app: 0, bus: 0, admin: 0 };
  // Lazo abierto: las solicitudes salen a su hora aunque el servidor se atrase, como en la realidad.
  const tasas = { live: n / 10, app: n / 300, bus: BUSES / 30, admin: admins.length / 10 };
  while (performance.now() - t0 < SEGUNDOS * 1000) {
    const s = (performance.now() - t0) / 1000;
    while (hechas.live < s * tasas.live) { const k = hechas.live++; pendientes.push(pedir('posicion en vivo', 'GET', `/student/scheduled-departures/${salidas[k % salidas.length]}/live`, estudiantes[k % n])); }
    while (hechas.app < s * tasas.app) { const k = hechas.app++; pendientes.push(abrirApp(estudiantes[(k * 7) % n], hoy)); }
    while (hechas.bus < s * tasas.bus) { const k = hechas.bus++; pendientes.push(pedir('webhook', 'POST', '/integrations/hunter/dataforward', { 'x-api-key': HUNTER }, reporteBus(k % salidas.length))); }
    while (hechas.admin < s * tasas.admin) { const k = hechas.admin++; pendientes.push(pedir('monitoreo', 'GET', '/admin/tracking/fleet', admins[k % admins.length])); }
    await new Promise((r) => setTimeout(r, 5));
  }
  await Promise.all(pendientes);
  resumen(`${n} estudiantes con el mapa abierto`, performance.now() - t0);
}
await prisma.$disconnect();
agent.destroy();
