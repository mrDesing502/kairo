# Kairo · Entrega 1: lista única sincronizada

> **Para quien ejecute el plan:** usa superpowers:executing-plans o superpowers:subagent-driven-development, tarea por tarea. Empieza por la primera casilla `- [ ]` y márcala `[x]` al terminar.

**Objetivo:** crear, asignar, completar y consultar tareas por voz o texto en Android, Windows y macOS, con o sin internet, y responder «¿qué sigue?» con una sola tarea.

**Arquitectura:** monorepo con npm workspaces. `packages/core` contiene todas las reglas, sin dependencias de plataforma. Cada app guarda primero en su SQLite local y sincroniza con Supabase mediante una función que fusiona campo por campo.

**Stack:** Node 24, TypeScript estricto y ESM, Zod 4, Vitest 5, Supabase (CLI 3), Electron 45 con electron-vite 6, React 19, Vite 8, Tailwind 4, Expo SDK 58 con expo-router.

**Diseño:** [docs/superpowers/specs/2026-12-27-kairo-design.md](superpowers/specs/2026-12-27-kairo-design.md). Léelo antes de empezar.

> **Primero el backend (2026-12-27):** sigue [PLAN-backend.md](PLAN-backend.md) antes que este plan. Reemplaza las tareas 2 a 5, y su regla de Git (commits automáticos y un PR por fase) sustituye a la de aquí. Las tareas 1 y 6 a 9 quedan para el frontend.
>
> **Cambio del 2026-12-30:** sigue [PLAN-openboard.md](PLAN-openboard.md). OpenBoard reemplaza la pantalla principal de la tarea 6, y la tarea 8 se reduce a anotar y ver el estado.

## Reglas para todas las tareas

- Responder y escribir la interfaz en español. Sin `any`; `noUncheckedIndexedAccess` y `verbatimModuleSyntax` activos.
- **Commits y push solo cuando el usuario lo pida.** Al cerrar cada tarea, propón el mensaje `feat(área): explicación` y espera. Sin atribución a IA.
- Ramas: `main ← dev ← feature/<nombre>`.
- Ninguna pantalla se construye sin boceto aprobado.
- Crear, consultar, completar y ordenar tareas **nunca** usa Claude.
- El audio se procesa en el equipo y no se guarda.
- Las apps solo llevan la URL y la clave publicable de Supabase, nunca la de servicio. La sesión va en `safeStorage` (Electron) y `expo-secure-store` (Android).
- La cuenta de Supabase, el proyecto y la contraseña los crea y escribe el usuario.
- Zona horaria: `America/Guatemala`. Fechas de vencimiento como `YYYY-MM-DD`; instantes en UTC.
- En esta entrega solo se archiva; no existe borrado definitivo.
- Verificación por tarea: `npm run lint`, `npm run typecheck`, `npm test` y `npm run build`, los que ya existan.

**Fuera de esta entrega:** widget y notificación fija de Android, sugerencias desde correos y proyectos, saludo, calendario, correos, recordatorios, palabra de activación, bloqueo, Claude, n8n y Boost IA.

## Puntos delicados

1. **Reloj desajustado en un equipo:** sus cambios no deben ganar ni perder para siempre (tarea 2).
2. **«Mañana» ambiguo:** «mañana por la mañana» es un día y una franja, no dos días (tarea 3).
3. **Reintento de envío tras perder la respuesta:** la tarea aparece una sola vez (tareas 4 y 5).
4. **App cerrada a mitad de la sincronización:** no se pierde ningún cambio local (tarea 5).
5. **Sesión vencida:** se sigue anotando y se avisa que falta iniciar sesión (tarea 5).

## Estructura

```
packages/core/src/   task.ts stamp.ts merge.ts next.ts command.ts store.ts sync.ts index.ts
supabase/            migrations/ tests/
apps/desktop/src/    main/ preload/ renderer/
apps/android/        app/ src/
pruebas/dictado/     código desechable de la tarea 1
```

---

### Tarea 1: Prueba de dictado en los tres equipos

Es código desechable, sin pruebas automáticas. Decide si el diseño es viable.

**Archivos:** `pruebas/dictado/`, `docs/decisiones/dictado.md`

