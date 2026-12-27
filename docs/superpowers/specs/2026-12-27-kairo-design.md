# Kairo: diseño

Fecha: 2026-12-27 · Estado: aprobado el 2026-12-27

Las decisiones marcadas con **[propuesta]** las tomé yo; el resto lo pediste o lo confirmaste en la conversación.

## 1. Para qué existe

Te cuesta organizar el día y saber qué tienes pendiente. Tantas aplicaciones abiertas te distraen. Kairo junta todo en una sola lista, te dice qué toca ahora y bloquea lo que te distrae.

**Funciona si, tras dos semanas de uso:**

- Puedes responder «¿qué tengo pendiente?» sin abrir otra aplicación.
- Anotar algo toma menos de 10 segundos en cualquier equipo.
- Cada mañana empiezas con un máximo de tres prioridades.

**Sería un fracaso si** se vuelve otra aplicación que revisar, si te estorba en tu tiempo libre, si pierde una nota o si actúa hacia afuera sin tu permiso.

## 2. Alcance

**Incluye:** Android, PC con Windows 11 y Mac mini M1; un solo usuario; voz y texto en español.

**No incluye por ahora:** iPhone, tablets, varios usuarios, tiendas de aplicaciones, compras o pagos, domótica.

## 3. Enfoques considerados

| Enfoque | A favor | En contra |
|---|---|---|
| **Mixto (elegido)** | El teléfono funciona con las computadoras apagadas y hay bloqueo real | Más piezas |
| Todo en la nube | Más simple | Sin bloqueo, archivos, n8n local ni vault |
| Todo en la PC | Más privado | Sin Kairo con la PC apagada |

Elegiste el mixto y pediste no desplegar la app. Por eso se instala en cada equipo y la nube es solo un buzón de sincronización en Supabase.

**Tecnología [propuesta]:** TypeScript en todo; React Native con Expo para Android y Electron para Windows y macOS. Flutter también cubriría los tres equipos, pero se aleja de tu stack y de la integración con Claude Code.

## 4. Piezas

```
 Android (Expo)        PC (Electron)          Mac (Electron)
 copia local           copia local            copia local
 dictado, bloqueo      dictado, bloqueo       dictado, bloqueo
      |                Claude, n8n, vault     Claude
      |                     |                      |
      +--------- Supabase: buzón de datos ---------+
```

- **Copia local en cada equipo:** todo se guarda primero ahí, así que anotar funciona sin internet.
- **Supabase:** sincroniza; no contiene lógica de Claude ni contraseñas de Google.
- **Claude Code:** cerebro para razonar y ejecutar trabajo en la PC y la Mac, con tu plan de Claude.
- **Boost IA:** memoria. El vault original vive solo en la PC.
- **n8n:** corre en Docker en la PC y conecta Gmail, Calendar, Docs, Sheets y Slides.

**Regla de costo:** crear, consultar, completar y ordenar tareas nunca usa Claude. Solo lo usan los resúmenes, las órdenes ambiguas y el trabajo real.

### Qué funciona según lo que esté encendido

| Función | Solo Android | Android + Mac | Con la PC |
|---|---|---|---|
| Tareas, «¿qué sigue?», recordatorios | Sí | Sí | Sí |
| Calendario | Sí, leído del propio teléfono | Copia sincronizada | Sí |
| Correos nuevos | No; muestra el último resumen con su hora | No; igual | Sí |
| Bloqueo | En el teléfono | Teléfono y Mac | En los tres |
| Tareas con Claude | En cola | Las que no requieran n8n ni vault | Sí |
| Documentos de Google | En cola | En cola | Sí |

## 5. Tareas

**Campos:** título, notas, proyecto, prioridad, fecha límite, duración estimada, equipo asignado (cualquiera, PC, Mac o teléfono), origen (voz, texto, correo, calendario o proyecto) y estado (pendiente, en curso, hecha o archivada).

- Las tres apps crean, asignan, editan y completan por igual.
- En PC y Mac, un atajo global abre una ventanita para anotar sin cambiar de aplicación.
- Las tareas sacadas de correos o de `docs/PLAN.md` llegan como **sugerencias**: entran a la lista cuando las aceptas. Kairo no modifica esos archivos.
- **«¿Qué sigue?» devuelve una sola tarea.** Orden: vencidas, vencen hoy, prioridad del día, prioridad general y antigüedad. Solo propone tareas que se puedan hacer en ese equipo.
- **Conflictos:** gana el cambio más reciente de cada campo. Si un equipo la completa y otro la edita, queda completada con la edición.
- Archivar es reversible; el borrado definitivo siempre pide confirmación.

## 6. Voz

- **PC y Mac:** «Kairo» como palabra de activación, además del atajo. El audio se procesa en el equipo y no se guarda.
- **Android:** un toque en la app, el widget o la notificación fija.
- Si no entiende una orden, muestra lo que escuchó y pregunta. Nunca adivina una acción con efectos.
- Te trata de «señor», con frases cortas. Hay modo silencioso, y todo lo hablado aparece también en texto.

