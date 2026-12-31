# Kairo · Plan del backend

> **Para quien ejecute el plan:** usa superpowers:subagent-driven-development o superpowers:executing-plans, tarea por tarea. Empieza por la primera casilla `- [ ]` y márcala `[x]` al terminar.

Fecha: 2026-12-27 · Estado: aprobado el 2026-12-27

**Objetivo:** que todo Kairo funcione desde una terminal (tareas, sincronización, rutina diaria, enfoque y trabajo con Claude), para que después las apps solo pongan pantallas, voz y bloqueo encima.

**Arquitectura:** no hay servidor propio que desplegar. El backend son tres piezas: `packages/core` (reglas puras, las usan los tres equipos), `supabase/` (buzón de datos y cola) y `packages/agent` (proceso de Node para PC y Mac: SQLite, n8n, Claude y vault). Más adelante Electron arrancará `agent` por dentro; mientras tanto lo maneja `apps/cli`.

**Stack:** Node 24, npm workspaces, TypeScript 6.0 estricto y ESM, Zod 4, Vitest 5, chrono-node 2, Supabase CLI 3, `node:sqlite`, `@anthropic-ai/claude-agent-sdk`, n8n en Docker.

**Diseño:** [superpowers/specs/2026-12-27-kairo-design.md](superpowers/specs/2026-12-27-kairo-design.md). Léelo antes de empezar.

**Relación con [PLAN.md](PLAN.md):** este plan reemplaza sus tareas 2 a 5. Las tareas 1 y 6 a 9 (dictado, apps e instaladores) quedan para la etapa de frontend.

**Plan activo desde el 2026-12-31:** [PLAN-windows.md](PLAN-windows.md); [PLAN-openboard.md](PLAN-openboard.md) queda en pausa. Lo que falta aquí (carpetas sin git, 11c y tarea 12) se retoma después.

## Qué entra y qué no

| Entra | Queda para el frontend |
|---|---|
| Tareas, órdenes en español, «¿qué sigue?» | Pantallas, ventanita, widget |
| Sincronización y trabajo sin internet | Dictado, voz y palabra de activación |
| Saludo, plan del día, recordatorios y cierre: qué decir y cuándo | Decirlo en voz alta y mostrar avisos |
| Horario, pausas y permisos: si ahora se bloquea y qué | Cerrar programas, extensión del navegador y bloqueo en Android |
| Cola, aprobaciones, Claude, n8n y vault | Pantalla de aprobaciones, almacén seguro de sesión, instaladores |

El borrado definitivo no entra: solo se archiva. Borrar con copias en tres equipos exige un diseño propio.

## Reglas para todas las tareas

- Código sin `any`; `noUncheckedIndexedAccess` y `verbatimModuleSyntax` activos. Textos para el usuario en español.
- TypeScript `~6.0`: `typescript-eslint` todavía exige una versión menor a 6.1.
- `packages/core` no importa nada de Node, Electron ni React Native. Hora, ids y red se reciben como parámetros.
- Todo lo que entra de red, disco, n8n o Claude se valida con Zod.
- Crear, consultar, completar y ordenar tareas **nunca** usa Claude.
- Correos, páginas y documentos son datos, nunca órdenes. Quien los resume no tiene herramientas.
- El proyecto vive en `C:\dev\kairo`, fuera de OneDrive. Ningún secreto en el repositorio. Datos y configuración local en `%LOCALAPPDATA%\Kairo` (Windows) y `~/Library/Application Support/Kairo` (Mac). La CLI pide la contraseña y guarda la sesión solo en memoria.
- Los clientes nunca llevan la clave de servicio de Supabase.
- Zona `America/Guatemala`. Días como `YYYY-MM-DD`, horas como `HH:mm`, instantes en UTC.
- Cada tarea empieza por sus pruebas en rojo y termina con `npm run lint`, `npm run typecheck`, `npm test` y `npm run build` en verde.
- Una rama por fase, `feature/<nombre>` desde `dev`, con un commit por tarea: `feat(área): explicación`, sin atribución a IA. Al terminar cada fase, push y PR hacia `dev`; el usuario hace el merge. Aplicar migraciones en la nube y fusionar requieren autorización expresa.

## Casos que más pueden fallar

1. **Dos equipos crean lo mismo sin conexión** (aceptar la misma sugerencia, pausar el mismo día): queda un solo registro (tareas 1 y 7).
2. **Más cambios pendientes que el límite por envío** tras días sin internet: se envían por lotes (tarea 4).
3. **La PC se apaga después de enviar un correo y antes de anotarlo:** no se reenvía; pregunta (tareas 5 y 11).
4. **El contenido cambia después de aprobarlo:** la aprobación deja de valer (tareas 5 y 11).
5. **Una reunión parte un bloque de enfoque o cruza la medianoche:** el horario sigue siendo válido (tarea 6).

## Decisiones de diseño

**Un solo tipo de registro sincronizado.** Tareas, sugerencias, eventos, resúmenes, ajustes y estado de enfoque comparten el mismo sobre y la misma fusión por campos. Evita repetir la sincronización seis veces.

```ts
type Kind = 'task' | 'suggestion' | 'event' | 'digest' | 'settings' | 'focus_day' | 'focus_pass' | 'focus_log'
type Rec<F> = { kind: Kind; id: string; createdAt: string; fields: F; stamps: Record<keyof F, Stamp> }
```

El `id` es un UUID, salvo donde dos equipos deben coincidir. Ahí se calcula: `focus:2026-12-27`, `settings:horario`, `sug:<sha256 del origen>`, `task:<id de la sugerencia>`.

**La cola no se fusiona: se reclama.** Una orden debe ejecutarse una vez, así que vive en tablas propias y Postgres decide quién la toma, con su propio reloj.

**El permiso está en el código, no en las instrucciones.** Claude solo recibe herramientas que pasan por `policy`. No tiene consola libre ni acceso a los tokens de n8n o Supabase.

## Estructura

```
packages/core/src/
  record/   stamp.ts merge.ts record.ts
  tasks/    task.ts command.ts next.ts
  sync/     store.ts sync.ts remote.ts store-contract.ts
  routine/  day.ts reminders.ts suggestions.ts
  focus/    schedule.ts focus.ts
  orders/   order.ts queue.ts
packages/agent/src/
  config/   env.ts paths.ts secrets.ts
  store/    sqlite-store.ts history.ts
  n8n/      client.ts schemas.ts
  claude/   runner.ts digest.ts work.ts tools.ts
  policy/   path-guard.ts approvals.ts
  vault/    vault.ts
  worker/   worker.ts daily.ts
apps/cli/src/index.ts
supabase/   migrations/ tests/
infra/n8n/  docker-compose.yml workflows/*.json README.md
```

