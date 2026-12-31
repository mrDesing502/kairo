# Kairo · Plan con OpenBoard

> **Para quien ejecute el plan:** una tarea a la vez. Al terminarla, marcarla `[x]`, avisar y esperar la aprobación del usuario antes del commit, el PR y la siguiente.

Fecha: 2026-12-30 · Estado: aprobado el 2026-12-30

**En pausa desde el 2026-12-31:** sigue [PLAN-windows.md](PLAN-windows.md), con lo que se puede completar en Windows.

**Objetivo:** anotar en el celular con la Mac apagada, que la tarea aparezca una sola vez en el tablero al encenderla y que los recordatorios suenen en ambos.

**Arquitectura:** [OpenBoard](https://github.com/igorsyrbu/openboard) es el tablero en la Mac y Kairo sigue siendo el motor. Un puente en `packages/agent` copia los cambios entre los dos, sin usar Claude. La Mac mini (8 GB) es la computadora principal; la PC queda para proyectos personales.

**Relación con los otros planes:** la pantalla principal de escritorio (tarea 6 de [PLAN.md](PLAN.md)) queda reemplazada por OpenBoard, y su tarea 8 se reduce a anotar y ver el estado. Siguen valiendo las reglas de [PLAN-backend.md](PLAN-backend.md); lo que le falta (carpetas sin git, 11c y tarea 12) va después de este plan, igual que la voz y el bloqueo.

## Decisiones

Del usuario (2026-12-30):

- Al tablero van todas las tareas abiertas, sin importar el equipo asignado. Las hechas o archivadas antes de empezar no se copian.
- A Kairo entran todos los proyectos de OpenBoard. Lo que entra sube a Supabase, incluidas las notas.
- El vault se sincronizará a la Mac por un medio que configura el usuario; los dos equipos podrán leer y escribir notas.
- Los recordatorios suenan en la Mac y en el celular.

Propuestas aprobadas con el plan:

- Si un campo cambió en ambos lados, gana el cambio más reciente.
- Los avisos suenan en la Mac y el celular sin importar a quién esté asignada la tarea.
- OpenBoard no guarda hora: una tarea creada allí no avisa hasta ponerle hora en Kairo.
- El puente y los avisos de la Mac funcionan mientras Kairo esté abierto en la terminal.

Del puente (tarea 2):

- Un borrado seguido, en menos de 10 s, del alta de un proyecto es una restauración y no cuenta.
- El proyecto solo va del tablero a Kairo; moverlo en Kairo no mueve la tarjeta.
- Una tarjeta desconectada se vuelve a ligar si conserva el título; si además cambió, Kairo crea otra y la desconectada entra como tarea nueva.

## Cómo se traducen los datos

| Kairo | OpenBoard |
|---|---|
| Título y notas | Igual |
| Proyecto (puede estar vacío) | Siempre uno; las sueltas van a «Bandeja» |
| Prioridad 1, 2, 3 | `high`, `medium`, `low`; `urgent` entra como 1 y `none` como 2 |
| Fecha límite | Fecha límite |
| Hora, duración, equipo, prioridad del día | No se copian; se quedan en Kairo |
| Pendiente, en curso, hecha, archivada | `todo` o `backlog`, `doing`, `done`, archivada |

Borrar en OpenBoard archiva en Kairo, que no borra definitivamente.

## Comprobado con OpenBoard 0.3.0

Con el comando de Windows y un tablero temporal, el 2026-12-30:

- **Sin duplicados:** `batch` crea la tarjeta y la liga al id de Kairo (`connect_task`) en una sola transacción. Repetirlo falla sin guardar nada. `openboardId` solo sirve para mostrar «en la Mac».
- **Sin eco:** `changes --connector kairo` con `OPENBOARD_ACTOR=kairo` omite lo escrito por Kairo. `--skip-device` no sirve: omitiría también lo que el usuario edite en esa Mac.
- Cada cambio trae su fecha (`at`), así que se puede saber cuál es el más reciente. La tarjeta viene con un id interno, no con `BAN-2`.
- **Borrar una tarjeta borra también su enlace** y lo último acordado. Que falte el enlace no prueba un borrado: también pasa con un tablero vacío o restaurado. El puente solo archiva en Kairo con un borrado confirmado en `changes`; ante la duda, no archiva.
- `batch` toma como referencia todo texto que empiece por `$<número>.`: «$5.00 pagar» haría fallar el lote. El cliente lo evita con un espacio delante.
- No hay comando de versión, y el MCP dice 0.1.0. El cliente comprueba que existan los comandos que usa.
- El tablero lo crea la app al abrirse por primera vez.
- Editar la clave de un proyecto cambia los ids de sus tarjetas (`BAN-1` pasa a `NUE-1`), pero el enlace sigue. El puente empareja por el id de Kairo (`outside_id`), nunca por `openboardId`.
- Ligar una tarjeta que ya tenía otro id de Kairo mueve el enlace sin avisar: hay que mirar `connections()` antes de `link`.
- `getTasks` falla entero si falta una tarjeta: pedir solo ids recién leídos.
- Una tarjeta archivada conserva su enlace y se puede editar.
- Los títulos pueden tener saltos de línea; las notas se guardan tal cual, con sus `\r\n`.
- El historial completo (`changes --since 0`, sin `--connector`) trae lo escrito por Kairo. Al ligar queda una entidad `outside` con `outside_id`, `task_id` (id interno) y su proyecto; así se traduce el id interno al de Kairo. Editar es `op: set` de un campo; archivar y restaurar son `op: archive` y `op: restore`; borrar, `op: delete`. Las altas y bajas no traen `old`.
- `import --replace` registra `create` de lo que trae la copia, con los mismos ids internos, y conserva enlaces y lo acordado. Lo que la copia **no** trae sí queda como `delete`, justo antes de los `create` de sus proyectos.
- Borrar un proyecto (simulado con `apply`) registra solo `delete` del proyecto. Deja de salir en `projects`, pero sus enlaces siguen y `get_task` todavía puede devolver las tarjetas: se reconocen por la clave que ya no está. `disconnect_task` en un lote suelta el enlace.
- Si una escritura termina en `sin_respuesta`, no se sabe si se guardó. Repetir `createLinked` es seguro: responde `ya_enlazada`.

## Tareas

### Tarea 1: Conexión con OpenBoard — `feature/conexion-openboard`

- [x] Plan en el repositorio y formato real de OpenBoard comprobado.
- [x] `packages/agent/src/openboard/client.ts`: sin consola, respuestas validadas con Zod, límite de tiempo y entorno sin secretos.
- [x] Pruebas con un proceso simulado y con el binario real sobre un tablero temporal (`OPENBOARD_TEST_BIN`).

### Tarea 2: Puente de ida y vuelta — `feature/puente-openboard`

- [x] `map.ts`: la tabla de arriba. Un título de más de 200 caracteres se recorta en Kairo sin tocar el original.
- [x] `openboardId` opcional en las tareas, sin migración.
- [x] `bridge.ts`: compara ambos lados con lo último acordado y copia solo lo que cambió, con `editTask`, `completeTask` y `reopenTask`. La posición se guarda después de guardar en Kairo.
- [x] Reconocer un borrado sin confundirlo con un tablero vacío o restaurado.
- [x] Ejecutarlo en el ciclo de la terminal, solo en la Mac. Si OpenBoard falla, avisa una vez y Kairo sigue.
- [x] Pruebas con el binario real: crear, editar, completar, reabrir, archivar y borrar en cada lado; cambios en ambos; corte en cada paso y reinicio. Queda una sola tarea igual en ambos y una segunda pasada no cambia nada.

### Tarea 3: Ajustes para la Mac — `feature/ajustes-mac`

- [x] Permitir el vault en la Mac (`capabilitiesFor` y `/vault`).
- [x] Una orden que usa el vault se hace donde se pide; desde el teléfono, en la Mac. Antes iba siempre a la PC.
- [x] Comandos de Mac en `infra/n8n/README.md`. Falta ejecutarlos en la Mac.

### Tarea 4: Avisos en la Mac — `feature/avisos-mac`

- [x] Notificación con `osascript`; el título va como argumento, nunca dentro del guion. Si se juntan varios, sale una sola. Falta probarla en la Mac.
- [x] `dueReminders` avisa en la Mac y el celular sin importar el equipo asignado; la PC, solo de lo suyo y lo de cualquiera.
- [ ] En la Mac: permitir las notificaciones la primera vez (Ajustes del Sistema → Notificaciones → Editor de Scripts). Si están bloqueadas, `osascript` no da error y Kairo no puede saberlo.

### Tarea 5: App de Android mínima — `feature/app-android`

- [x] **Boceto aprobado por el usuario** (2026-12-30): campo para anotar y lista de enviadas.
- [x] `apps/android` con Expo SDK 58 y `packages/core`; almacén con `expo-sqlite` y sesión en `expo-secure-store`. `runStoreContract` pasa en Vitest, con un adaptador sobre `node:sqlite` que imita a `expo-sqlite`.
- [ ] En un teléfono real: abrir la app, entrar, comprobar el almacén y la sesión, y revisar las pantallas frente al boceto (teclado, tema claro y texto grande).
- [x] Mostrar «en la Mac» cuando la tarea tenga `openboardId`.
- [ ] Prueba: anotar en modo avión con la Mac apagada; al reconectar y encenderla, aparece una vez.

### Tarea 6: Avisos en el celular — `feature/avisos-celular`

- [ ] Notificaciones locales programadas; cambiar, completar o archivar las reprograma o cancela.
- [ ] Token del celular en Supabase y una función que avise por Firebase cuando otro equipo cree o cambie un recordatorio. El push no lleva el texto de la tarea.
- [ ] Revisión con `security-auditor`.
- [ ] Prueba: una tarea a las 15:00 creada en la Mac avisa en ambos con la app cerrada.

## Le toca al usuario

- [ ] Mac: macOS 15 o posterior, git 2.45 o posterior, Node 24, `npm test`, OpenBoard 0.3.0 abierto una vez y, para correos y calendario, Docker. Medir la memoria con todo abierto.
- [ ] Supabase: crear el proyecto y su usuario, desactivar los registros nuevos y autorizar las 5 migraciones, antes de probar la tarea 5.
- [ ] Firebase: crear el proyecto antes de la tarea 6.
- [ ] Vault: elegir y configurar cómo se sincroniza con la Mac.
- [ ] Opcional: `claude mcp add openboard -- openboard mcp`. Por ahí Claude cambia tareas sin las aprobaciones de Kairo.