- [ ] Inicializar git con ramas `main` y `dev`, `.gitignore` y `package.json` con workspaces `packages/*` y `apps/*`.
- [ ] Computadoras: script de Node con `@huggingface/transformers` y Whisper multilingüe (probar tamaños `base` y `small`), que transcriba un WAV en español.
- [ ] Android: app mínima de Expo con `expo-speech-recognition`, `lang: 'es-GT'` (si falta, `es-US` o `es-MX`) y `requiresOnDeviceRecognition: true`. Necesita compilación propia, no Expo Go. En esta PC, `JAVA_HOME` es `C:\Program Files\Android\Android Studio\jbr`.
- [ ] El usuario dicta estas diez frases en cada equipo:
  1. Anota pagar el hosting mañana
  2. Recuérdame llamar a Carlos el viernes a las tres
  3. Para la Mac, revisar el diseño de Gestia
  4. ¿Qué sigue?
  5. Terminé pagar el hosting
  6. Urgente, responder el correo del cliente
  7. ¿Qué tengo para hoy?
  8. Anota comprar café pasado mañana
  9. Para el teléfono, subir las fotos el lunes
  10. Anota arreglar el login de GeoReport
- [ ] **Se acepta** si al menos 8 de 10 frases conservan su sentido y la respuesta llega en 3 segundos o menos tras terminar de hablar. Sin internet en los tres equipos.
- [ ] Anotar resultados, modelo elegido y tamaño de descarga en `docs/decisiones/dictado.md`. **Si un equipo no lo cumple, detenerse y revisarlo con el usuario.**

### Tarea 2: Tareas, sellos y fusión

**Archivos:** `packages/core/src/{task,stamp,merge}.ts` y sus `.test.ts`

**Produce:**

```ts
type Device = 'pc' | 'mac' | 'telefono'
type TaskFields = {
  title: string            // 1–200 caracteres, sin espacios en los extremos
  notes: string
  project: string | null
  priority: 1 | 2 | 3      // 1 = alta; por defecto 2
  dueOn: string | null     // YYYY-MM-DD
  dueTime: string | null   // HH:mm
  estimateMinutes: number | null
  assignee: Device | 'cualquiera'
  status: 'pendiente' | 'en_curso' | 'hecha' | 'archivada'
  topOn: string | null     // día en que es una de las tres prioridades
}
type Source = 'voz' | 'texto' | 'correo' | 'calendario' | 'proyecto'
type Task = { id: string; createdAt: string; source: Source; fields: TaskFields; stamps: Record<keyof TaskFields, Stamp> }
type Stamp = string        // `${ms, 15 dígitos}-${contador, 6 dígitos}-${deviceId}`; se compara como texto

createClock(deviceId: string, now: () => number, last?: Stamp): { tick(): Stamp; observe(remote: Stamp): void; last(): Stamp }
createTask(input: Partial<TaskFields> & { title: string }, source: Source, clock, id: string, createdAt: string): Task
editTask(task: Task, patch: Partial<TaskFields>, clock): Task   // solo sella los campos que cambian
mergeTask(a: Task, b: Task): Task                               // por campo gana el sello mayor
```

`deviceId` es un UUID por instalación. `TaskSchema` de Zod valida todo lo que entra de la red o del disco.

- [ ] Escribir las pruebas y ver que fallan:
  - `mergeTask(a, b)` es igual a `mergeTask(b, a)`, y fusionar dos veces no cambia nada.
  - Un equipo la completa y otro edita el título después: queda `hecha` con el título nuevo.
  - Reloj una hora atrasado: tras `observe(remoto)`, `tick()` es mayor que el sello remoto.
  - `tick()` siempre crece, aunque `now()` retroceda.
  - Un título vacío o de 201 caracteres se rechaza.
- [ ] Implementar y ver las pruebas en verde.

### Tarea 3: Órdenes en español y «¿qué sigue?»

**Archivos:** `packages/core/src/{command,next}.ts` y sus `.test.ts`

**Consume:** tipos de la tarea 2.

**Produce:**

```ts
type Command =
  | { kind: 'crear'; draft: Partial<TaskFields> & { title: string } }
  | { kind: 'siguiente' }
  | { kind: 'listar'; scope: 'hoy' | 'todas' }
  | { kind: 'completar'; query: string }
  | { kind: 'desconocido'; text: string }

parseCommand(text: string, now: Date): Command
findTasks(tasks: Task[], query: string): Task[]   // sin tildes ni mayúsculas; mejor coincidencia primero
nextTask(tasks: Task[], device: Device, today: string): Task | null
```

Fechas con `chrono-node/es`, siempre hacia adelante. `now` se interpreta en `America/Guatemala`.

- [ ] Pruebas de `parseCommand` con `now` = domingo 2026-12-27, 10:00:

| Texto | Resultado |
|---|---|
| Anota pagar el hosting mañana | crear «pagar el hosting», `dueOn` 2026-12-28 |
| Recuérdame llamar a Carlos el viernes a las tres | crear «llamar a Carlos», 2027-01-01, `15:00` |
| Para la Mac, revisar el diseño de Gestia | crear, `assignee` `mac` |
| Urgente, responder el correo del cliente | crear, `priority` 1 |
| Anota comprar café pasado mañana | 2026-12-29 |
| Anota correr mañana por la mañana | 2026-12-28, `dueTime` null |
| Anota preparar el plan de la mañana | título completo, `dueOn` null |
| ¿Qué sigue? / que sigue | siguiente |
| ¿Qué tengo para hoy? | listar hoy |
| Terminé pagar el hosting | completar «pagar el hosting» |
| pagar la luz | desconocido |

  Las horas de 1 a 6 sin indicación son de la tarde; de 7 a 12 se dejan como se dicen.
- [ ] Pruebas de `nextTask`: vencida, vence hoy, `topOn` de hoy, prioridad y luego la más antigua. Ignora `hecha`, `archivada` y las asignadas a otro equipo. Lista vacía devuelve `null`.
- [ ] Implementar y ver las pruebas en verde.

**Comportamiento común en las apps:** `desconocido` muestra lo escuchado y ofrece «Guardar como tarea». `completar` con varias coincidencias muestra las opciones; con una, la completa y ofrece «Deshacer».

### Tarea 4: Buzón en Supabase

**Archivos:** `supabase/migrations/<fecha>_tareas.sql`, `supabase/tests/tareas.test.sql`

**Produce:**

- Tabla `tasks`: `id uuid`, `user_id uuid`, `created_at`, `source`, `fields jsonb`, `stamps jsonb`, `seq bigint`; clave `(user_id, id)`. RLS: cada usuario solo lee lo suyo y no hay escritura directa.
- `push_tasks(p_tasks jsonb) returns void`: toma el usuario de `auth.uid()`, nunca de los datos; fusiona campo por campo comparando sellos con `collate "C"`; asigna un `seq` nuevo solo si algo cambió. Usa `pg_advisory_xact_lock` por usuario, para que nadie lea un `seq` mayor antes de que se confirme uno menor.
- `pull_tasks(p_after bigint, p_limit int default 200)`: filas con `seq > p_after`, en orden.

- [ ] Pruebas pgTAP: enviar dos veces lo mismo deja una fila con el mismo `seq`; dos ediciones de campos distintos se conservan; un sello menor no pisa a uno mayor; otro usuario no lee ni modifica; sin sesión se rechaza; más de 500 tareas por envío se rechaza.
- [ ] Implementar. Ejecutar `npx supabase start` y `npx supabase test db`, con Docker Desktop abierto. Esperado: todo en verde.
- [ ] Pedir al usuario que cree el proyecto gratuito y su usuario, y que desactive nuevos registros. Aplicar la migración solo con su autorización.

### Tarea 5: Motor de sincronización

**Archivos:** `packages/core/src/{store,sync}.ts`, `sync.test.ts`, `store-contract.ts`

**Consume:** `Task`, `mergeTask`, `createClock`; funciones de la tarea 4.

**Produce:**

```ts
interface Store {
  list(): Promise<Task[]>
  saveLocal(task: Task): Promise<void>                    // guarda y marca como pendiente de envío, en una transacción
  applyRemote(tasks: Task[], cursor: number): Promise<void> // fusiona y avanza el cursor, en una transacción
  pending(): Promise<Task[]>
  markSent(sent: Task[]): Promise<void>                   // solo si los sellos no cambiaron desde el envío
  cursor(): Promise<number>
  lastStamp(): Promise<Stamp | null>
}
interface Remote { push(tasks: Task[]): Promise<void>; pull(after: number): Promise<{ tasks: Task[]; cursor: number }> }
type SyncState = 'al_dia' | 'sincronizando' | 'sin_conexion' | 'sin_sesion' | 'error'
createSync(store: Store, remote: Remote, clock): { syncNow(): Promise<SyncState>; state(): SyncState }
createSupabaseRemote(client: SupabaseClient): Remote
runStoreContract(makeStore: () => Promise<Store>): void   // la reutilizan las tareas 6 y 8
```

- [ ] Pruebas con almacenes en memoria:
  - Dos equipos crean y editan sin conexión; al sincronizar quedan idénticos.
  - `push` llega pero se pierde la respuesta: tras reintentar hay una sola tarea.
  - Falla entre `push` y `markSent`: el cambio sigue pendiente.
  - Una edición hecha durante el envío no se marca como enviada.
  - Sesión vencida: devuelve `sin_sesion` y `saveLocal` sigue funcionando.
  - 450 tareas se descargan completas, por páginas.
  - Dos llamadas simultáneas a `syncNow()` comparten una sola ejecución.
- [ ] Implementar y ver las pruebas en verde.