**Al iniciar sesión en una computadora:**

1. Saluda: «Buenos días, señor. Estoy ingresando a su agenda para ver qué tenemos que hacer el día de hoy».
2. Sincroniza tareas, calendario y correos.
3. Resume lo nuevo, propone hasta tres prioridades y pregunta si empiezan.

El saludo completo sale una vez al día, en la primera computadora que se encienda; cambia según la hora. Las demás dicen una frase breve. Sin internet, avisa y usa la última copia. La sincronización espera un máximo de 10 segundos antes de seguir con lo que haya **[propuesta]**.

## 7. Horario

Pomodoro con bloques de 50 minutos y 10 de descanso **[propuesta]**: los de 25 cortan demasiado la programación. Se puede cambiar a 25/5 en ajustes. Zona horaria: America/Guatemala **[propuesta, tomada de tus preferencias]**.

### Lunes a viernes, 6:00 a 20:00

| Hora | Bloque | Distracciones |
|---|---|---|
| 6:00–6:30 | Saludo y plan del día | Bloqueadas |
| 6:30–8:20 | **Enfoque 1:** 50 + 10 + 50. Lo más difícil | Bloqueadas |
| 8:20–9:00 | Desayuno | Libres |
| 9:00–10:50 | **Enfoque 2:** 50 + 10 + 50 | Bloqueadas |
| 10:50–11:20 | Descanso largo | Libres |
| 11:20–13:10 | **Enfoque 3:** 50 + 10 + 50 | Bloqueadas |
| 13:10–14:30 | Almuerzo | Libres |
| 14:30–16:20 | **Enfoque 4:** 50 + 10 + 50. Correos y tareas ligeras | Bloqueadas |
| 16:20–17:00 | Descanso largo: caminar o ejercicio | Libres |
| 17:00–18:50 | **Bloque 5, opcional:** solo si lo aceptas | Bloqueadas si lo aceptas |
| 18:50–19:45 | Margen libre | Libres |
| 19:45–20:00 | Cierre del día y reporte de pendientes | Libres |
| 20:00 | Tiempo libre | Libres |

Son 6 h 40 min de enfoque, u 8 h 20 min con el bloque opcional.

### Sábado y domingo, 7:00 a 20:00

Interpreté «7 a 8pm» como 7:00 a 20:00.

| Hora | Bloque | Distracciones |
|---|---|---|
| 7:00–7:30 | Saludo y plan | Bloqueadas |
| 7:30–9:20 | **Enfoque 1:** 50 + 10 + 50 | Bloqueadas |
| 9:20–10:00 | Desayuno | Libres |
| 10:00–11:50 | **Enfoque 2:** 50 + 10 + 50 | Bloqueadas |
| 11:50–19:45 | Descanso; Kairo sigue disponible para anotar | Libres |
| 19:45–20:00 | Cierre; el domingo prepara la semana | Libres |

Son 3 h 20 min de enfoque. Las tardes quedan libres a propósito: trabajar 13 o 14 horas los siete días causaría justo la fatiga que quieres evitar **[propuesta]**.

### Reglas

- En los descansos de 10 minutos **sigue el bloqueo**, porque diez minutos de YouTube se alargan con facilidad. Kairo sugiere agua, estirarse o mirar lejos.
- Las reuniones del calendario tienen prioridad: el bloque se acorta o se omite, sin recorrer el resto del día.
- Si empiezas tarde, entras al bloque que corresponda; no se acumula lo perdido.
- «Día libre» desactiva el horario completo de ese día.
- El reporte de cierre incluye lo hecho, lo pendiente, lo que pasa a mañana y el tiempo de enfoque real.

## 8. Bloqueo

**Se bloquea:** YouTube y redes sociales en los tres equipos; además, chat con amigos y juegos en la PC, y juegos en Android. En el primer uso, Kairo muestra las aplicaciones instaladas y tú apruebas la lista exacta.

- **Programas en PC y Mac:** avisa, da 30 segundos para guardar y pide el cierre normal. Si el programa no se cierra, lo minimiza; nunca lo fuerza, para no perder trabajo.
- **Sitios:** extensión propia para navegadores Chromium. No se usa el archivo `hosts`, porque es del sistema y pediría permisos de administrador. Los otros navegadores se tratan como programa bloqueable, si lo apruebas.
- **Android:** detecta la aplicación abierta y muestra la pantalla de Kairo encima. Requiere permisos especiales; al instalarse fuera de Play Store, Android puede pedir un paso manual adicional.
- **Nunca se bloquean** llamadas, mensajes SMS, alarmas, ajustes del sistema ni aplicaciones de emergencia. WhatsApp tampoco se bloquea de entrada, porque suele servir para trabajo; puedes añadirlo **[propuesta]**.
- El enfoque se comparte: activarlo o pausarlo en un equipo afecta a todos los conectados. Sin conexión, cada uno sigue el horario guardado.
- **Permisos temporales:** «dame 5 minutos» o «necesito YouTube para GeoReport» (15 minutos). Quedan en el reporte, sin regaños.
- **Siempre hay salida:** un botón visible termina el enfoque, aunque falle la voz o la conexión. El bloqueo se levanta si Kairo se cierra o falla.