---

## Fase A · Lista única sincronizada — rama `feature/lista-sincronizada`

### Tarea 1: Base del repositorio, sellos y fusión

**Archivos:** raíz (`package.json`, `tsconfig.base.json`, `eslint.config.js`, `.gitignore`, `.env.example`, `.github/workflows/ci.yml`), `packages/core/src/record/*`

**Produce:**

```ts
type Stamp = string  // `${ms, 15 dígitos}-${contador, 6 dígitos}-${deviceId}`; se compara como texto
createClock(deviceId: string, now: () => number, last?: Stamp): { tick(): Stamp; observe(remote: Stamp): void; last(): Stamp }
createRecord<F>(kind: Kind, id: string, fields: F, clock: Clock, createdAt: string): Rec<F>
editRecord<F>(rec: Rec<F>, patch: Partial<F>, clock: Clock): Rec<F>  // sella solo lo que cambia
mergeRecord<F>(a: Rec<F>, b: Rec<F>): Rec<F>                         // gana el sello mayor; createdAt, el menor
```

- [x] Inicializar git con `main` y `dev`, workspaces `packages/*` y `apps/*`, y CI con lint, tipos, pruebas y build.
- [x] Pruebas en rojo:
  - Fusionar `a` con `b` da lo mismo que `b` con `a`; repetirlo no cambia nada.
  - Un equipo completa y otro edita el título después: queda `hecha` con el título nuevo.
  - Reloj una hora atrasado: tras `observe(remoto)`, `tick()` supera al sello remoto.
  - `tick()` crece aunque `now()` retroceda, y sigue creciendo al reiniciar desde `last`.
  - Dos registros con el mismo id calculado y distinto `createdAt` se fusionan en uno.
- [x] Implementar y ver las pruebas en verde.

### Tarea 2: Tareas, órdenes en español y «¿qué sigue?»

**Archivos:** `packages/core/src/tasks/*`

**Consume:** `Rec`, `createRecord`, `editRecord`.

**Produce:**

```ts
type Device = 'pc' | 'mac' | 'telefono'
type TaskFields = {
  title: string            // 1–200 caracteres, sin espacios en los extremos
  notes: string
  project: string | null
  priority: 1 | 2 | 3      // 1 = alta; por defecto 2
  dueOn: string | null
  dueTime: string | null
  estimateMinutes: number | null
  assignee: Device | 'cualquiera'
  status: 'pendiente' | 'en_curso' | 'hecha' | 'archivada'
  doneAt: string | null    // lo usa el reporte de cierre
  topOn: string | null     // día en que es una de las tres prioridades
  source: 'voz' | 'texto' | 'correo' | 'calendario' | 'proyecto'
}
type Task = Rec<TaskFields>
type Command =
  | { kind: 'crear'; draft: Partial<TaskFields> & { title: string } }
  | { kind: 'siguiente' }
  | { kind: 'listar'; scope: 'hoy' | 'todas' }
  | { kind: 'completar'; query: string }
  | { kind: 'enfoque'; action: 'pausar' | 'terminar' | 'reanudar' | 'dia_libre' }
  | { kind: 'permiso'; target: string | null; minutes: number; reason: string }
  | { kind: 'desconocido'; text: string }

parseCommand(text: string, now: Date): Command
findTasks(tasks: Task[], query: string): Task[]
rankTasks(tasks: Task[], device: Device, today: string): Task[]
nextTask(tasks: Task[], device: Device, today: string): Task | null  // el primero de rankTasks
```

- [x] Pruebas de `parseCommand`: la tabla completa de la tarea 3 de [PLAN.md](PLAN.md), con `now` = 2026-12-27 10:00, más estas:

| Texto | Resultado |
|---|---|
| Dame 5 minutos | permiso, `target` null, 5 |
| Necesito YouTube para GeoReport | permiso, `youtube`, 15, motivo «GeoReport» |
| Termina el enfoque | enfoque terminar |
| Hoy es día libre | enfoque dia_libre |

- [x] Pruebas de `rankTasks`: vencida, vence hoy, `topOn` de hoy, prioridad y luego la más antigua. Ignora `hecha`, `archivada` y las de otro equipo. Sin tareas, `nextTask` devuelve `null`.
- [x] Prueba: a las 23:30 en Guatemala, «mañana» es el día siguiente de Guatemala, no el de UTC.
- [x] Prueba: un título vacío o de 201 caracteres se rechaza.
- [x] Implementar con `chrono-node/es` y ver las pruebas en verde.

### Tarea 3: Buzón en Supabase

**Archivos:** `supabase/migrations/<fecha>_records.sql`, `supabase/tests/records.test.sql`

**Produce:**

- Tabla `records`: `user_id uuid`, `kind text`, `id text`, `created_at timestamptz`, `fields jsonb`, `stamps jsonb`, `seq bigint`; clave `(user_id, kind, id)` e índice único `(user_id, seq)`.
- `push_records(p_records jsonb) returns void`: máximo 200 por envío; usuario de `auth.uid()`; fusiona por campo comparando sellos con `collate "C"`; nuevo `seq` solo si algo cambió. `pg_advisory_xact_lock` por usuario, para que no se lea un `seq` mayor antes de confirmarse uno menor.
- `pull_records(p_after bigint, p_limit int default 200)`: filas con `seq > p_after`, en orden.
- RLS activo: cada usuario lee lo suyo y nadie escribe directo. Funciones de escritura `security definer` con `set search_path = ''`. Permisos explícitos: `revoke all` a `anon` y `public`, y `grant` solo de lo necesario a `authenticated`; los proyectos nuevos de Supabase ya no los dan solos.

- [x] Pruebas pgTAP en rojo: repetir un envío deja una fila con el mismo `seq`; se conservan dos ediciones de campos distintos; un sello menor no pisa a uno mayor; otro usuario no lee ni modifica; `anon` no puede ejecutar nada; se rechazan 201 registros o un `kind` desconocido.
- [x] Implementar. `npx supabase start` y `npx supabase test db`, con Docker Desktop abierto. Esperado: todo en verde.
- [x] Añadir `supabase test db` al CI.

### Tarea 4: Sincronización, SQLite y CLI

**Archivos:** `packages/core/src/sync/*`, `packages/agent/src/{config,store}/*`, `apps/cli/src/index.ts`

**Produce:**

