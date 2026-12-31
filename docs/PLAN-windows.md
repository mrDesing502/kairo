# Kairo · Plan para Windows

> **Para quien ejecute el plan:** una tarea a la vez. Al terminarla, marcarla `[x]`, avisar y esperar la aprobación del usuario antes del commit, el PR y la siguiente.

Fecha: 2026-12-31 · Plan activo. Reúne lo que se puede construir y probar completo en Windows, sin la Mac ni Supabase en la nube. Lo demás de [PLAN-openboard.md](PLAN-openboard.md) y [PLAN-backend.md](PLAN-backend.md) queda en pausa.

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

- [ ] Sesión, permisos de Supabase (con la base local), aprobaciones, rutas y n8n.

## Fase 2: Planificador y agentes propios

- [ ] Planificador: preguntas al crear, jornada, propuesta de Claude, reparto en bloques, reajuste y registro del tiempo real.
- [ ] Agentes Planificador y Flujo de trabajo, llamados sin comandos. Kairo los dirige con reglas fijas, uno a la vez, y Opus solo con permiso.

## Fase 3: Rutinas y memoria

- [ ] Rutinas por frase y resumen de la mañana con clima y noticias.
- [ ] Conexión con Boost IA por su servidor local.

## En pausa

| Qué | Qué espera |
|---|---|
| OpenBoard en Windows | Que el puente esté probado en la Mac |
| Kairo sin Terminal y sesión en el Llavero | La Mac |
| Avisos en el celular y pruebas de la app | Supabase y Firebase |
| Calendario y correos reales | Cuenta de Google conectada |