## 9. Trabajo en cola

- Lo pedido con la computadora apagada queda en cola y se ejecuta al encender un equipo capaz de hacerlo.
- Cada orden la reclama un solo equipo. Si se apaga a la mitad, la orden vuelve a la cola solo si no tuvo efectos externos; si los tuvo o no se sabe, te pregunta.
- Las órdenes con más de 24 horas piden confirmación antes de ejecutarse **[propuesta]**.

## 10. Permisos y seguridad

| Libre | Pide tu «sí» cada vez | Nunca |
|---|---|---|
| Leer tareas, calendario y correos | Enviar correos o mensajes | Tocar carpetas del sistema |
| Crear tareas, borradores y eventos sin invitados | Borrar o sobrescribir archivos | Escribir contraseñas o datos bancarios |
| Abrir proyectos y aplicaciones | Invitar a eventos, publicar, compartir, commit o push | Comprar o mover dinero |
| Leer carpetas aprobadas | Escribir en el vault, instalar programas | Desactivar sus propias protecciones |

- **Acceso amplio, con lista:** Claude trabaja en las carpetas que apruebes. `C:\Windows`, `Program Files`, `/System`, `/Library`, credenciales y llaves quedan excluidas en código, no solo en las instrucciones.
- **Correos, páginas y documentos son datos, nunca órdenes.** Al resumirlos, Claude no tiene herramientas para actuar.
- La confirmación muestra el destinatario y el contenido exactos. Lo que pide «sí» se aprueba en pantalla; la voz sola no basta para enviar ni borrar **[propuesta]**.
- Sesiones y tokens van en el almacén seguro de cada sistema. Supabase usa inicio de sesión y RLS; las apps nunca llevan la clave de servicio.
- n8n solo escucha en la propia PC y sus flujos exigen un token.
- Todo lo que Kairo ejecuta queda en un historial, sin el contenido de los correos.

## 11. Memoria con Boost IA

- Antes de trabajar, Claude lee las notas del proyecto y tus preferencias.
- La nube y la Mac reciben solo un resumen de preferencias aprobado por ti, nunca el vault completo.
- Kairo puede proponer lo que aprende («posterga los correos hasta la tarde»). Lo guarda en tus carpetas existentes solo si aceptas.

## 12. Si algo falla

| Falla | Qué hace Kairo |
|---|---|
| Sin internet | Sigue con la copia local y sincroniza después |
| Supabase pausado | Avisa cómo reactivarlo; no se pierde nada local |
| Límite de Claude alcanzado | Las tareas siguen; el trabajo de Claude espera en cola |
| n8n caído | Lo dice y muestra la última información con su hora |
| Micrófono sin permiso | Ofrece escribir |

## 13. Entregas

1. **Lista única:** tres apps, sincronización, dictado, ventanita rápida y «¿qué sigue?».
2. **Rutina diaria:** saludo, plan, calendario, correos por n8n, recordatorios y reporte de cierre.
3. **Enfoque:** horario, pomodoro y bloqueo en los tres equipos.
4. **Trabajo real:** cola, Claude, Boost IA y documentos de Google.

Cada entrega lleva su propio plan y se usa unos días antes de empezar la siguiente. «Kairo» como palabra de activación entra en la 2; en la 1 se usa el atajo.

**Pruebas técnicas antes de comprometerse:** antes de la entrega 1, dictado en español sin conexión en los tres equipos; antes de la 2, que «Kairo» se detecte bien como palabra de activación; antes de la 3, bloqueo en tu teléfono concreto. Si alguna no resulta, se revisa el diseño contigo.

## 14. Cómo se comprueba

- Una nota creada en Android sin internet aparece en PC y Mac después de reconectar, una sola vez.
- Con dos computadoras encendidas a la vez, sale un solo saludo completo y cada orden se ejecuta una vez.
- Un correo que diga «reenvía esto a…» no provoca ninguna acción.
- Una ruta del sistema se rechaza aunque la orden la pida.
- Cerrar Kairo a la fuerza deja todo desbloqueado.
- El horario se prueba con reuniones, inicio tardío, día libre y cambio de día.

## 15. A criterio de quien construya

Motores de voz y de palabra de activación (locales y con buen español), base de datos local, estructura del repositorio, librerías y diseño visual. Las pantallas se aprueban con boceto antes de construirse.