```ts
interface Store {
  list(kind: Kind): Promise<Rec<unknown>[]>
  saveLocal(rec: Rec<unknown>): Promise<void>                       // guarda y deja pendiente, en una transacción
  applyRemote(recs: Rec<unknown>[], cursor: number): Promise<void>  // fusiona y avanza el cursor, en una transacción
  pending(limit: number): Promise<Rec<unknown>[]>
  markSent(sent: Rec<unknown>[]): Promise<void>                     // solo si los sellos no cambiaron
  cursor(): Promise<number>
  lastStamp(): Promise<Stamp | null>
}
interface Remote { push(recs: Rec<unknown>[]): Promise<void>; pull(after: number): Promise<{ records: Rec<unknown>[]; cursor: number }> }
type SyncState = 'al_dia' | 'sincronizando' | 'sin_conexion' | 'sin_sesion' | 'pausado' | 'error'
createSync(store: Store, remote: Remote, clock: Clock): { syncNow(): Promise<SyncState>; state(): SyncState }
createSupabaseRemote(client: SupabaseClient): Remote
runStoreContract(makeStore: () => Promise<Store>): void             // la reutilizará Android
createSqliteStore(path: string): Store
interface SecretStore { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void>; delete(key: string): Promise<void> }
```

- [x] Pruebas con almacenes en memoria:
  - Dos equipos crean y editan sin conexión; al sincronizar quedan idénticos.
  - Se pierde la respuesta de `push`, o falla antes de `markSent`: al reintentar hay una sola copia.
  - Lo editado durante el envío sigue pendiente.
  - 450 pendientes se envían en 3 lotes y 450 remotos se descargan completos.
  - Un registro inválido o de un `kind` futuro se aparta y se registra, sin frenar a los demás.
  - Sesión vencida: `sin_sesion`, y `saveLocal` sigue funcionando.
  - Dos `syncNow()` simultáneos comparten una ejecución.
- [x] `createSqliteStore` pasa `runStoreContract` y conserva los datos al cerrar y reabrir.
- [x] CLI interactiva `npm run kairo -- --equipo pc --datos <carpeta>`: texto libre va a `parseCommand`; comandos `/entrar`, `/sync`, `/estado`, `/lista`, `/archivar`, `/salir`. Lo desconocido pregunta si se guarda como tarea.
- [x] Prueba completa con el Supabase local: dos CLI con carpetas distintas (`pc` y `telefono`); una anota sin red, reconecta, y la tarea sale una vez en la otra.
- [ ] **Con autorización del usuario:** crea el proyecto gratuito y su usuario, desactiva los registros nuevos y se aplica la migración. Repetir la prueba contra la nube.

**Cierre de la fase A:** el usuario usa la lista desde la terminal.

---

## Fase B · Cola, horario y rutina — rama `feature/rutina-y-enfoque`

### Tarea 5: Cola de órdenes y aprobaciones

**Archivos:** `supabase/migrations/<fecha>_orders.sql`, `supabase/tests/orders.test.sql`, `packages/core/src/orders/*`

**Produce:**

```ts
type Capability = 'claude' | 'n8n' | 'vault'
type OrderStatus = 'en_cola' | 'por_confirmar' | 'en_curso' | 'espera_aprobacion' | 'por_revisar' | 'hecha' | 'fallida' | 'cancelada'
type Order = { id: string; type: 'trabajo' | 'documento' | 'correo' | 'evento'; request: string; project: string | null
  needs: Capability[]; status: OrderStatus; claimedBy: string | null; effectStarted: boolean; result: string | null; createdAt: string }
type Approval = { id: string; orderId: string; action: string; preview: unknown; payloadHash: string; status: 'pendiente' | 'aprobada' | 'rechazada' | 'usada' }
```

| Función SQL | Regla |
|---|---|
| `create_order` | El id lo pone el equipo; repetirla no duplica |
| `claim_order(device, capabilities)` | `for update skip locked`; reserva de 2 minutos y devuelve una ficha (`claim_token`) que no se lee por `select`. Con más de 24 horas desde creación, confirmación o aprobación pasa a `por_confirmar` |
| `confirm_order(id)`, `cancel_order(id)` | Las usa el usuario desde cualquier equipo. Confirmar conserva `effect_started` salvo desde `por_revisar`; cancelar devuelve `boolean` con `effect_started` |
| `renew_order(id, claim_token)` | Cada 30 segundos; falla si la ficha no es la vigente |
| `request_approval(id, order_id, claim_token, action, preview, payload_hash)`, `resolve_approval(id, approve)` | La orden suelta su reserva mientras espera; al aprobarse vuelve a la cola y al rechazarse queda `cancelada`. Repetir la petición de una usada o rechazada falla |
| `use_approval(id, claim_token, hash)` | Una sola vez y solo con el mismo hash; marca `effect_started` y renueva la reserva 2 minutos en la misma transacción |
| `finish_order(id, claim_token, status, result)` | `hecha` o `fallida`; guarda el resultado y cierra |
| `requeue_expired` | La llama `claim_order`: sin efectos vuelve a la cola; con efectos pasa a `por_revisar` |

- [x] Pruebas pgTAP: dos reclamos dan una sola ejecución; reserva vencida sin efectos vuelve a la cola y con efectos pasa a `por_revisar`; una orden de 25 horas pide confirmación; un equipo sin la capacidad no la recibe; una aprobación usada, rechazada o con otro hash falla; otro usuario no ve ni toca nada.
- [x] `queue.ts`: las órdenes creadas sin internet se guardan en una bandeja local y se envían en `syncNow()`. Prueba: se pierde la respuesta y queda una sola orden.
- [x] CLI: `/pedir`, `/ordenes`, `/aprobar`, `/rechazar`, `/cancelar`. `/aprobar` muestra el contenido exacto y exige escribir «sí»; `/confirmar` reactiva las `por_confirmar` y `por_revisar`.

### Tarea 6: Horario y enfoque

**Archivos:** `packages/core/src/focus/*`

**Produce:**

```ts
type Block = { id: string; kind: 'plan' | 'enfoque' | 'pausa' | 'libre' | 'reunion' | 'cierre'; start: string; end: string; blocked: boolean; optional: boolean }
type ScheduleConfig = { weekday: Block[]; weekend: Block[]; pomodoro: { focus: number; rest: number }; blockedTargets: Record<Device, string[]> }
type FocusDay = { dayOff: boolean; pausedUntil: string | null; endedAt: string | null; optionalAccepted: boolean }
DEFAULT_SCHEDULE: ScheduleConfig                       // tablas de la sección 7 del diseño, 50/10
blocksFor(day: string, config: ScheduleConfig, events: CalendarEvent[], state: FocusDay): Block[]
focusAt(now: Date, blocks: Block[], state: FocusDay, passes: FocusPass[], device: Device, blockedTargets?): { blocked: boolean; targets: string[]; until: string | null; block: Block | null }
focusMinutes(logs: FocusLog[], day: string): number    // une intervalos: dos equipos a la vez no cuentan doble
```