**En las apps:** sincronizar al abrir, al volver a primer plano, 2 segundos después de un cambio, al recuperar la red y cada 60 segundos con la app visible.

### Tarea 6: App de escritorio

**Archivos:** `apps/desktop/src/main/{index,store,session,ipc,quick-window}.ts`, `preload/index.ts`, `renderer/`

**Consume:** `Store`, `runStoreContract`, `createSync`, `parseCommand`, `nextTask`.

- [ ] **Boceto y aprobación del usuario:** pantalla principal (una tarea grande en «¿Qué sigue?», campo para anotar y lista de hoy; el resto plegado) y ventanita rápida. Claro y oscuro.
- [ ] `createSqliteStore(path): Store` con `node:sqlite`, incluido en el Node 24 de Electron 45. Debe pasar `runStoreContract`, además de una prueba que cierre y reabra el archivo.
- [ ] Ventanas con `contextIsolation: true`, `sandbox: true` y `nodeIntegration: false`. IPC con lista cerrada de canales y cada entrada validada con Zod.
- [ ] Inicio de sesión con correo y contraseña. Se puede anotar antes de iniciar sesión.
- [ ] Ventanita con `Ctrl+Shift+Espacio` en Windows y `Cmd+Shift+Espacio` en Mac: Enter guarda y cierra, Esc cierra. Si el atajo está ocupado, avisa y permite cambiarlo.
- [ ] Una sola instancia. Al cerrar la ventana, Kairo sigue en la bandeja; «Salir» lo cierra de verdad. Arranque con el sistema, opcional.
- [ ] El equipo se identifica como `pc` en Windows y `mac` en macOS.
- [ ] Prueba con Playwright: anotar desde la ventanita sin conexión, reiniciar y encontrar la tarea.

### Tarea 7: Dictado en escritorio

**Archivos:** `apps/desktop/src/main/dictation.ts`, `renderer/dictation/`

**Consume:** modelo elegido en la tarea 1 y `parseCommand`.

- [ ] `transcribe(audio: Float32Array): Promise<string>`, 16 kHz mono, en un proceso aparte para no congelar la app. Prueba con un audio corto de una de las diez frases.
- [ ] Botón de micrófono y segundo atajo, `Ctrl/Cmd+Shift+K`: pulsar para empezar y pulsar para terminar, o corte tras 2 segundos de silencio; máximo 60 segundos.
- [ ] El modelo se descarga la primera vez, con progreso y tamaño visibles. Si falla, queda la opción de escribir.
- [ ] Mostrar siempre el texto reconocido. Responder en voz alta con la voz del sistema en español, con opción de silencio.
- [ ] Sin permiso de micrófono: explicar cómo darlo y ofrecer escribir. En Mac, incluir `NSMicrophoneUsageDescription`.

### Tarea 8: App de Android

**Archivos:** `apps/android/app/`, `apps/android/src/{store,session,dictation}.ts`

**Consume:** lo mismo que las tareas 6 y 7. Las dependencias de Expo se instalan con `npx expo install`, para que fije versiones compatibles.

- [ ] **Boceto y aprobación del usuario**, desde 390 px de ancho.
- [ ] `createExpoStore(): Store` con `expo-sqlite`; debe pasar `runStoreContract` en el dispositivo o emulador.
- [ ] Pantalla principal, alta y edición con asignación, inicio de sesión y estado de sincronización.
- [ ] Dictado con `expo-speech-recognition` según la tarea 1, y respuesta con `expo-speech`.
- [ ] El equipo se identifica como `telefono`.
- [ ] Comprobar en modo avión: dictar, cerrar la app, abrirla y ver la tarea.

### Tarea 9: Instaladores y prueba completa

- [ ] Windows: instalador NSIS con electron-builder. Mac: DMG arm64 **compilado en la Mac mini**, con Node 24 y el repositorio clonado; sin firma de Apple, el usuario autoriza la primera apertura en Ajustes. Android: APK firmado con una llave local que no entra en git.
- [ ] Pedir autorización antes de crear el repositorio privado en GitHub o subir código. La Mac lo necesita para clonar.
- [ ] Con el usuario, en los tres equipos:
  - Nota en Android sin internet y computadoras apagadas; al reconectar y encender, aparece una vez en cada una.
  - Tarea creada en la PC para la Mac: sale en «¿qué sigue?» de la Mac y no de la PC.
  - Completar en un equipo y editar en otro sin conexión: queda completada con la edición.
  - Anotar toma menos de 10 segundos.
- [ ] README con comandos y actualización de la ficha `Kairo` en Obsidian.
- [ ] Usarla unos días y apuntar lo que estorbe antes de planear la entrega 2.
