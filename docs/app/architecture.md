# Arquitectura de la app móvil

## Estructura

```text
apps/mobile/
  app.json            configuración Expo (identificadores, plugins, EAS projectId)
  eas.json            perfiles de build (preview APK, production AAB)
  assets/             iconos, splash e imágenes (todas referenciadas por código o app.json)
  src/
    app/              rutas (Expo Router)
      _layout.tsx       proveedor de sesión + guard de navegación por rol
      index.tsx         pantalla de bienvenida
      (auth)/           login y verificación OTP
      (student)/        pestañas Inicio / Servicios / Perfil; selección de campus, línea y detalle de salida
      (driver)/         pestañas Inicio / Servicios / Perfil; detalle de asignación y recorrido
      unsupported-role.tsx
      legal.tsx         Política de privacidad y Términos de uso (abierta con o sin sesión: `isSharedRoute`)
      credits.tsx       Agradecimientos al tutor y al equipo (datos en `constants/credits.ts`)
    api/
      client.ts         instancia Axios, interceptores, renovación de sesión
      session-keys.ts   claves de SecureStore
      generated/openapi.ts   tipos generados desde la API (no editar)
    context/AuthContext.tsx  estado de sesión
    services/         auth, operación (Student/Driver), preferencias de campus y de estudiante, validación de contrato
    components/       UI compartida (operational-ui), UI del estudiante (student-ui), logo, perfil, aviso de actualización
    hooks/            use-guayaquil-clock (reloj que refresca los "en X min"), use-live-polling (consultas en vivo)
    constants/Colors.ts, constants/legal.ts (textos legales versionados), types/, utils/ (operational, schedule)
```

Alias de importación: `@/*` → `src/*`.

## Sesión

- Tokens y usuario en `expo-secure-store` (`access_token`, `refresh_token`, `user`); nunca en almacenamiento no cifrado.
- El interceptor añade `Authorization: Bearer <access>`. Ante un 401 intenta **un único** refresh compartido entre
  solicitudes concurrentes; si rota, actualiza SecureStore y el estado React (`onTokensRotated`); si el endpoint de refresh la rechaza (4xx), limpia la
  sesión (`onSessionExpired`) y el guard redirige a login. Un fallo transitorio (sin red, timeout, 5xx, 429) **no**
  cierra la sesión: la pantalla recibe el error original. Una "época de sesión" (`invalidateSessionEpoch`) evita que
  un refresh en vuelo reescriba tokens después de un cierre de sesión.
- `logout` revoca la sesión en el backend (best-effort) y limpia siempre el almacenamiento local.
- El guard de `_layout.tsx` impide abrir el espacio de otro rol mediante deep links (`canAccessRoleRoute`); es una
  comodidad visual, no seguridad: el backend autoriza cada endpoint.
- Rutas compartidas (`legal`, `credits`): el guard no redirige; los textos legales se abren desde el login (antes de
  ingresar) y ambas desde el perfil.

## Textos legales

`src/constants/legal.ts` contiene la Política de privacidad y los Términos de uso (versión y fecha incluidas), redactados
de forma general para la fase de pruebas con base en la LOPDP de Ecuador. Pendiente antes de tiendas/producción:
el responsable del tratamiento es la Universidad Politécnica Salesiana; falta su revisión legal y completar
`LEGAL_CONTACT_EMAIL` (mientras sea `null`, el texto remite a los canales oficiales de soporte de la UPS). Al cambiar el contenido, subir `LEGAL_VERSION` y
`LEGAL_UPDATED_AT`. Las tiendas exigirán además una URL pública con la política (se servirá desde el portal web).

## Contrato con la API

```text
DTOs NestJS → OpenAPI → openapi-typescript → src/api/generated/openapi.ts
                                                  ↓
                          services/operational-contract.ts  (validación en ejecución)
                                                  ↓
                          services/*.service.ts → pantallas
```

- Cada respuesta se valida y normaliza en `operational-contract.ts` antes de llegar a la UI.
- **Nunca** se edita `generated/openapi.ts`: se regenera desde `apps/api` con `pnpm generate:mobile-contracts`
  y se verifica con `pnpm verify:mobile-contracts`.

## Reglas de presentación del dominio