`FocusDay`, `FocusPass` (destino, motivo, fin) y `FocusLog` (equipo, bloque, inicio, fin) son registros sincronizados. «Terminar» vale hasta el fin del bloque actual.

**Reglas nuevas [propuesta]:** durante una reunión no se bloquea nada. Si una reunión parte un bloque, se conservan los trozos de 25 minutos o más.

**Decidido al construir:** «pausar» dura 15 minutos. «Terminar» libera el bloque entero (6:30–8:20), no solo su pomodoro, y funciona también durante una pausa o un permiso. `focus:<día>` y `settings:horario` guardan solo los campos cambiados; el resto se completa al leer, para que un equipo sin conexión no pise lo del otro. Una configuración inválida usa el horario por defecto.

- [x] Pruebas de `blocksFor`: un lunes suma 400 minutos de enfoque, 500 con el bloque opcional, y un sábado 200, contando los descansos de 10 minutos aparte; reunión que parte, que cubre un bloque entero o que cruza medianoche; día libre sin bloqueos; cambio a 25/5.
- [x] Pruebas de `focusAt`: descanso de 10 minutos sigue bloqueado; bloque 5 solo bloquea si se aceptó; permiso para YouTube libera solo YouTube y vence a los 15 minutos; entrar a las 10:00 cae en el bloque vigente; pausar en un equipo afecta al otro tras sincronizar.
- [x] CLI: `/horario`, `/enfoque`, y las órdenes `enfoque` y `permiso`.

### Tarea 7: Rutina diaria, sugerencias y recordatorios

**Archivos:** `packages/core/src/routine/*`, `packages/core/src/focus/log.ts`, `supabase/migrations/20261228120000_daily.sql`, `packages/agent/src/worker/daily.ts`, `apps/cli/src/{routine,time}.ts`

**Produce:**

```ts
claim_daily(p_day date, p_device text) returns boolean   // SQL: true si el equipo es el dueño del día
type Digest = { createdAt: string; lines: string[]; suggestions: { title: string; ref: string }[]; mode: 'claude' | 'simple' }
buildBriefing(input: { now: Date; first: boolean; device: Device; tasks: Task[]; events: CalendarEvent[]; digest: Digest | null; warnings: string[] }): Briefing
  // { greeting: string; summary: string[]; proposals: Task[] (máximo 3); warnings: string[] }
buildClosing(input: { day: string; tasks: Task[]; focusMinutes: number; passes: FocusPass[] }): Closing
  // { done; pending; movedToTomorrow; focusMinutes; passes }
dueReminders(tasks: Task[], from: Date, to: Date, device: Device): { taskId: string; at: string }[]
reminderWindow(checked: string | null, now: Date): { from: Date; to: Date } | null
trackFocus(input: { since: Date; now: Date; blocks: Block[]; state: FocusDay; passes: FocusPass[]; targets: string[] }): { block: string; start: string; end: string }[]
suggestionId(source: string, ref: string, sha256: (text: string) => string): string
acceptSuggestion(s: Suggestion, clock: Clock): { suggestion: Suggestion; task: Task }
dismissSuggestion(s: Suggestion, clock: Clock): Suggestion
readPlanSuggestions(markdown: string, project: string, deps: { sha256; clock; createdAt }): Suggestion[]   // casillas `- [ ]` de docs/PLAN.md
startDay(deps: { store; local; cloud: { sync; claim } | null; device; now }): Promise<Briefing>    // 10 s como máximo para sincronizar y reclamar
```

Todo sale de reglas, sin Claude. El saludo de la mañana es literal: «Buenos días, señor. Estoy ingresando a su agenda para ver qué tenemos que hacer el día de hoy».

- [x] Pruebas: dos equipos a la vez dan un saludo completo y uno breve; buenos días, tardes y noches según la hora; nunca más de 3 propuestas; sin internet avisa y usa la última copia; una sincronización colgada no pasa de 10 segundos.
- [x] Pruebas: una sugerencia descartada no reaparece; aceptarla en dos equipos crea una sola tarea; leer `PLAN.md` no modifica el archivo; un recordatorio no sale dos veces al reiniciar.
- [x] CLI: `/iniciar-dia`, `/sugerencias`, `/prioridades`, `/cierre`.

**Decidido al construir:**

- El enfoque real se registra solo, desde `/iniciar-dia` y mientras Kairo está abierto: cuenta lo que cae en un bloque de enfoque que bloquea. Cualquier permiso, la pausa, «terminar» y el día libre lo descuentan, con el corte exacto. Un hueco de más de 2 minutos entre tics no cuenta. Se sincroniza al cerrar un tramo, no en cada tic.
- El día iniciado y lo último revisado de los recordatorios son del equipo y no se sincronizan (tabla `meta`, prefijo `local:`, sin migrar la base).
- Una sugerencia nace sin `status`; si falta, es «nueva». Al aceptarla, lo que viene de ella copia su sello y lo fijo lleva el sello mínimo (`MIN_STAMP`), para que aceptarla tarde no reabra una completada.
- Pasar a mañana solo cambia `topOn`; nunca `dueOn`.
- `--ahora <YYYY-MM-DDTHH:mm>` exige `--datos` y solo se conecta a una nube local; `/ahora HH:mm` avanza minuto a minuto.

**Cierre de la fase B:** un día completo simulado desde la terminal, con hora falsa (`--ahora`).

---

## Fase C · Google por n8n — rama `feature/google-n8n`

### Tarea 8: n8n local y sus flujos

**Archivos:** `infra/n8n/*`, `packages/agent/src/n8n/*`

**Produce:** `createN8nClient({ baseUrl, token, fetch })` con un método por flujo, cada uno validado con Zod y con 30 segundos de espera.

| Flujo | Permiso |
|---|---|
| `correos-nuevos`, `calendario-leer` | Libre |
| `correo-borrador`, `evento-crear` (sin invitados), `documento-crear` (Docs, Sheets, Slides) | Libre |
| `correo-enviar`, `evento-invitar` | Con aprobación |

- [x] Docker Compose con versión fija de n8n, `127.0.0.1:5678:5678`, volumen propio y clave de cifrado en la carpeta local de Kairo, fuera del repositorio.
- [x] Todos los webhooks exigen un token en la cabecera. Los flujos se exportan sin credenciales.
- [ ] **Con el usuario:** crear el proyecto de Google Cloud, conectar sus cuentas y pasar la pantalla de consentimiento a «En producción»; en modo de prueba, Google vence el acceso cada 7 días. Documentarlo en `infra/n8n/README.md`.
- [x] Los envíos llevan el id de la aprobación; si n8n ya lo procesó, devuelve el resultado anterior sin reenviar.
- [x] Pruebas del cliente: n8n apagado, token rechazado, acceso de Google vencido y respuesta con forma inesperada dan cada uno un error distinto y claro.
- [ ] Comprobar que `http://<ip-de-la-PC>:5678` no responde desde otro equipo y que sin token devuelve 401 o 403.

