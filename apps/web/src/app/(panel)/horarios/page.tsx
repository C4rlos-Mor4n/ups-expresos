"use client";

import { useEffect, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { fetcher, send } from "@/lib/client/api";
import { addDays, DIRECTION_LABEL, friendlyError, STATUS_LABEL, todayGuayaquil } from "@/lib/format";
import type { Calendar as BaseCalendar, ServiceLine, TimetableRow } from "@/lib/types";
import { Badge, Button, Card, EmptyState, ErrorNote, Field, Input, Modal, PageHeader, Select, Table, Td, statusTone } from "@/components/ui";

const DAY: Record<string, string> = { MONDAY: "L", TUESDAY: "M", WEDNESDAY: "X", THURSDAY: "J", FRIDAY: "V", SATURDAY: "S", SUNDAY: "D" };

const REASON_LABEL: Record<string, string> = { HOLIDAY: "Feriado", VACATION: "Vacaciones", EXAM_PERIOD: "Exámenes" };
const EFFECT_LABEL: Record<string, string> = { NO_SERVICE: "Sin servicio", REPLACE_TIMES: "Horario especial", ADD_TIMES: "Salidas adicionales" };
const HOLIDAY_STATUS_LABEL: Record<string, string> = {
  REGISTERED: "registrado",
  ALREADY_REGISTERED: "ya estaba registrado",
  NO_PUBLISHED_CALENDAR: "sin calendario publicado para esa fecha; no se registró",
  CONFLICTING_EXCEPTION: "ya tiene un horario especial ese día; no se registró",
};

type Calendar = BaseCalendar & { autoRenew: boolean };

/** Ajuste de las salidas ya generadas que devuelve la API al cambiar un horario publicado. */
interface DepartureChanges {
  removed: number;
  created: number;
  retained: Array<{ id: string; serviceDate: string; scheduledTime: string; direction: string }>;
}
interface ServiceExceptionItem {
  id: string;
  serviceDate: string;
  direction: string | null;
  reason: string;
  effect: string;
  status: string;
  description: string;
}
interface HolidayResult {
  serviceDate: string;
  lines: Array<{ serviceLine: { id: string; name: string }; status: string; departures?: DepartureChanges }>;
}

function scheduleError(error: unknown): string {
  const message = (error as Error).message;
  if (message.includes("CALENDAR_ENDS_BEFORE_CURRENT")) return "Este calendario termina antes que el vigente y dejaría la línea sin horario. Si es un reemplazo definitivo, activa la renovación automática.";
  if (message.includes("CALENDAR_OVERLAP")) return "Otro calendario publicado de esta línea cubre parte de esas fechas. Ajusta las fechas o archiva el otro calendario.";
  if (message.includes("validUntil must be after")) return "La nueva fecha de fin debe ser posterior a la actual.";
  return friendlyError(message);
}

function changesText({ removed, created }: DepartureChanges): string {
  return `${removed} salidas retiradas · ${created} creadas`;
}

/** Salidas que ya no corresponden al horario pero tienen buses asignados: la API no las borra. */
function RetainedNote({ changes }: { changes?: DepartureChanges }) {
  if (!changes?.retained.length) return null;
  return (
    <div className="mt-1 text-danger">
      {changes.retained.length} salida(s) con bus asignado se conservan y los estudiantes las siguen viendo. Revísalas en Salidas:{" "}
      {changes.retained.slice(0, 5).map((d) => `${d.serviceDate} ${d.scheduledTime.slice(0, 5)} ${DIRECTION_LABEL[d.direction]}`).join(", ")}
      {changes.retained.length > 5 ? "…" : ""}
    </div>
  );
}

interface MaterializationResult {
  direction: string;
  created: number;
  existingSame: number;
  existingDifferent: number;
  noServiceDates: number;
  errors: number;
}

export default function SchedulesPage() {
  const { data: lines } = useSWR<ServiceLine[]>("admin/operational/service-lines", fetcher);
  const [lineId, setLineId] = useState("");
  useEffect(() => {
    if (!lineId && lines?.[0]) setLineId(lines[0].id);
  }, [lines, lineId]);
  const { data: calendars, error, mutate } = useSWR<Calendar[]>(lineId ? `admin/schedules/calendars?serviceLineId=${lineId}` : null, fetcher);
  const [selected, setSelected] = useState<Calendar | null>(null);
  const [creating, setCreating] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [extending, setExtending] = useState<Calendar | null>(null);
  const [holiday, setHoliday] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [changes, setChanges] = useState<DepartureChanges | null>(null);

  const toggleRenewal = async (calendar: Calendar) => {
    setActionError(null);
    try {
      await send("PATCH", `admin/schedules/calendars/${calendar.id}/validity`, { autoRenew: !calendar.autoRenew });
      await mutate();
    } catch (e) {
      setActionError(scheduleError(e));
    }
  };

  const lifecycle = async (calendar: Calendar, action: "publish" | "archive") => {
    const question = action === "publish"
      ? `¿Publicar “${calendar.name}”? Si otro calendario publicado sigue vigente, terminará el día antes de que empiece este (${calendar.validFrom.slice(0, 10)})${calendar.autoRenew ? " y este lo reemplazará de forma definitiva" : ""}.`
      : `¿Archivar “${calendar.name}”? No se puede deshacer.${calendar.status === "PUBLISHED" ? " Se retirarán sus próximas salidas sin bus asignado." : ""}`;
    if (!confirm(question)) return;
    setActionError(null);
    setChanges(null);
    try {
      const result = await send<{ departures?: DepartureChanges }>("POST", `admin/schedules/calendars/${calendar.id}/${action}`);
      setChanges(result.departures ?? null);
      await mutate();
    } catch (e) {
      setActionError(scheduleError(e));
    }
  };

  return (
    <>
      <PageHeader
        title="Horarios"
        description="Calendarios de servicio por línea. Las salidas de los próximos días se generan solas a partir del calendario publicado, y la renovación automática extiende su vigencia antes de que venza."
        actions={
          <>
            <Button tone="outline" onClick={() => setCreating(true)} disabled={!lineId}>+ Nuevo calendario</Button>
            <Button tone="outline" onClick={() => setHoliday(true)} disabled={!lineId}>Registrar feriado</Button>
            <Button tone="gold" onClick={() => setGenerating(true)} disabled={!lineId}>Generar salidas</Button>
          </>
        }
      />
      <Card className="mb-6">
        <Field label="Línea">
          <Select value={lineId} onChange={(e) => { setLineId(e.target.value); setSelected(null); setChanges(null); setActionError(null); }}>
            {(lines ?? []).map((l) => <option key={l.id} value={l.id}>{l.name} · {l.campus.name}</option>)}
          </Select>
        </Field>
      </Card>
      <ErrorNote error={error} />
      {actionError ? <div className="mb-4"><ErrorNote error={actionError} /></div> : null}
      {changes ? (
        <div className="mb-4 rounded-xl bg-ok-soft px-4 py-3 text-sm">
          Próximas salidas actualizadas: {changesText(changes)}.
          <RetainedNote changes={changes} />
        </div>
      ) : null}
      <Table head={["Calendario", "Vigencia", "Renovación", "Horarios", "Estado", ""]} empty={calendars && calendars.length === 0 ? <EmptyState title="Esta línea no tiene calendarios" /> : null}>
        {(calendars ?? []).map((c) => (
          <tr key={c.id} className={selected?.id === c.id ? "bg-brand-soft/40" : undefined}>
            <Td className="font-semibold">{c.name}</Td>
            <Td>{c.validFrom.slice(0, 10)} → {c.validUntil.slice(0, 10)}</Td>
            <Td className="whitespace-nowrap">
              {c.status === "ARCHIVED" ? "—" : (
                <label className="inline-flex cursor-pointer items-center gap-2">
                  <input type="checkbox" checked={c.autoRenew} onChange={() => void toggleRenewal(c)} />
                  Automática
                </label>
              )}
            </Td>
            <Td>{c.patternCount} patrones · {c.scheduleTimeCount} horas</Td>
            <Td><Badge tone={statusTone(c.status)}>{STATUS_LABEL[c.status] ?? c.status}</Badge></Td>
            <Td className="whitespace-nowrap text-right">
              <Button tone="ghost" onClick={() => setSelected(c)}>Ver horarios</Button>
              {c.status === "DRAFT" ? <Button tone="ghost" onClick={() => void lifecycle(c, "publish")}>Publicar</Button> : null}
              {c.status === "PUBLISHED" ? <Button tone="ghost" onClick={() => setExtending(c)}>Extender</Button> : null}
              {c.status !== "ARCHIVED" ? <Button tone="ghost" onClick={() => void lifecycle(c, "archive")}>Archivar</Button> : null}
            </Td>
          </tr>
        ))}
      </Table>
      {selected ? <TimetableView calendar={selected} /> : null}
      {selected ? <ExceptionsView calendar={selected} /> : null}
      <CreateCalendarModal open={creating} lineId={lineId} onClose={() => setCreating(false)} onDone={() => void mutate()} />
      {extending ? <ExtendModal calendar={extending} onClose={() => setExtending(null)} onDone={(result) => { setChanges(result); void mutate(); }} /> : null}
      {holiday ? <HolidayModal lineId={lineId} calendarId={selected?.id} onClose={() => setHoliday(false)} /> : null}
      <GenerateModal open={generating} lineId={lineId} onClose={() => setGenerating(false)} />
    </>
  );
}

function TimetableView({ calendar }: { calendar: Calendar }) {
  const { data, error } = useSWR<TimetableRow[]>(`admin/schedules/timetable?serviceLineId=${calendar.serviceLine.id}&calendarId=${calendar.id}`, fetcher);
  const groups = ["IDA", "RETORNO"].map((dir) => ({ dir, rows: (data ?? []).filter((r) => r.direction === dir) }));
  return (
    <Card className="mt-6">
      <h2 className="mb-1 font-bold text-navy">{calendar.name}</h2>
      <p className="mb-4 text-sm text-muted">Horas de salida por sentido y días de operación.</p>
      <ErrorNote error={error} />
      <div className="grid gap-6 md:grid-cols-2">
        {groups.map(({ dir, rows }) => (
          <div key={dir}>
            <div className="mb-2 text-sm font-bold text-brand">{DIRECTION_LABEL[dir]}</div>
            {rows.length === 0 ? <p className="text-sm text-muted">Sin horarios.</p> : (
              <ul className="divide-y divide-line rounded-xl border border-line text-sm">
                {rows.map((r) => (
                  <li key={r.scheduleTimeId} className="flex items-center justify-between gap-3 px-3 py-2">
                    <span className="font-bold text-navy">{r.departureTime.slice(0, 5)}</span>
                    <span className="flex gap-1">
                      {Object.keys(DAY).map((d) => (
                        <span key={d} className={`flex h-6 w-6 items-center justify-center rounded-md text-xs font-bold ${r.days.includes(d) ? "bg-brand text-white" : "bg-canvas text-muted"}`}>{DAY[d]}</span>
                      ))}
                    </span>
                    <span className="text-xs text-muted">{r.journeyTemplates.length} recorrido(s)</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function ExceptionsView({ calendar }: { calendar: Calendar }) {
  const { data, error, mutate } = useSWR<ServiceExceptionItem[]>(`admin/schedules/calendars/${calendar.id}/exceptions`, fetcher);
  const [actionError, setActionError] = useState<string | null>(null);
  const cancel = async (item: ServiceExceptionItem) => {
    if (!confirm(`¿Anular “${item.description}” del ${item.serviceDate}? Las salidas regulares de ese día se vuelven a generar.`)) return;
    setActionError(null);
    try {
      await send("POST", `admin/schedules/exceptions/${item.id}/cancel`);
      await mutate();
    } catch (e) {
      setActionError(scheduleError(e));
    }
  };
  const active = (data ?? []).filter((item) => item.status !== "CANCELLED");
  return (
    <Card className="mt-6">
      <h2 className="mb-1 font-bold text-navy">Feriados y días especiales</h2>
      <p className="mb-4 text-sm text-muted">Fechas en las que este calendario no aplica su horario regular.</p>
      <ErrorNote error={error ?? actionError} />
      {data && active.length === 0 ? <p className="text-sm text-muted">No hay fechas registradas.</p> : (
        <ul className="divide-y divide-line text-sm">
          {active.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <span className="font-bold text-navy">{item.serviceDate}</span>
              <span className="flex-1">
                {item.description} · {REASON_LABEL[item.reason] ?? item.reason} · {EFFECT_LABEL[item.effect] ?? item.effect}
                {item.direction ? ` · ${DIRECTION_LABEL[item.direction]}` : ""}
              </span>
              <Badge tone={statusTone(item.status)}>{STATUS_LABEL[item.status] ?? item.status}</Badge>
              <Button tone="ghost" onClick={() => void cancel(item)}>Anular</Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ExtendModal({ calendar, onClose, onDone }: { calendar: Calendar; onClose: () => void; onDone: (changes: DepartureChanges | null) => void }) {
  const minimum = addDays(calendar.validUntil.slice(0, 10), 1);
  const [validUntil, setValidUntil] = useState(minimum);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const result = await send<{ departures?: DepartureChanges }>("PATCH", `admin/schedules/calendars/${calendar.id}/validity`, { validUntil });
      onDone(result.departures ?? null);
      onClose();
    } catch (e) {
      setError(scheduleError(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Extender vigencia">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">“{calendar.name}” vence el {calendar.validUntil.slice(0, 10)}. Los horarios no cambian.</p>
        <Field label="Nueva fecha de fin"><Input type="date" required min={minimum} value={validUntil} onChange={(e) => setValidUntil(e.target.value)} /></Field>
        {error ? <ErrorNote error={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" tone="outline" onClick={onClose}>Cancelar</Button>
          <Button type="submit" loading={saving}>Extender</Button>
        </div>
      </form>
    </Modal>
  );
}

function HolidayModal({ lineId, calendarId, onClose }: { lineId: string; calendarId?: string; onClose: () => void }) {
  const { mutate } = useSWRConfig();
  const today = todayGuayaquil();
  const [form, setForm] = useState({ serviceDate: today, reason: "HOLIDAY", description: "", scope: "all" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HolidayResult | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setResult(null);
    try {
      const { scope, ...body } = form;
      setResult(await send<HolidayResult>("POST", "admin/schedules/holidays", { ...body, ...(scope === "line" ? { serviceLineId: lineId } : {}) }));
      if (calendarId) await mutate(`admin/schedules/calendars/${calendarId}/exceptions`);
    } catch (e) {
      setError(scheduleError(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Registrar feriado">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">Ese día no habrá servicio. Las salidas ya generadas sin bus asignado se retiran de la app.</p>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Fecha"><Input type="date" required min={today} value={form.serviceDate} onChange={(e) => setForm({ ...form, serviceDate: e.target.value })} /></Field>
          <Field label="Tipo">
            <Select value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })}>
              {Object.entries(REASON_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </Field>
        </div>
        <Field label="Motivo"><Input required maxLength={500} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
        <Field label="Aplica a">
          <Select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>
            <option value="all">Todas las líneas activas</option>
            <option value="line">Solo la línea seleccionada</option>
          </Select>
        </Field>
        {error ? <ErrorNote error={error} /> : null}
        {result ? (
          <div className="space-y-2 rounded-xl bg-ok-soft p-3 text-sm">
            {result.lines.map((line) => (
              <div key={line.serviceLine.id}>
                <b>{line.serviceLine.name}</b>: {HOLIDAY_STATUS_LABEL[line.status] ?? line.status}{line.departures ? ` · ${changesText(line.departures)}` : ""}
                <RetainedNote changes={line.departures} />
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" tone="outline" onClick={onClose}>Cerrar</Button>
          <Button type="submit" loading={saving}>Registrar</Button>
        </div>
      </form>
    </Modal>
  );
}

function CreateCalendarModal({ open, lineId, onClose, onDone }: { open: boolean; lineId: string; onClose: () => void; onDone: () => void }) {
  const today = todayGuayaquil();
  const [form, setForm] = useState({ name: "", validFrom: today, validUntil: addDays(today, 120), autoRenew: true });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await send("POST", "admin/schedules/calendars", { serviceLineId: lineId, ...form });
      onDone();
      onClose();
    } catch (e) {
      setError(friendlyError((e as Error).message));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Nuevo calendario (borrador)">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Nombre"><Input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Periodo 66 · Lunes a viernes" /></Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Desde"><Input type="date" required value={form.validFrom} onChange={(e) => setForm({ ...form, validFrom: e.target.value })} /></Field>
          <Field label="Hasta"><Input type="date" required value={form.validUntil} onChange={(e) => setForm({ ...form, validUntil: e.target.value })} /></Field>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={form.autoRenew} onChange={(e) => setForm({ ...form, autoRenew: e.target.checked })} />
          <span>Renovación automática: al acercarse el fin, la vigencia se extiende hasta el 31 de diciembre siguiente o hasta que empiece otro calendario publicado.</span>
        </label>
        <p className="text-xs text-muted">Los patrones, horas y tiempos por parada se cargan con la API de horarios (ver docs/api/endpoints.md); el calendario se publica cuando está completo.</p>
        {error ? <ErrorNote error={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" tone="outline" onClick={onClose}>Cancelar</Button>
          <Button type="submit" loading={saving}>Crear</Button>
        </div>
      </form>
    </Modal>
  );
}

function GenerateModal({ open, lineId, onClose }: { open: boolean; lineId: string; onClose: () => void }) {
  const today = todayGuayaquil();
  const [range, setRange] = useState({ fromDate: today, toDate: addDays(today, 30) });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<MaterializationResult[] | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setResults(null);
    try {
      const out: MaterializationResult[] = [];
      for (const direction of ["IDA", "RETORNO"]) {
        out.push(await send<MaterializationResult>("POST", "admin/schedules/materialization", { serviceLineId: lineId, direction, ...range }));
      }
      setResults(out);
    } catch (e) {
      setError(friendlyError((e as Error).message));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open={open} onClose={() => { setResults(null); onClose(); }} title="Generar salidas">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">Las salidas de los próximos días se generan solas; usa esto para adelantar fechas más lejanas. Es seguro repetirlo: no duplica ni borra salidas (máximo 31 días por vez).</p>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Desde"><Input type="date" required value={range.fromDate} onChange={(e) => setRange({ ...range, fromDate: e.target.value })} /></Field>
          <Field label="Hasta"><Input type="date" required value={range.toDate} onChange={(e) => setRange({ ...range, toDate: e.target.value })} /></Field>
        </div>
        {error ? <ErrorNote error={error} /> : null}
        {results ? (
          <div className="space-y-2 rounded-xl bg-ok-soft p-3 text-sm">
            {results.map((r) => (
              <div key={r.direction}>
                <b>{DIRECTION_LABEL[r.direction]}</b>: {r.created} nuevas · {r.existingSame} ya existían · {r.noServiceDates} días sin servicio{r.errors ? ` · ${r.errors} con error` : ""}
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" tone="outline" onClick={() => { setResults(null); onClose(); }}>Cerrar</Button>
          <Button type="submit" loading={saving}>Generar</Button>
        </div>
      </form>
    </Modal>
  );
}