- Estados visibles: `Programado`, `Asignado`, `En recorrido`, `Finalizado` (los define el backend).
- Salida sin asignaciones y con más de un recorrido posible: se muestra "Recorrido por confirmar"; no se elige el primero.
- Con varios buses cada uno muestra su propio recorrido.
- Vehículo: código, placa y capacidad ("X pasajeros"). Conductor: solo el nombre que entrega el contrato; nunca licencia ni teléfono.
- Las horas de parada son programadas (`salida + offsetMinutes`), nunca ETA.
- La preferencia de campus es **UX, no autorización**; se guarda en SecureStore con clave por usuario
  (`ups_go.preferred_campus_id.<userId>`).
- Preferencias del estudiante (`student-preferences.service.ts`, clave `ups_go.student_prefs.<userId>`): líneas
  favoritas, parada elegida por línea y sentido, y si descartó el aviso de nombre. Solo locales, nunca autorización.

## Experiencia del estudiante (Fase 1–2 de UX)

- **Inicio = "Tu próximo bus"**: tarjeta principal con cuánto falta ("en 12 min"), hora, línea, origen → destino
  y, si eligió parada, a qué hora pasa por ella. Debajo, "Más tarde hoy" (solo salidas futuras) y "Tus líneas".
  El sentido (Ida/Retorno) se elige solo según el próximo bus y se puede cambiar.
- Si hoy ya no quedan salidas en ese sentido, el inicio busca la siguiente en los próximos 7 días.
- Con líneas favoritas (★), el inicio considera solo esas; sin favoritas, todas las del campus.
- **"¿Dónde lo tomas?"** (pantalla de línea): el estudiante elige su parada y todas las horas pasan a ser la hora
  de paso por esa parada (`stopTimes` del listado de salidas). Las salidas pasadas se pliegan.
- El estado se muestra solo si no es `Programado` (es el estado por defecto y no aporta).
- El saludo usa el nombre guardado (`PATCH /auth/me`); nunca la parte del correo.
- Tiempos relativos y "pasadas/próximas" se calculan con la hora de Guayaquil (`utils/schedule.ts`).

## Red

- Timeout de 10 s. El 429 se muestra siempre en español (`RATE_LIMIT_MESSAGE`). Los errores se traducen a mensajes para el usuario en `utils/error-message.ts`
  (sin exponer detalles técnicos).
- Conectividad inestable: el estado de sesión se conserva y nunca se inventan datos de horarios u operación.

## Ubicación en tiempo real

- `components/live-map/` — mapa Leaflet + OpenStreetMap: `live-map.tsx` (WebView nativa,
  `react-native-webview`) y `live-map.web.tsx` (iframe, para la versión web). La página se carga una vez y se
  actualiza con `window.__update(...)`, así el mapa no salta mientras el usuario lo mueve.
- `components/live-bus-section.tsx` — "Tu bus en vivo" en el detalle de salida del estudiante: aparece solo
  cuando el servicio está por salir (≤ 30 min) o en curso; estado honesto (`En vivo`, `Última ubicación
  conocida`, `Sin señal GPS`, `Ubicación no disponible`).
- `components/driver-gps-card.tsx` — "GPS del bus" para el conductor (detalle del servicio y recorrido en curso).
  El teléfono del conductor **no** envía ubicación: la fuente es el GPS Hunter del bus.
- `hooks/use-live-polling.ts` — polling que respeta `refreshAfterSeconds` del servidor (acotado a 5–300 s), se pausa en
  segundo plano y nunca solapa solicitudes. Tras un fallo retrocede de forma exponencial (tope 120 s); con 429 espera
  `Retry-After` (mínimo 60 s) y no reintenta al volver a primer plano antes de ese plazo (`utils/polling.ts`). Expone
  `staleSeconds` para avisar "Sin conexión · última actualización hace X" en vez de mostrar un dato viejo como vigente.
- El mapa carga Leaflet desde unpkg con SRI. Si el CDN o los tiles fallan, la página lo avisa; la WebView no navega
  fuera de la página del mapa. Pendiente: empaquetar Leaflet localmente para no depender del CDN.
- `utils/live.ts` — textos de estado y antigüedad ("hace 12 s"), con tests.

Backend y reglas: [`../api/tracking-hunter.md`](../api/tracking-hunter.md).