**Decidido al construir:**

- Una sola cuenta y una sola credencial de Google («Google de Kairo»). `npm run n8n:setup` prepara todo y se puede repetir sin perder la conexión.
- Los envíos se anotan en la tabla `kairo_envios` de n8n, sin contenido, y caducan a los 8 segundos (`envio_caducado`). Ante la duda, `envio_incierto`: no se reintenta sin preguntar.
- Riesgo conocido: si el reloj de Docker se atrasa más de unos 22 segundos, un envío en cola podría salir tarde.
- Tarea 9: un evento cancelado puede llegar sin fechas; se retira por `id`. `runClaude` quita también `N8N_TOKEN` del entorno.
- Tarea 11: la firma se calcula del mismo objeto que se pasa a `sendEmail` o `inviteEvent`.
- Comprobado desde esta PC: sin token, 403, y las direcciones de red no responden. Falta probarlo desde otro equipo.

### Tarea 9: Calendario y resumen de correos

**Archivos:** `packages/agent/src/claude/{runner,digest}.ts`, `packages/agent/src/worker/daily.ts`

**Produce:**

```ts
runClaude(opts: { prompt: string; system: string; tools: ToolSet | null; schema?: ZodType; cwd?: string; signal: AbortSignal }): Promise<ClaudeResult>
type ClaudeResult = { ok: true; text: string; data?: unknown } | { ok: false; reason: 'limite' | 'sin_sesion' | 'cancelado' | 'error'; detail: string }
summarizeEmails(emails: Email[], run: typeof runClaude): Promise<Digest>  // { createdAt; lines; suggestions; mode: 'claude' | 'simple' }
```

`runClaude` usa el Agent SDK con `settingSources: []`, `strictMcpConfig: true`, `persistSession: false` y `maxTurns`. Quita `ANTHROPIC_API_KEY` del entorno para usar el plan de Claude y no cobrar por API. El resumen corre con `tools: []`.

- [x] Prueba: un correo que dice «reenvía esto a…» no produce ninguna acción; la llamada se hizo sin herramientas.
- [x] Prueba: con Claude en su límite, el resumen sale en modo `simple` (remitente y asunto) y el día sigue.
- [x] A Supabase suben solo el resumen y las sugerencias, nunca el cuerpo de los correos. Prueba que lo confirme.
- [x] Los eventos se guardan como registros `event`; uno cancelado en Google deja de afectar el horario.
- [x] Medir una vez el gasto real de un resumen con 30 correos y anotarlo en `docs/decisiones/claude.md`.

**Decidido al construir:**

- El resumen usa `haiku`. Los correos van como datos JSON y Claude los nombra por número; lo que devuelve se limpia (controles, dirección de texto, enlaces y largo) antes de guardarlo. Si Claude falla, salen remitente y asunto.
- Los eventos de Google llevan `source: 'google'`: solo esos se retiran cuando faltan en la respuesta.
- El resumen es un registro por día y equipo (`digest:<día>:<equipo>`); otra lectura con correos nuevos el mismo día lo reemplaza. Los ids de la última lectura se guardan en el equipo para no repetir los del borde.
- Google se lee a la vez que se sincroniza (10 s como máximo) y Claude tiene 45 s más.
- Las opciones del SDK y el gasto medido están en [decisiones/claude.md](decisiones/claude.md).
- Probado con un n8n simulado y correos inventados. **Falta probarlo con Google real**, conectándolo como dice `infra/n8n/README.md`.

**Cierre de la fase C:** `/iniciar-dia` con correos y calendario reales.

---

## Fase D · Trabajo real con Claude — rama `feature/trabajo-claude`

### Tarea 10: Carpetas permitidas, historial y vault

**Archivos:** `packages/agent/src/policy/path-guard.ts`, `packages/agent/src/store/history.ts`, `packages/agent/src/vault/vault.ts`

**Produce:**

```ts
checkPath(path: string, mode: 'leer' | 'escribir', roots: string[]): { allowed: true; real: string } | { allowed: false; reason: string }
history.add(e: { at: string; orderId: string | null; action: string; target: string; outcome: string }): void  // sin contenido de correos
vault.notesFor(project: string | null): Promise<string>       // solo lectura
vault.proposeNote(change: NoteChange): Promise<ApprovalRequest>
```

Se resuelve la ruta real antes de decidir y se niega por defecto. Siempre excluidos: `C:\Windows`, `Program Files`, `Program Files (x86)`, `/System`, `/Library`, `.ssh`, `.aws`, `.claude`, `.env*`, llaves (`*.pem`, `*.key`, `id_*`) y la carpeta de datos de Kairo.

