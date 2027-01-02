# Kairo · Plan para Windows

> **Para quien ejecute el plan:** una tarea a la vez. Al terminarla, marcarla `[x]`, avisar y esperar la aprobación del usuario antes del commit, el PR y la siguiente.

Fecha: 2026-12-31 · Plan activo. Reúne lo que se puede construir y probar completo en Windows, sin la Mac ni Supabase en la nube. Lo demás de [PLAN-openboard.md](PLAN-openboard.md) y [PLAN-backend.md](PLAN-backend.md) queda en pausa.

Plan general, con todos los pendientes: [Kairo con OpenBoard](https://claude.ai/artifact/RFEVfMjm1gUHKdGgPH8CDR). Al terminar una tarea se marca aquí y allí.

## Fase 1: Mejoras del backend

### Tarea 1: Notificaciones de Windows — `feature/avisos-windows`

- [x] `packages/agent/src/notify/windows.ts`: aviso con el PowerShell del sistema. El guion es fijo y el texto entra por la entrada estándar.
- [x] Si Windows tiene los avisos apagados, Kairo lo dice una vez y los recordatorios siguen en la terminal.
- [x] Probado con avisos reales en Windows 11, también con un texto que intenta ejecutar código.

Salen a nombre de «Windows PowerShell»: Windows exige una aplicación registrada y Kairo aún no lo está. Solo avisa mientras Kairo esté abierto, y la PC solo avisa de lo suyo y de lo asignado a cualquiera.

### Tarea 2: Avisos anticipados y posponer — `feature/avisos-anticipados`

- [x] «15 minutos antes», «en 10 minutos» y «mañana».

Con aviso anticipado salen los dos: el anticipado y el de la hora. Posponer solo cambia cuándo vuelve a avisar, nunca la fecha límite, y calla los avisos anteriores a la nueva hora. «En 10 minutos» y «mañana» sin nombrar la tarea valen para el último recordatorio mostrado, que se olvida al cerrar Kairo (lo pospuesto sí se conserva). Como en la tarea 1, solo avisa con Kairo abierto; la app Android reconoce y muestra el aviso, pero todavía no lo hace sonar.

### Tarea 3: Tareas que se repiten — `feature/tareas-repetidas`

- [x] Cada día, semana o mes; al completar una aparece la siguiente.
- [x] Prueba de la fase: una tarea semanal avisa 15 minutos antes, se puede posponer y al completarla aparece la de la semana siguiente.

Se entienden «cada día», «todos los días», «cada semana», «todas las semanas», «cada mes», «todos los meses», «cada lunes», «todos los lunes», «cada mes el 5» y «el 5 de cada mes», y completar desde la CLI o desde el tablero crea la siguiente: la primera de la serie que no quede atrás, sin acumular copias por las atrasadas. Límites: archivar termina la serie; reabrir una completada deja también la siguiente; no se admiten intervalos («cada 2 semanas», «cada quince días»), varios días («cada lunes y jueves», «de lunes a viernes»), «cada año» ni otras formas, que quedan como título sin fecha; la repetición no se puede añadir ni quitar en una tarea ya creada. Probado con pruebas automáticas y reloj simulado; falta verlo con el tablero real y en el teléfono.

### Tarea 4: Revisión de seguridad

- [x] Sesión, permisos de Supabase (con la base local), aprobaciones, rutas y n8n.

Corregidos en `fix/revision-seguridad` y probados en local (Windows):

1. Alta: una orden «trabajo» solo se prepara si se pidió en ese equipo. Límites: lo pedido como teléfono (ejecuta la Mac) y lo que ya estaba en cola antes de este cambio se niega y hay que pedirlo otra vez; se recuerdan las últimas 200. Cada petición vale para una sola preparación: si se corta al pedir el permiso hay que pedirlo de nuevo, y el «sí» de `/confirmar` solo la libera en el equipo que la pidió. Dos equipos con el mismo `--equipo` comparten cola: si la reclama el que no la pidió, termina `fallida`.
2. Media: un sello a más de 24 h en el futuro ya no bloquea el reloj; el servidor lo rechaza, el equipo lo aparta y la app pide corregir la hora. Con el reloj atrasado se usa la mayor hora vista del servidor. Límites: sin red, un equipo atrasado sella con la última hora vista y pierde frente a cambios posteriores de otros; antes de la primera sincronización con esta versión no hay hora vista.
3. Media: topes de 256 KB por registro (las notas de una tarea no tienen límite propio), 2 MB por envío, 100 000 registros, 20 000 órdenes, 20 000 aprobaciones, días de hoy ± 1 y registro de cuentas cerrado. Límites: el tope de bytes por usuario sigue siendo alto; al llegar al de registros lo nuevo no sube (se ve «La nube está llena») pero se sigue descargando y enviando órdenes; el cierre del registro hay que ponerlo también en el proyecto de la nube y, en local, se aplica al reiniciar Supabase.
4. Baja: más nombres de archivos con secretos protegidos (`.pypirc`, `.docker`, `.kube`, `*.env`, `*credentials.json`, `client_secret*.json`, cuentas de servicio y de Firebase, `.p8`, `.jks`, `.keystore`).

Pendiente:

5. Cerrar sesión en todos los equipos y guía de teléfono robado.
6. Permisos 0700/0600 de la base local en la Mac.
7. Saltar en el puente de OpenBoard un enlace con `outside_id` de más de 200 caracteres (`bridge.ts`).
8. Con la nube llena (100 000 registros), un registro nuevo frena también los cambios de los que ya existen: siguen pendientes en el equipo, pero no suben. Partir el lote y dejar pendiente solo el nuevo (`sync.ts`).
9. Guardar la última hora del servidor en vez de la mayor: si el servidor diera una vez una hora muy adelantada, el equipo pediría corregir la suya hasta esa fecha.
- Al crear la nube, aplicar las migraciones antes de abrir las apps: sin `server_now()` no sincronizan.
- Repetir `npm audit` antes del APK.

## Fase 2: Planificador y agentes propios

### Tarea 5: Duración y tiempo real — `feature/duracion-y-tiempo-real`

- [x] Se puede escribir cuánto dura («anota informe 2 horas»), Kairo lo pregunta si no se dijo, se puede cambiar, y «empiezo», «paro» y «cuánto llevo» miden el tiempo real.

Límites: solo se entiende la duración al final o seguida de la fecha u hora, de 1 a 1440 minutos; ante la duda («unos 30 minutos», «1 o 2 horas», «cada 2 horas») no se adivina. Con «de» («reunión de 2 horas») el título se deja entero, y un nombre como «farmacia 24 horas» se leería como duración. Se cuenta una tarea a la vez por equipo y solo con Kairo abierto: al cerrarlo se corta y al volver no corre nada. No cuentan pausas, descansos, reuniones, el enfoque en pausa ni un permiso sin destino; un hueco de más de 2 minutos (equipo suspendido o una orden muy larga) tampoco. El total suma todos los equipos, aunque se solapen. La app Android muestra y guarda la duración, pero no pregunta ni mide. Los equipos sin esta versión apartan los registros de tiempo, y la nube necesita la migración nueva antes de sincronizarlos. Probado con pruebas automáticas, reloj simulado y la CLI en local; falta el teléfono y el tablero real.

### Tarea 6: Reparto en bloques — `feature/reparto-en-bloques`

- [x] `/plan`: qué tarea va en cada bloque y qué no cabe; sin duración usa 50 min y se marca «sin estimar»; reglas fijas.

Reparte todas las tareas abiertas de este equipo en los pomodoros que quedan desde ahora, en el orden de «¿qué sigue?». Una tarea larga se parte en varios pomodoros y, si no cabe toda, dice cuánto falta. Descuenta el tiempo ya medido; si ya gastó lo estimado, reserva otros 50 min y lo avisa. Respeta reuniones, pausas, día libre y bloque terminado; el opcional solo cuenta si se aceptó. No deja trozos de menos de 10 min, salvo para terminar una tarea.

Límites: se calcula al pedirlo; lo que se vio queda como referencia en este equipo y, si algo cambia, se avisa (tarea 7). La hora de una tarea no le reserva ese hueco: solo avisa si terminaría después. La próxima vez de una tarea que se repite no se adelanta a hoy. Una tarea de «cualquiera» sale en el plan de cada equipo. Solo en la CLI.

### Tarea 7: Reajuste — `feature/reajuste-del-plan`

- [x] Por atraso, reunión o algo urgente.

Tras `/plan`, Kairo avisa en la terminal si una tarea sigue abierta 10 min después de su final previsto, si quedan 10 min o más de enfoque menos de lo previsto (reunión, pausa, bloque terminado, día libre u horario) o si aparece algo urgente. El aviso junta los motivos nuevos y dice qué cambiaría; `/plan reajustar` lo acepta. No cambia ninguna tarea y son reglas fijas, sin Claude. Además, lo urgente (prioridad 1 sin fecha, de hoy o vencida) va ahora antes que todo en «¿qué sigue?», las prioridades y `/plan`.

Límites: solo en la CLI y solo si hoy se pidió `/plan` en ese equipo; la referencia no se sincroniza. Volver a pedir `/plan` la reemplaza y olvida lo ya avisado. Sin medir el tiempo, lo que está en curso vuelve a contar entero. En día libre solo se avisa del tiempo perdido y no hay reparto que aceptar. Si el reparto no cambia, no se avisa.

### Tarea 8: Propuesta de Claude — `feature/propuesta-del-plan`

- [x] Duraciones, dividir tareas y orden; se acepta o se descarta.

`/plan proponer` pregunta a Claude (Sonnet, sin herramientas, máximo 60 s) y muestra un punto por cambio: cada duración, cada división y el orden. «sí» lo acepta todo, «1,3» solo esos y «no» lo descarta; nada cambia antes de responder. Propone duración solo para lo no estimado o lo que ya gastó lo suyo, y dividir solo lo que no se repite ni tiene tiempo medido; lo que no cumple las reglas se descarta. Al dividir se crean las partes y después se archiva la original; solo la última lleva la hora y el aviso. El orden aceptado vale hoy, en `/plan`, el reajuste, «¿qué sigue?» y las listas, sin pasar por delante de lo urgente, lo vencido, lo de hoy ni las prioridades del día.

Límites: solo en la CLI, no en el teléfono ni con `--ahora`. Manda como máximo 30 tareas y no manda las notas. El orden no se sincroniza ni cambia `/prioridades` ni las propuestas de `/iniciar-dia`. En la app Android las partes, ordenadas de más nueva a más antigua, se ven al revés. Dividir otra vez una parte puede intercalar las nuevas con sus hermanas. Lo que se escriba mientras Claude responde queda en cola y se toma como respuesta a la propuesta. Probado con pruebas automáticas y una vez con Claude real y tareas inventadas (duraciones, una división y un título con una inyección, que no tuvo efecto); el orden, solo con Claude simulado.

### Tarea 9: Planificador sin comandos — `feature/agente-planificador`

- [x] El plan del día se pide hablando: repartir, reajustar, proponer y dividir una tarea.

«organiza mi día» y «planea mi día» hacen lo de `/plan`; «me atrasé», «voy tarde» o «reajusta mi día», lo de `/plan reajustar`, y «ayúdame a planear» o «propón un plan», lo de `/plan proponer`. «divide el informe en partes» pide a Claude dividir solo esa tarea; si coinciden varias pregunta cuál, y nada cambia hasta el «sí». Qué atiende cada frase lo deciden reglas fijas. Se usa Sonnet; Opus, solo para una llamada: si la frase dice «con Opus», o si Sonnet falló por un error y se acepta intentarlo. Mientras el equipo ejecuta una orden no se pregunta a Claude. Los comandos siguen igual.

Límites: solo en la CLI, y proponer y dividir no en el teléfono ni con `--ahora`. Solo frases completas, sin signos de pregunta. No se divide una tarea que se repite o tiene tiempo medido. El ejecutor no espera al planificador: puede tomar una orden mientras Claude responde a una propuesta. «divide …» siempre busca una tarea; para guardarla como tarea, «anota divide …». Probado con pruebas automáticas, a mano en la CLI y una vez con Claude real (dividir una tarea inventada); Opus, solo con Claude simulado.

### Tarea 10: Flujo de trabajo — `feature/agente-flujo-de-trabajo`

- [x] Por frases, de un pedido de código hasta el push: «en <proyecto>, <pedido>», ver y aprobar los cambios, y Kairo ofrece pruebas, commit y push. Cada paso espera el «sí» y conserva sus aprobaciones y claves. Uno a la vez, y Opus solo con permiso. Solo en la terminal.

«en mi tienda, cambia el título» anota la misma orden que `/pedir` si «mi tienda» es una carpeta aprobada en este equipo; si no, la línea se atiende como siempre. Estas frases admiten «Kairo», «oye Kairo» y «por favor» delante. Cuando la orden espera aprobación, Kairo muestra lo mismo que `/aprobar`. Con los cambios aplicados ofrece las pruebas (`npm test` si el proyecto tiene ese guion, o «corre <comando>»), el commit (con un mensaje sacado del pedido, o «mensaje: <texto>») y el push, que van por `/ejecutar`, `/commit` y `/push`: un «sí» prepara y otro aprueba. Ante un fallo, un rechazo o un resultado incierto se detiene y dice por qué; nunca reintenta solo. Solo «sí» y «no» contestan sus preguntas: otra línea se atiende como una orden normal y el flujo espera. «cómo va el trabajo», «sigue con el trabajo» y «deja el trabajo» lo consultan, lo retoman y lo cierran; se guarda en este equipo y continúa al volver a entrar. Claude usa Sonnet; Opus, solo para una preparación: si la frase termina en «con Opus», o si Claude falló por un error y se acepta intentarlo.

Límites: solo en la CLI, no en el teléfono ni con `--ahora` o `--sin-trabajo`, y hay que haber entrado. La frase necesita coma o dos puntos, y un pedido que termina en «?» no cuenta. Los avisos y preguntas salen en el tic siguiente (hasta 30 s) y solo si no hay otra pregunta. El commit sigue las reglas de `/commit`: puede incluir cambios que ya estaban sin guardar (se ven antes de aprobar). Dejar el trabajo no deshace nada. Si la orden del paso ya no aparece en la nube (solo se ven las 10 últimas terminadas), el flujo se cierra. Si una orden pedida con Opus se reintenta por el límite de uso, ese reintento va con Sonnet. La app Android responde que solo va en la terminal a las tres frases y a «en <algo>, <texto>» sin fecha ni artículo o número tras «en»; para guardarlo como tarea, «anota …». Probado con pruebas automáticas y una prueba completa (`tests/e2e/flow.e2e.mjs`): la app de la CLI dentro de la prueba, con el Supabase local, el ejecutor, git y npm reales, un remoto local y Claude simulado, hasta el commit en el remoto, con un guion de pruebas que falla, cerrando y reabriendo a mitad y con «con Opus». Falta probarlo a mano en la terminal, con Claude real, contra GitHub y la nube, y en un teléfono.

## Fase 3: Rutinas y memoria

### Tarea 11: Clima y noticias — `feature/resumen-clima-y-noticias`

- [x] El primer saludo completo del día trae el clima de hoy y hasta 5 noticias.

`/iniciar-dia` añade al final del resumen el clima de la ciudad configurada (Open-Meteo, sin clave) y las noticias de las últimas 48 h de La Hora (Guatemala), Xataka y Genbeta (tecnología e IA), leídas por RSS. Claude (Haiku, sin herramientas, máximo 30 s) elige y resume los titulares; la fuente la pone Kairo. Sin Claude, o si falla, salen tal cual, alternando fuentes. `/clima` muestra el clima, `/clima ciudad <nombre>` y `/clima elegir <n>` lo configuran y `/clima quitar` lo olvida; la ciudad queda solo en este equipo, con las coordenadas a dos decimales. Las peticiones son GET, sin redirecciones ni datos del usuario aparte de lo que se busca y las coordenadas, con 10 s de plazo y 2 MB como máximo; cada fuente falla por separado con un aviso.

Límites: solo en la CLI. Con `--ahora` no sale a la red y en el teléfono no llama a Claude. Las fuentes están fijas en el código y el pronóstico usa la hora de Guatemala. Solo se manda a Claude el titular, así que el resumen no dice más que él. Donde no se ha dado el saludo completo porque el día es de otro equipo, cada `/iniciar-dia` vuelve a leer las fuentes sin mostrarlas. Probado con pruebas automáticas y una vez en la PC contra los tres RSS, Open-Meteo («Antigua Guatemala») y Claude real, también en la CLI: `/clima` con una y con varias coincidencias, el saludo completo, el segundo sin noticias y `--ahora` sin red. Los fallos de red, el tope de tamaño y el plazo, solo simulados.

### Tarea 12: Rutinas por frase — `feature/rutinas-por-frase`

- [x] Una frase lanza una rutina, fija o propia.

«Buenos días», «buenas noches», «mis prioridades», «mis sugerencias» y «qué clima hace» hacen lo mismo que su comando. «cuando diga modo estudio: empiezo leer, qué sigue» crea una rutina propia tras confirmar; los pasos se separan por «;» o, si no hay, por comas y «luego». Al decir su nombre se ejecutan en orden, cada uno marcado con `▸`; si un paso pregunta algo, la rutina espera la respuesta, y con otra orden o «deja la rutina» se deja. Los pasos salen de una lista cerrada que se comprueba al crear y otra vez antes de ejecutar: frases cotidianas de Kairo y algunos comandos de consulta y del día. Nunca trabajo en proyectos, commit, push, ejecutar, aprobar, permisos ni otra rutina. `mis rutinas` o `/rutinas` las lista, y «borra la rutina …» o `/rutinas quitar <n>` las borra.

Límites: 20 rutinas, 10 pasos y 500 caracteres por definición. Quedan solo en este equipo, sin sincronizar; la rutina a medias no sobrevive al cerrar Kairo. Ejecutarlas y gestionarlas solo va en la CLI: el teléfono responde que eso es de la computadora. Probado con pruebas automáticas y una vez en la PC con la CLI y `--ahora`, sin nube, red ni Claude: crear, ejecutar con una pregunta intermedia, listar y borrar. No se probó en el teléfono.

### Tarea 13: Memoria con Boost IA — `feature/conexion-boost-ia`

- [x] Consultar y guardar en la memoria de Obsidian por el servidor local de Boost IA Atlas (`http://localhost:5190`).

«qué sé de <tema>», «qué sé sobre <tema>» y «busca en mis notas <tema>» leen las notas publicadas, eligen hasta 8 con una búsqueda propia (título, encabezados, etiquetas y contenido) y Claude Sonnet, sin herramientas, responde solo con ellas. Se muestran las notas usadas y la fecha de los datos; si Claude falla, solo la lista. «guarda en mi memoria: <texto>» (o con coma) enseña el texto y el destino y solo guarda con «sí»; si el destino cambió, no guarda. Con la app cerrada lo avisa.

Límites: solo en la CLI de la computadora; el teléfono y `--ahora` lo dicen sin usar la red, y no son pasos de rutina. Hasta 5.000 caracteres por captura. Lo que parece una contraseña, clave o token no se guarda, pero el filtro solo reconoce las formas habituales: hay que leer el texto antes del «sí». Si el envío falla a medias, no se reintenta: hay que revisar la Bandeja. La búsqueda es por palabras, no por significado, y a la respuesta de Claude se le quitan las direcciones web. Las notas elegidas se envían a Claude; no se sincronizan ni se guardan en Kairo. Probado con pruebas automáticas (Boost IA y Claude simulados) y en la PC con la app abierta y Claude real: una consulta, un guardado rechazado con «no», uno parado por llevar un token y uno aceptado. En Windows, Boost IA escuchaba solo en `::1`: por eso se usa `localhost`. No se probó en la Mac.

## Fase 4: Protección del trabajo

### Tarea 14: Pruebas en Windows — `feature/pruebas-windows-y-mac`

- [x] GitHub corre las pruebas y la compilación en Windows en cada PR.
- [x] Primera ejecución en verde en Windows (PR 38).

El repositorio es privado y los minutos gratuitos son limitados: uno de Windows cuenta como dos. Por eso Windows no se repite al fusionar. Lint y tipos se revisan solo en Linux.

Límites: las pruebas con OpenBoard real se omiten en GitHub, así que esto no sustituye probar el puente a mano. En Windows, una prueba de `claude/work.test.ts` falla si la carpeta temporal es muy profunda (falló con 89 caracteres y pasó con 43), por el largo de las rutas.

## Fase 5: Refactor a orientado a objetos — `refactor/orientado-a-objetos`

Reorganiza el código sin cambiar lo que hace, una pieza por commit. Después de cada una pasan lint, tipos, compilación y las mismas pruebas.

### Tarea 15: Contratos

- [x] Punto de partida en verde: 2292 pruebas pasan y 21 se omiten.
- [x] `TaskBoard` (el tablero que necesita el puente), `OpenboardClient`, `BoardBridge`, `N8nClient`, `Notifier`, `History` y `LocalState` son interfaces escritas; algunas antes solo se deducían de la función que las crea. `Store`, `Remote`, `OrderQueue`, `Outbox` y `SecretStore` ya lo eran.

Límite: las 21 pruebas omitidas incluyen las del OpenBoard real, que no se corrieron.

### Tarea 16: Adaptadores como clases — `refactor/adaptadores-como-clases`

- [x] `SqliteStore`, `SupabaseRemote`, `OpenboardClient`, `MacNotifier` y `WindowsNotifier` son clases y se crean con `new`; ya no existen sus funciones `create…`. Los dos avisos comparten la clase base `ProcessNotifier`.
- [x] La bandeja de órdenes sin enviar tiene su propia clase, `SqliteOutbox`.
- [x] Las mismas pruebas que antes: 2292 pasan y 21 se omiten.

Ojo: los métodos de una clase no se pueden pasar sueltos (`store.list`), porque pierden `this`; hay que llamarlos desde el objeto.

Límite: no se corrieron las pruebas con el OpenBoard real ni las de punta a punta con Supabase.

### Tareas siguientes

- [ ] Tarea 17: servicios como clases (`TaskService`, `SyncService`, `ReminderService`, `PlannerService`).
- [ ] Tarea 18: dividir `app.ts`, una clase por comando con la interfaz `Command`.
- [ ] Tarea 19: crear y conectar todo en un solo lugar al arrancar.

## En pausa

| Qué | Qué espera |
|---|---|
| OpenBoard en Windows | Que el puente esté probado en la Mac |
| Kairo sin Terminal y sesión en el Llavero | La Mac |
| Pruebas en Mac desde GitHub (cada minuto cuenta como diez) | Que se retome la Mac; por ahora solo Windows |
| Avisos en el celular y pruebas de la app | Supabase y Firebase |
| Calendario y correos reales | Cuenta de Google conectada |