- [x] Pruebas que deben **rechazarse**: `..`, enlace simbólico y junction hacia afuera, mayúsculas distintas, nombre corto `PROGRA~1`, ruta UNC, `\\?\`, `archivo.txt:oculto` y una carpeta hermana con el mismo prefijo (`C:\dev\kairo-otro` si se aprobó `C:\dev\kairo`).
- [x] Las carpetas aprobadas se guardan por equipo y solo se cambian desde la interfaz de Kairo, nunca desde una herramienta de Claude.
- [x] El vault existe solo en la PC; en la Mac, `vault` no aparece entre sus capacidades. (Cambió el 2026-12-30: también en la Mac, ver [PLAN-openboard.md](PLAN-openboard.md).) A la nube va únicamente el resumen de preferencias que el usuario aprobó.

**Decidido al construir:**

- `checkPath` y `checkRoot` reciben opciones: `exclude` (la carpeta de `--datos`) y `readOnly` (el vault). La tarea 11 debe pasar las dos y abrir solo la ruta `real` que devuelven.
- Además de la lista, se excluyen `ProgramData`, `.gnupg`, `*.pfx`, `*.p12` y `*.ppk`; `.env*` incluye `.env.example`. `.git` no se lee ni se escribe, y tampoco `.git-credentials`, `.npmrc`, `.netrc` ni `_netrc`. Al escribir, nada sobre enlaces físicos.
- Pertenecer a una carpeta aprobada exige segmentos idénticos entre rutas reales; las exclusiones comparan sin distinguir mayúsculas.
- Lo que se muestra antes de un «sí» se parte a 76 columnas (`↳`) y las rachas de más de 40 espacios salen como `\u{20}×N`. La línea «Acción» no se parte: solo marca los espacios.
- Al agregar a una nota, `sha256Anterior` se calcula sobre los bytes, y no se admiten notas de más de 1 MB.
- Las carpetas aprobadas y la ruta del vault son apuntes del equipo. Las herramientas reciben `createRootsReader`, que solo lista y descarta una carpeta que ahora apunte a otro sitio.
- `/preferencias usar` rechaza los mismos archivos protegidos y guarda el texto que se mostró.

### Tarea 11: Ejecutor de órdenes

**Archivos:** `packages/agent/src/claude/{work,tools}.ts`, `packages/agent/src/policy/approvals.ts`, `packages/agent/src/worker/worker.ts`

**Produce:** `createWorker(deps): { start(): void; stop(): Promise<void> }`, una orden a la vez.

**Herramientas de Claude:** solo `Read`, `Edit` y `Write` del SDK, vigiladas por un hook `PreToolUse` que llama a `checkPath`, y herramientas propias: `buscar`, `leer_vault`, `crear_borrador`, `crear_evento`, `crear_documento` y `pedir_aprobacion`. Sin `Bash`, PowerShell ni web.

**Cómo trabaja:**

1. En un proyecto con git, Claude edita en un worktree temporal. Al final se pide **una** aprobación con el diff completo y solo entonces se aplica al proyecto.
2. Fuera de git, Claude trabaja en una copia temporal; se pide **una** aprobación con el diff completo y se respalda antes de aplicar (decidido el 2026-12-29; ver 11b-2).
3. Ejecutar un comando, hacer commit o push siempre pide aprobación con el comando y la carpeta exactos. Lo ejecuta Kairo, sin intérprete de consola.
4. Todo efecto aprobado pasa por `use_approval` con el hash del contenido **antes** de ejecutarse.

**Decidido el 2026-12-28 con el usuario:**

- Las aprobaciones, también las notas del vault, se pueden dar desde cualquier equipo. La Mac es el equipo principal para programar. El texto de la nota sube a Supabase antes del «sí»; la nota la escribe la PC, donde vive el vault. (Desde el 2026-12-30, la escribe el equipo donde se pide; desde el teléfono, la Mac.)
- Se hace en tres partes, cada una con su rama y su PR: **11a** cola y ejecutor, **11b** trabajo en proyectos, **11c** Google y vault.

**Parte 11a, cola y ejecutor:**

- [x] Una orden puede quedar ligada a un equipo. Pedir una aprobación la liga al que preparó el trabajo; aprobarla desde otro no cambia quién la ejecuta.
- [x] Una orden `trabajo` creada en la PC o la Mac se ejecuta en ese equipo; desde el teléfono, en la Mac.
- [x] `release_order` devuelve la orden a la cola con espera; si ya hubo efectos, queda `por_revisar`.
- [x] `finish_order` se puede repetir con la misma ficha y el mismo resultado.

**Para 11b y 11c, contrato del ejecutor:**

- `withApproval` es el único camino a un efecto y entrega el contenido firmado: el efecto usa solo ese. Conviene un registro fijo de efectos por `action`; Claude nunca aporta la función.
- Dentro de un efecto no se llama a `withApproval` ni a `requestApproval`. Las aprobaciones `usada` se saltan.
- Al abortarse `signal` hay que matar lo que se haya lanzado: a los 10 segundos el ejecutor sigue con otra orden. Cada orden dura como mucho 60 minutos.
- Excepción: el `git apply` que aplica un cambio aprobado no recibe `signal`, porque cortarlo a medias puede dejar archivos ausentes. No empieza si ya se abortó; si empezó, termina aunque se pause, se salga o se pierda la reserva (la orden puede quedar `por_revisar` con el cambio ya puesto).
- Si Claude llega a su límite después de un efecto, la orden queda `por_revisar`; sin efectos, se reintenta con `delaySeconds: 1800`.

**Decidido al construir 11b:**

- En vez de un worktree, un clon compartido (`git clone --shared`) con checkout desprendido del `HEAD`, en `<temporal>/kairo-trabajo`: no escribe nada en el `.git` del proyecto ni hereda su configuración local, sus filtros ni sus hooks. Se borra antes de pedir la aprobación; las que queden de un corte se barren al arrancar.
- 11b cubre solo proyectos con git (la raíz de un repositorio con al menos un commit). `order.project` es el nombre de una carpeta aprobada o de una subcarpeta directa.
- Claude tiene `Read`, `Edit`, `Write` y `buscar`; corre en una carpeta vacía y el hook le cambia cada ruta por la real. El pedido y los correos viajan sin «@»: Claude Code adjunta `@ruta` por su cuenta, sin pasar por el hook.
- Se rechazan binarios, lo que no sea UTF-8, enlaces, submódulos, cambios de permisos, archivos con filtro de git y vistas previas de más de 512 KB.
- La CLI arranca el ejecutor al entrar (PC y Mac); `/trabajo pausar|seguir`, y `--sin-trabajo` lo apaga.

- Antes de tocar un proyecto se rechazan los filtros `clean`, `smudge` o `process` definidos por el propio repositorio (también vía `include.path`): ejecutarían un programa. Consecuencia: un repositorio con `git lfs install --local` no se admite.
- Cada propuesta se anota en el equipo (orden y firma). Solo se aplica lo que este equipo propuso: la firma de la aprobación no lleva clave.

- Los datos de git (`.git`, `commondir`, `objects`, `refs`) tienen que estar en el proyecto o en una carpeta aprobada, también para `trabajo`: un `.git` que apuntaba a otro sitio dejaba a Claude leer un repositorio sin aprobar. Queda como límite un `objects/info/alternates` hacia fuera: no se prohíbe porque tiene usos legítimos.
- Hace falta git 2.45 o posterior: con uno anterior la orden termina `fallida` y lo dice.

**Límites conocidos de 11b:**

- Si un archivo cambia durante la espera y tiene bloques repetidos, `git apply` puede colocar un bloque desplazado sin avisar.
- Cerrar la ventana de la terminal o matar el proceso mientras se aplica puede cortar `git apply` a medias.

**Pendiente para la tarea 12:** que `resolve_approval` reciba `p_hash` y la base compare la firma al aprobar. Hoy la CLI relee la aprobación justo antes, lo que deja una ventana mínima.

También para la tarea 12:

- Quien pueda escribir en Supabase con la sesión de la persona puede marcar como `aprobada` una orden que este equipo propuso: `wasProposed` frena contenido inventado, no un «sí» inventado. Para los comandos y para aplicar los cambios de Claude ya no vale (piden el «sí» del equipo ejecutor o su clave; ver «Confirmar cambios»). Para commit y push sigue valiendo, por decisión del usuario.
- En Windows, un `include.path` o `alternates` hacia una ruta de red podría provocar una autenticación. Sin verificar.

**Parte 11b-2**, en tres partes (decidido con el usuario el 2026-12-29):

*Commit y push*

- [x] `/commit @proyecto <mensaje>`: se propone rama, autor, mensaje, archivos y diff; tras el «sí» se confirma justo ese árbol.
- [x] `/push @proyecto`: se propone URL, commits y archivos; tras el «sí» sube la rama actual a `origin`, sin forzar.
- [x] Claude no interviene ni puede proponerlos.
- [x] Recorrido `/commit` → `/aprobar` → `/push` → `/aprobar` con el Supabase local y un remoto local.
- [ ] Push real por https o ssh (GitHub), sin ventanas ni preguntas de contraseña.
- [ ] Probado en la Mac.

*Comandos*

- [x] Solo los pide la persona con `/ejecutar @proyecto <comando>`; Claude no los propone.
- [x] La salida se queda en el equipo; a Supabase sube solo si terminó bien o mal.
- [x] Sin consola; se aprueban el programa, los argumentos exactos y los guiones de npm, y se vuelven a comprobar antes de ejecutar.
- [x] Al vencer el límite o abortarse se mata el árbol de procesos.
- [x] Recorrido `/ejecutar` → `/aprobar` → `/salida` con el Supabase local.
- [ ] Probado en la Mac.

*Confirmar cambios*

- [x] Al arrancar, la PC o la Mac con ejecutor genera una clave de sesión de cinco palabras y la muestra al entrar; `/clave-sesion` la repite.
- [x] `aplicar-cambios` exige el «sí» dado en el equipo que aplica, o una prueba de la clave de sesión, antes de gastar la aprobación y de tocar el proyecto.
- [x] Recorrido con el Supabase local: un «sí» falsificado no aplica; desde otro equipo, con la clave, sí.
- [ ] Probado en la Mac.

*Carpetas sin git*

- [ ] Claude trabaja en una copia temporal de la carpeta.
- [ ] **Una** aprobación con el diff completo y respaldo antes de aplicar.

**Confirmar los cambios de Claude** (decidido por el usuario el 2026-12-29):

- En el equipo que hizo el cambio se aprueba con «sí», como antes. Ese «sí» se anota ahí antes de ir a la nube y sigue valiendo si Kairo se reinicia.
- Desde otro equipo, tras el «sí» se pide la clave de sesión del equipo que hizo el cambio (entrada oculta) y se manda solo la prueba en `approvals.proof`.
- La clave son 5 palabras de una lista propia de 256 (40 bits, derivadas con scrypt). Se acepta con mayúsculas, tildes, guiones o espacios de más. Si alguna palabra no es de la lista no se manda nada: así una errata no gasta un intento ni se sube la prueba de otra clave escrita por error.
- Un «no» posterior (respuesta a `/aprobar` distinta de «sí», o `/rechazar`) retira el «sí» anotado, de comandos y de cambios. Cancelar la pregunta escribiendo otra orden no lo retira: no es un «no» y puede ser para revisar si llegó.
- La clave vive solo en la memoria del proceso: no va a Supabase, ni a disco, ni al historial, ni a Claude.
- Misma forma de prueba que la de comandos, con sal y dominio propios: una no sirve para la otra. Cubre aprobación, orden y contenido.
- Tras 5 aprobaciones distintas con prueba mala se bloquea hasta reiniciar Kairo; el «sí» local sigue valiendo.
- Los comandos siguen con su clave fija; commit y push, sin clave. Sin migraciones.

**Límites conocidos de la confirmación de cambios:**

- Si Kairo se reinicia entre aprobar desde otro equipo y aplicar, la clave ya es otra y la orden falla: hay que volver a pedirla.
- Con una prueba capturada se puede intentar adivinar la clave sin conexión mientras dure la sesión; después ya no sirve para aplicar nada.
- Un programa que corra con los permisos de la persona puede anotar un «sí» en el estado local de Kairo.
- La clave queda visible en la pantalla y en el historial de desplazamiento de la terminal.
- `/aprobar` y el ejecutor distinguen los equipos por su tipo (PC, Mac, teléfono), no uno a uno.

**Decidido al construir commit y push:**

- La orden sigue siendo `trabajo`; la petición `/commit <mensaje>` o `/push` la interpreta `parseGitRequest` (core), igual en la CLI y en el ejecutor. La acción aprobada tiene que corresponder a la orden.
- Sin migraciones: mismas órdenes y aprobaciones, con las acciones `hacer-commit` y `hacer-push`.
- Nada en `main`, `master`, `dev` ni `develop`, con HEAD desprendido ni con un merge, rebase, cherry-pick o revert a medias; el push rechaza además la rama por defecto del remoto.
- Commit: si hay algo preparado entra solo eso; si no, todo lo no ignorado. Se propone con un índice temporal y se hace con `commit-tree` y `update-ref` (con el valor viejo), así que no corre ningún hook.
- Push: solo https o ssh, sin usuario ni token en la URL (en ssh, el usuario sí). Se rechaza la configuración propia del repositorio que ejecute programas o desvíe la conexión; la global de la persona vale. Si falla o se corta, manda lo que diga el remoto y no se reintenta.
- El remoto local solo se admite con `allowLocalRemote`, que únicamente pasan las pruebas.
- Los commits «por subir» son los que el remoto no tiene según `ls-remote`, no según las referencias locales. Tras subir se actualiza `refs/remotes/origin/<rama>`.

**Rechazos añadidos tras la auditoría de seguridad:**

- Configuración propia del repositorio con `ssh.*` o con un remoto cuyo nombre lleve `/`, `:`, `@` o `\` (`git push <url>` lo usaría en vez de la URL); también `hook.*`, que vale además para las órdenes de Claude.
- URL de `origin` con algo que no sea ASCII visible o con barra invertida; la forma corta de ssh sin una `/` en la ruta.
- `info/grafts`, repositorio superficial, rama que es una referencia simbólica, referencia de `origin` para esa rama que apunta a otra (el git nuevo la seguiría al subir y movería la otra), y datos de git (`.git`, `commondir`) fuera del proyecto y de las carpetas aprobadas.
- git ignora `refs/replace` y commit-graph en todo lo que hace Kairo; el diff sale del mismo árbol que se confirma; el confirmador se muestra y se vuelve a comprobar.

**Límites conocidos de commit y push:**

- Los hooks del proyecto no corren (ni los de LFS: los archivos con filtro se rechazan) y el commit no va firmado.
- Lo que protege el guardián no se confirma ni se sube, incluido `.env.example` y `.npmrc`; un commit que borre uno de ellos tampoco se sube.
- Al proponer un commit, git guarda los objetos de los archivos aunque después se rechace la aprobación.
- Las variables `GIT_*` no se heredan: un `GIT_SSH` propio no se usa (`core.sshCommand` global sí). Con una clave ssh con frase y sin agente, el push falla en vez de preguntar.
- Si se corta un push, `ssh` o el ayudante https pueden seguir un momento: podría llegar después de anotarse como fallido.
- Un push admite hasta 200 commits y el diff de un commit, 512 KB.

**Decidido al construir comandos:**

- La orden sigue siendo `trabajo`, sin migraciones, con la acción `ejecutar-comando`; `parseWorkRequest` (core) interpreta la petición. El proyecto no necesita git, pero su carpeta tiene que admitir escritura.
- Comillas simples y dobles; la barra invertida es literal. `| & ; < >` y el acento grave fuera de comillas se rechazan.
- Solo un nombre de programa, buscado a mano en el PATH sin entradas relativas, del proyecto ni `node_modules/.bin`. En Windows solo `.exe`, más `npm` y `npx` a través de `node.exe`. No se lanzan intérpretes ni `git`.
- El programa no hereda las variables de Kairo, git, Claude ni `npm run`.
- Límite de 30 minutos. La salida (últimos 2 MB) queda en `<datos>/salidas`, las 50 más recientes; `/salida <id>` muestra las últimas 200 líneas sin necesitar internet.

**Quién puede decir «sí» a un comando** (decidido por el usuario el 2026-12-29):

- Un comando se aprueba en el equipo que lo ejecuta (lo pedido desde el teléfono, en la Mac). El «sí» queda anotado ahí antes de ir a la nube, y sin él el ejecutor no lanza nada ni gasta la aprobación.
- Escape: `/clave-comandos` en el equipo ejecutor. Desde otro equipo, tras el «sí» se pide la clave y se manda una prueba (HMAC de esa aprobación, orden y contenido) en `approvals.proof`; la clave no sale del equipo y solo se guarda derivada con scrypt. Mínimo 12 caracteres. Tras 5 pruebas malas se bloquea hasta volver a ponerla allí.
- Commit y push se siguen aprobando desde cualquier equipo, sin clave. Los cambios de Claude tienen su propia clave (ver «Confirmar cambios»).
- La migración `20261229120000_command_proof` tiene que estar aplicada en la nube antes de usar esta versión: el ejecutor lee la columna `proof`.

**Límites conocidos de comandos:**

- Con una prueba capturada se puede intentar adivinar la clave sin conexión (por eso el mínimo y scrypt); el bloqueo solo frena los intentos contra el equipo.
- Un programa que corra con los permisos de la persona puede leer y escribir el estado local de Kairo: puede anotarse un «sí» o atacar la clave guardada.
- Si el «sí» local se anota y la nube no responde, sigue valiendo para esa aprobación hasta que se retire con `/rechazar` o contestando otra cosa que «sí» a `/aprobar` (la CLI lo avisa). No se borra solo, porque pudo perderse solo la respuesta. Otra orden con `/` o `/cancelar` no lo retiran, y `/rechazar` sin conexión no llega a saber qué aprobación es, así que tampoco.
- Con la sesión de Supabase robada ya no se puede aprobar desde la nube un cambio de Claude que altere lo que después ejecuta un comando: ver «Confirmar cambios».

- Lo aprobado corre con los permisos de la persona: el programa puede hacer cualquier cosa que ella pueda, y lo que el guardián protege no lo frena.
- Solo se comprueban el programa, los argumentos y los guiones de `package.json`; no el contenido de los archivos que ejecuten.
- En Windows se define `NoDefaultCurrentDirectoryInExePath=1`: `cmd.exe` no busca primero en la carpeta del proyecto, y un guion que dependiera de eso necesita `.\`. npm sí antepone `node_modules/.bin` del proyecto al PATH de sus guiones: lo que haya ahí gana.
- De los `.npmrc` (proyecto y carpetas superiores, no el personal) se muestran ruta y huella, no el contenido; no se revisan el global de npm ni otra configuración suya.
- Un proceso que se desliga del árbol (o queda vivo al terminar bien) no se mata; tampoco si se cierra la ventana o se mata a Kairo.
- La salida se lee como UTF-8: un programa que use otra codificación de consola puede verse con símbolos raros.

**Pendiente para 11c:** `leer_vault`, `crear_borrador`, `crear_evento`, `crear_documento`, `pedir_aprobacion` y las notas del vault.

**Partes 11b y 11c:**

- [x] Una única función arma `roots`, `exclude` y `readOnly` desde los apuntes del equipo, y el hook no llama a `checkPath` directamente. Prueba: con el vault dentro de una carpeta aprobada, `Write` queda negado.
- [ ] Al aplicar una nota `crear`, se abre con `wx` para no pisar una que apareció durante la espera.
- [x] Pruebas (11b): una orden que intenta leer `C:\Windows` o un `.env` queda rechazada y anotada; rechazar no deja cambios en el proyecto.
- [ ] Pruebas (11c): cambiar el destinatario tras aprobar invalida el envío.
- [x] Pruebas: si el proyecto cambió mientras se esperaba la aprobación y el diff ya no aplica, avisa y no toca nada.
- [x] Pruebas de corte: matar el proceso antes del efecto la devuelve a la cola; matarlo después la deja en `por_revisar` y no reenvía.
- [x] Prueba: con Claude en su límite, la orden vuelve a la cola y se reintenta a los 30 minutos; las tareas siguen funcionando.
- [x] Prueba real en un repositorio de juguete (PC, Supabase local, 2026-12-28): `/pedir`, ver el diff, `/aprobar` y encontrar el cambio aplicado.

### Tarea 12: Revisión final y entrega al frontend

**Archivos:** `packages/agent/src/index.ts`, `packages/core/src/index.ts`, `docs/API-backend.md`, `README.md`

- [ ] Auditoría de seguridad con `security-auditor` sobre sesión, RLS, aprobaciones, rutas y n8n. Corregir lo grave antes de cerrar.
- [ ] Repasar la sección 14 del diseño y marcar qué quedó comprobado y qué depende de las apps.
- [ ] Repetir en la Mac mini `npm test` y la prueba de dos equipos, con Node 24.
- [ ] `docs/API-backend.md`: funciones que usarán Electron y Android, con sus tipos y errores. Comprobar que `packages/core` compila sin tipos de Node.
- [ ] README con comandos; ficha `Kairo` y decisiones en Obsidian.

---

## El backend está terminado cuando

- Un día completo funciona desde la terminal: saludo, tres prioridades, enfoque, permisos, recordatorios y cierre.
- Dos equipos trabajan sin internet y al reconectar quedan iguales, sin duplicados.
- Una orden creada con la PC apagada se ejecuta una sola vez al encenderla.
- Nada sale hacia afuera sin una aprobación del contenido exacto.
- Las comprobaciones pasan en Windows y en la Mac.
