import { describe, expect, it } from 'vitest'
import { parseCommand, type Command } from './command.js'

// Domingo 2026-12-27, 10:00 en Guatemala.
const NOW = new Date('2026-12-27T16:00:00.000Z')

type Draft = Extract<Command, { kind: 'crear' }>['draft']
const crear = (title: string, extra: Partial<Draft> = {}): Command => ({
  kind: 'crear',
  draft: { title, dueOn: null, dueTime: null, ...extra },
})
const enfoque = (action: Extract<Command, { kind: 'enfoque' }>['action']): Command => ({ kind: 'enfoque', action })
const permiso = (minutes: number, target: string | null = null, reason = ''): Command => ({
  kind: 'permiso',
  target,
  minutes,
  reason,
})
const desconocido = (text: string): Command => ({ kind: 'desconocido', text })

const check = (cases: [string, Command][]) =>
  it.each(cases)('%s', (text, expected) => {
    expect(parseCommand(text, NOW)).toEqual(expected)
  })

describe('tabla del plan', () => {
  check([
    ['Anota pagar el hosting mañana', crear('pagar el hosting', { dueOn: '2026-12-28' })],
    ['Recuérdame llamar a Carlos el viernes a las tres', crear('llamar a Carlos', { dueOn: '2027-01-01', dueTime: '15:00' })],
    ['Para la Mac, revisar el diseño de Gestia', crear('revisar el diseño de Gestia', { assignee: 'mac' })],
    ['Urgente, responder el correo del cliente', crear('responder el correo del cliente', { priority: 1 })],
    ['Anota comprar café pasado mañana', crear('comprar café', { dueOn: '2026-12-29' })],
    ['Anota correr mañana por la mañana', crear('correr', { dueOn: '2026-12-28' })],
    ['Anota preparar el plan de la mañana', crear('preparar el plan de la mañana')],
    ['¿Qué sigue?', { kind: 'siguiente' }],
    ['que sigue', { kind: 'siguiente' }],
    ['¿Qué tengo para hoy?', { kind: 'listar', scope: 'hoy' }],
    ['Terminé pagar el hosting', { kind: 'completar', query: 'pagar el hosting' }],
    ['pagar la luz', desconocido('pagar la luz')],
    ['Dame 5 minutos', permiso(5)],
    ['Necesito YouTube para GeoReport', permiso(15, 'youtube', 'GeoReport')],
    ['Termina el enfoque', enfoque('terminar')],
    ['Hoy es día libre', enfoque('dia_libre')],
  ])
})

describe('frases de dictado del plan', () => {
  check([
    ['Para el teléfono, subir las fotos el lunes', crear('subir las fotos', { assignee: 'telefono', dueOn: '2026-12-28' })],
    ['Anota arreglar el login de GeoReport', crear('arreglar el login de GeoReport')],
  ])
})

describe('dictado sin tildes, sin signos y con mayúsculas o puntuación', () => {
  check([
    ['anota pagar el hosting manana', crear('pagar el hosting', { dueOn: '2026-12-28' })],
    ['ANOTA PAGAR EL HOSTING MAÑANA.', crear('PAGAR EL HOSTING', { dueOn: '2026-12-28' })],
    ['Anota, pagar el hosting mañana!', crear('pagar el hosting', { dueOn: '2026-12-28' })],
    ['recuerdame llamar a carlos el viernes a las 3.', crear('llamar a carlos', { dueOn: '2027-01-01', dueTime: '15:00' })],
    ['Kairo, recuérdame que llame a Ana mañana', crear('llame a Ana', { dueOn: '2026-12-28' })],
    ['para la mac revisar el diseño de Gestia', crear('revisar el diseño de Gestia', { assignee: 'mac' })],
    ['urgente responder el correo del cliente.', crear('responder el correo del cliente', { priority: 1 })],
    ['anota comprar cafe pasado manana', crear('comprar cafe', { dueOn: '2026-12-29' })],
    ['QUE SIGUE.', { kind: 'siguiente' }],
    ['que tengo para hoy', { kind: 'listar', scope: 'hoy' }],
    ['Muestra todas mis tareas.', { kind: 'listar', scope: 'todas' }],
    ['termine pagar el hosting.', { kind: 'completar', query: 'pagar el hosting' }],
    ['Ya terminé con el informe', { kind: 'completar', query: 'el informe' }],
    ['dame cinco minutos.', permiso(5)],
    ['necesito youtube para GeoReport.', permiso(15, 'youtube', 'GeoReport')],
    ['termina el enfoque.', enfoque('terminar')],
    ['Pausa el enfoque', enfoque('pausar')],
    ['reanuda el enfoque', enfoque('reanudar')],
    ['hoy es dia libre', enfoque('dia_libre')],
  ])
})

describe('fechas y horas', () => {
  check([
    ['Anota llamar a las 8', crear('llamar', { dueOn: '2026-12-28', dueTime: '08:00' })],
    ['Anota llamar a las 11', crear('llamar', { dueOn: '2026-12-27', dueTime: '11:00' })],
    ['Anota llamar a las 12', crear('llamar', { dueOn: '2026-12-27', dueTime: '12:00' })],
    ['Anota llamar a las 6', crear('llamar', { dueOn: '2026-12-27', dueTime: '18:00' })],
    ['Anota llamar a las 10', crear('llamar', { dueOn: '2026-12-28', dueTime: '10:00' })],
    ['Anota llamar a la una', crear('llamar', { dueOn: '2026-12-27', dueTime: '13:00' })],
    ['Anota llamar mañana a las 3 de la mañana', crear('llamar', { dueOn: '2026-12-28', dueTime: '03:00' })],
    ['Anota llamar a las siete de la noche', crear('llamar', { dueOn: '2026-12-27', dueTime: '19:00' })],
    ['Anota llamar mañana a las tres y media', crear('llamar', { dueOn: '2026-12-28', dueTime: '15:30' })],
    ['Anota llamar a las 3:00 p.m.', crear('llamar', { dueOn: '2026-12-27', dueTime: '15:00' })],
    ['Anota llamar a las 9:30 el lunes', crear('llamar', { dueOn: '2026-12-28', dueTime: '09:30' })],
    ['Anota llamar mañana por la noche a las 8', crear('llamar', { dueOn: '2026-12-28', dueTime: '20:00' })],
    ['Anota llamar el domingo a las 8', crear('llamar', { dueOn: '2027-01-03', dueTime: '08:00' })],
    ['Anota llamar hoy', crear('llamar', { dueOn: '2026-12-27' })],
    ['Anota pagar el 5 de enero', crear('pagar', { dueOn: '2027-01-05' })],
    ['Anota pagar para el viernes', crear('pagar', { dueOn: '2027-01-01' })],
    ['Recuérdame mañana llamar a Ana', crear('llamar a Ana', { dueOn: '2026-12-28' })],
    ['Recuérdame el viernes, llamar a Ana', crear('llamar a Ana', { dueOn: '2027-01-01' })],
  ])
})

describe('el título no se daña', () => {
  // Una fecha solo se quita al final (o al principio, ante un verbo) y nunca si completa a un nombre («del lunes»).
  check([
    ['Anota revisar la reunión del lunes con Ana', crear('revisar la reunión del lunes con Ana')],
    ['Anota revisar la reunión del lunes', crear('revisar la reunión del lunes')],
    ['Anota revisar la reunión del lunes a las 3', crear('revisar la reunión del lunes a las 3')],
    ['Anota preparar el plan de la mañana a las 8', crear('preparar el plan de la mañana a las 8')],
    ['Anota revisar las notas de ayer y de hoy', crear('revisar las notas de ayer y de hoy')],
    ['Anota correr por la mañana', crear('correr por la mañana')],
    ['Anota pagar el 30 de febrero', crear('pagar el 30 de febrero')],
    ['Anota llamar a las 25:00', crear('llamar a las 25:00')],
    ['Anota llevar a las 3 niñas', crear('llevar a las 3 niñas')],
    ['Anota comprar cable para la Mac', crear('comprar cable para la Mac')],
    ['Anota dame 5 minutos', crear('dame 5 minutos')],
    ['Anota terminé el informe', crear('terminé el informe')],
    ['Anota qué sigue', crear('qué sigue')],
  ])
})

describe('permisos', () => {
  check([
    ['Necesito YouTube', permiso(15, 'youtube')],
    ['Dame 10 minutos de YouTube', permiso(10, 'youtube')],
    ['Necesito Instagram 20 minutos para publicar', permiso(20, 'instagram', 'publicar')],
    ['Dame un minuto', permiso(1)],
    ['Dame media hora', permiso(30)],
    ['Dame 90 minutos', permiso(60)],
    ['Dame 0 minutos', desconocido('Dame 0 minutos')],
  ])
})

describe('ante la duda, desconocido', () => {
  it.each([
    '',
    'Anota',
    'Anota mañana',
    'Urgente',
    'Para la Mac',
    '¿Terminé pagar el hosting?',
    'no terminé el informe',
    'terminar el informe',
    'completa el formulario',
    'necesito leche para el café',
    'necesito 30 minutos para terminar el informe',
    'dame 5 minutos de tu tiempo',
    '¿Hoy es día libre?',
    'mañana es día libre',
    `Anota ${'a'.repeat(201)}`,
  ])('«%s»', (text) => {
    expect(parseCommand(text, NOW)).toEqual(desconocido(text))
  })
})

describe('zona de Guatemala', () => {
  it('a las 23:30, «mañana» es el día siguiente de Guatemala, no el de UTC', () => {
    const late = new Date('2026-12-28T05:30:00.000Z')
    expect(parseCommand('Anota pagar mañana', late)).toEqual(crear('pagar', { dueOn: '2026-12-28' }))
    expect(parseCommand('Anota pagar el lunes', late)).toEqual(crear('pagar', { dueOn: '2026-12-28' }))
    expect(parseCommand('Anota pagar a las 8', late)).toEqual(crear('pagar', { dueOn: '2026-12-28', dueTime: '08:00' }))
  })
})

const sinFecha = (title: string) => [`Anota ${title}`, crear(title)] as [string, Command]
const completar = (query: string): Command => ({ kind: 'completar', query })
const el = (title: string, dueOn: string, dueTime: string | null = null) => crear(title, { dueOn, dueTime })

describe('revisión: fecha en un extremo y hora en el otro', () => {
  check([
    ['Recuérdame mañana llamar a Ana a las 3', el('llamar a Ana', '2026-12-28', '15:00')],
    ['Anota el viernes llamar a Carlos a las 3', el('llamar a Carlos', '2027-01-01', '15:00')],
    ['Recuérdame llamar mañana a Carlos a las 3', crear('llamar mañana a Carlos a las 3')],
    sinFecha('revisar la reunión del lunes con Ana a las 3'),
    sinFecha('llamar mañana a Ana el viernes'),
    ['Anota mañana llamar a Ana el viernes', crear('mañana llamar a Ana el viernes')],
    ['Anota revisar lo del lunes el viernes', el('revisar lo del lunes', '2027-01-01')],
    ['Anota a las 3 llamar a Ana mañana', el('llamar a Ana', '2026-12-28', '15:00')],
    ['Anota a las 3 llamar a Ana a las 5', crear('a las 3 llamar a Ana a las 5')],
  ])
})

describe('revisión: terminar el enfoque no completa tareas', () => {
  check([
    ['Ya terminé el enfoque', enfoque('terminar')],
    ['terminé el enfoque', enfoque('terminar')],
    ['ya termine con el pomodoro', enfoque('terminar')],
    ['completa la tarea el enfoque', desconocido('completa la tarea el enfoque')],
  ])
})

describe('revisión: el equipo solo con coma, dos puntos, infinitivo o fecha', () => {
  check([
    sinFecha('para la PC nueva comprar memoria'),
    sinFecha('para el celular de mamá un cargador'),
    ['Anota para la PC: comprar memoria', crear('comprar memoria', { assignee: 'pc' })],
    ['Anota para la Mac mañana revisar logs', crear('revisar logs', { assignee: 'mac', dueOn: '2026-12-28' })],
  ])
})

describe('revisión: horas y pasado que no deben adivinarse', () => {
  check([
    sinFecha('llamar esta noche a las 12'),
    sinFecha('llamar mañana por la noche a las 2'),
    ['Anota llamar mañana por la mañana a las 3', el('llamar', '2026-12-28', '03:00')],
    sinFecha('reclamar el cobro que hicieron el lunes'),
    sinFecha('revisar el pago que llegó el viernes'),
    sinFecha('buscar el archivo que envié el lunes'),
    ['Anota comprar café el lunes', el('comprar café', '2026-12-28')],
  ])
})

describe('revisión: formas comunes de dictado', () => {
  check([
    ['Anota llamar a las 3pm', el('llamar', '2026-12-27', '15:00')],
    ['Anota llamar a las 3 p. m.', el('llamar', '2026-12-27', '15:00')],
    ['Anota llamar a las 15 horas', el('llamar', '2026-12-27', '15:00')],
    ['Anota llamar a las 3 y 15', el('llamar', '2026-12-27', '15:15')],
    ['Anota llamar a las 12 del mediodía', el('llamar', '2026-12-27', '12:00')],
    ['Anota pagar en dos días', el('pagar', '2026-12-29')],
    ['Anota pagar en 3 días', el('pagar', '2026-12-30')],
    ['Anota pagar en una semana', el('pagar', '2027-01-03')],
    sinFecha('hacer la tarea en dos horas'),
    ['Anota pagar el 31', el('pagar', '2026-12-31')],
    ['Anota pagar antes del 15', el('pagar', '2027-01-15')],
    sinFecha('pagar el 32'),
    ['Anota pagar el hosting viernes', el('pagar el hosting', '2027-01-01')],
    sinFecha('llamar a Domingo'),
    sinFecha('viajar a Santo Domingo'),
    sinFecha('revisar el informe del viernes'),
    ['Por favor, anota pagar la luz', crear('pagar la luz')],
    ['Anota que pagar la luz', crear('pagar la luz')],
    ['terminé la tarea de pagar el hosting', completar('pagar el hosting')],
    ['ya terminé de pagar la luz', completar('pagar la luz')],
    ['terminé la tarea de matemáticas', completar('la tarea de matemáticas')],
  ])

  it('en febrero, «el 31» es el de marzo', () => {
    const feb = new Date('2027-02-10T16:00:00.000Z')
    expect(parseCommand('Anota pagar el 31', feb)).toEqual(el('pagar', '2027-03-31'))
  })
})

describe('revisión: límite de entrada', () => {
  it('más de 500 caracteres es desconocido; 500 todavía se lee', () => {
    const long = `Anota llamar${' '.repeat(489)}`
    expect(parseCommand(long, NOW)).toEqual(desconocido(long))
    expect(parseCommand(long.slice(0, 500), NOW)).toEqual(crear('llamar'))
  })
})

describe('revisión: bordes hallados al corregir', () => {
  check([
    ['Anota mañana por la tarde llamar a Ana', el('llamar a Ana', '2026-12-28')],
    sinFecha('para la PC Gamer comprar RAM'),
  ])
})

describe('avisos anticipados al crear', () => {
  const carlos = (minutes: number) =>
    crear('llamar a Carlos', { dueOn: '2027-01-01', dueTime: '15:00', remindBefore: minutes })
  const base = 'Recuérdame llamar a Carlos el viernes a las tres'

  check([
    [`${base}, 15 minutos antes`, carlos(15)],
    [`${base} 15 min antes.`, carlos(15)],
    [`${base}, avísame una hora antes`, carlos(60)],
    [`${base} y avísame media hora antes`, carlos(30)],
    [`${base}, recuérdame un cuarto de hora antes`, carlos(15)],
    [`${base} con aviso dos horas antes`, carlos(120)],
    [`${base}, cuarenta y cinco minutos antes`, carlos(45)],
    [`${base}, 24 horas antes`, carlos(1440)],
    ['Urgente llamar a Carlos el viernes a las 3, 5 minutos antes', crear('llamar a Carlos', { dueOn: '2027-01-01', dueTime: '15:00', remindBefore: 5, priority: 1 })],
    // Sin hora no hay de qué avisar antes: todo queda en el título, como siempre.
    ['Anota llegar 10 minutos antes', crear('llegar 10 minutos antes')],
    ['Anota pagar mañana, 15 minutos antes', crear('pagar mañana, 15 minutos antes')],
  ])

  it.each([
    `${base}, 25 horas antes`,
    `${base}, 0 minutos antes`,
    `${base}, treinta y cinco minutos antes`,
    `${base}, 2 horas 30 minutos antes`,
    `${base}, 1,5 horas antes`,
    `${base}, como 15 minutos antes`,
    `${base}, 10 o 15 minutos antes`,
    `${base}, 15 minutos antes de salir`,
  ])('«%s» no adivina un aviso', (text) => {
    const command = parseCommand(text, NOW)
    expect(command.kind).toBe('crear')
    if (command.kind !== 'crear') return
    expect(command.draft).not.toHaveProperty('remindBefore')
    expect(command.draft.title).toMatch(/antes/)
  })
})

describe('avisar antes de una tarea', () => {
  const avisar = (minutes: number, query: string): Command => ({ kind: 'avisar', minutes, query })
  check([
    ['Avísame 15 minutos antes de llamar a Carlos', avisar(15, 'llamar a Carlos')],
    ['avisame una hora antes de la reunión.', avisar(60, 'la reunión')],
    ['Avísame 10 minutos antes del banco', avisar(10, 'banco')],
    ['avísame media hora antes de la tarea de pagar la luz', avisar(30, 'pagar la luz')],
    ['Kairo, avísame 15 minutos antes', avisar(15, '')],
  ])

  it.each(['¿Avísame 15 minutos antes?', 'avísame antes de salir', 'avísame 2000 minutos antes de salir', 'avísame 15 minutos después'])(
    '«%s» es desconocido',
    (text) => expect(parseCommand(text, NOW)).toEqual(desconocido(text)),
  )
})

describe('posponer', () => {
  type Delay = Extract<Command, { kind: 'posponer' }>['delay']
  const posponer = (delay: Delay, query = '', bare = false): Command => ({ kind: 'posponer', delay, query, bare })
  const diez = { minutes: 10 }

  check([
    ['en 10 minutos', posponer(diez, '', true)],
    ['En diez minutos.', posponer(diez, '', true)],
    ['mañana', posponer('manana', '', true)],
    ['en dos horas', posponer({ minutes: 120 }, '', true)],
    ['Recuérdamelo en 10 minutos', posponer(diez)],
    ['recuérdamelo mañana', posponer('manana')],
    ['Recuérdame en 10 minutos', posponer(diez)],
    ['Recuérdame mañana', posponer('manana')],
    ['Kairo, recuérdame mañana, por favor', posponer('manana')],
    ['pospón 10 minutos', posponer(diez)],
    ['posponlo en media hora', posponer({ minutes: 30 })],
    ['posponla mañana', posponer('manana')],
    ['aplázalo para mañana', posponer('manana')],
    ['pospón pagar la luz 10 minutos', posponer(diez, 'pagar la luz')],
    ['Posponer la reunión hasta mañana', posponer('manana', 'la reunión')],
    ['aplaza la reunión de mañana para mañana', posponer('manana', 'la reunión de mañana')],
    ['aplazar la tarea de pagar la luz, en una hora', posponer({ minutes: 60 }, 'pagar la luz')],
    ['pospón la tarea 10 minutos', posponer(diez)],
    // Crear sigue siendo crear.
    ['Recuérdame mañana llamar a Ana', crear('llamar a Ana', { dueOn: '2026-12-28' })],
    ['Anota hacer la tarea en dos horas', crear('hacer la tarea en dos horas')],
    ['dame 10 minutos', permiso(10)],
  ])

  it.each([
    'pospón la reunión de mañana',
    'pospón lo del informe de mañana',
    'pospón la reunión pasado mañana',
    'pospón la reunión para pasado mañana',
    'pospón la reunión mañana a las 8',
    'pospón la reunión a las 3 mañana',
    'pospón la reunión por la mañana',
    'pospón la reunión de 10 minutos',
    'pospón la reunión 2 horas 30 minutos',
    'pospón la reunión en 0 minutos',
    'pospón la reunión en 25 horas',
    'pospón la reunión',
    '¿pospón la reunión 10 minutos?',
    '¿mañana?',
    'pasado mañana',
    '10 minutos',
    'recuérdamelo',
  ])('«%s» es desconocido', (text) => {
    expect(parseCommand(text, NOW)).toEqual(desconocido(text))
  })
})

describe('tareas que se repiten', () => {
  const dia = { every: 'dia' } as const
  const semana = { every: 'semana' } as const
  const mes = (day: number) => ({ every: 'mes', day }) as const
  const rep = (title: string, repeat: Draft['repeat'], dueOn: string, dueTime: string | null = null) =>
    crear(title, { dueOn, dueTime, repeat })
  const basura = rep('sacar la basura', semana, '2026-12-28')
  const renta = rep('pagar la renta', mes(5), '2027-01-05')
  const noche = rep('sacar la basura', semana, '2026-12-28', '19:00')

  check([
    ['Anota sacar la basura cada día', rep('sacar la basura', dia, '2026-12-27')],
    ['Anota sacar la basura todos los días a las 8', rep('sacar la basura', dia, '2026-12-28', '08:00')],
    ['Anota correr cada día a las 11', rep('correr', dia, '2026-12-27', '11:00')],
    ['Anota correr cada día por la noche a las 8', rep('correr', dia, '2026-12-27', '20:00')],
    ['Anota regar cada semana', rep('regar', semana, '2026-12-27')],
    ['Anota regar cada semana a las 8', rep('regar', semana, '2026-12-28', '08:00')],
    ['Anota regar todas las semanas a las 8', rep('regar', semana, '2026-12-28', '08:00')],
    ['Recuérdame todos los meses pagar la luz', rep('pagar la luz', mes(27), '2026-12-27')],
    ['Anota pagar la renta todos los meses el 5', renta],
    ['Anota pagar cada mes', rep('pagar', mes(27), '2026-12-27')],
    ['Anota sacar la basura cada lunes', basura],
    ['Anota sacar la basura todos los lunes.', basura],
    ['Anota lavar el carro todos los domingos', rep('lavar el carro', semana, '2026-12-27')],
    ['Anota lavar el carro cada domingo a las 8', rep('lavar el carro', semana, '2027-01-03', '08:00')],
    ['Anota pagar la renta cada mes el 5', renta],
    ['Anota pagar la renta el 5 de cada mes', renta],
    ['Anota cada mes el 5 pagar la renta', renta],
    ['Anota el 5 de cada mes pagar la renta', renta],
    ['Anota cerrar caja el 31 de cada mes', rep('cerrar caja', mes(31), '2026-12-31')],
    ['Anota pagar cada mes el 27 a las 9', rep('pagar', mes(27), '2027-01-27', '09:00')],
    ['Anota regar cada semana el viernes', rep('regar', semana, '2027-01-01')],
    ['Recuérdame cada lunes sacar la basura', basura],
    ['Recuérdame cada lunes, sacar la basura', basura],
    ['Recuérdame cada lunes a las 7 de la noche sacar la basura', noche],
    ['Recuérdame a las 7 de la noche cada lunes sacar la basura', noche],
    ['Anota sacar la basura a las 7 de la noche cada lunes', noche],
    ['Anota sacar la basura cada lunes a las 7 de la noche', noche],
    [
      'Anota sacar la basura cada lunes a las 7 de la noche, 15 minutos antes',
      crear('sacar la basura', { dueOn: '2026-12-28', dueTime: '19:00', repeat: semana, remindBefore: 15 }),
    ],
    ['Anota limpiar cada viernes', rep('limpiar', semana, '2027-01-01')],
    ['Anota limpiar cada viernes a las 3', rep('limpiar', semana, '2027-01-01', '15:00')],
    ['Anota para la Mac cada lunes revisar logs', crear('revisar logs', { assignee: 'mac', dueOn: '2026-12-28', repeat: semana })],
  ])

  it.each([
    'regar cada 2 semanas',
    'regar cada dos semanas a las 8',
    'regar cada quince días a las 8',
    'entrenar cada lunes y jueves',
    'entrenar cada lunes y jueves a las 7',
    'entrenar cada lunes, jueves',
    'regar cada lunes, cada jueves',
    'abrir de lunes a viernes a las 8',
    'renovar cada año mañana',
    'sacar la basura cada lunes el 5',
    'sacar cada lunes mañana',
    'cada lunes llamar a Ana el viernes',
    'cada lunes reunión a las 8',
    'enviar el informe de cada viernes',
    'enviar el informe de cada viernes mañana',
    'preparar la reunión de todos los lunes',
    'preparar la reunión de todos los lunes a las 8',
    'revisar la reunión del lunes cada día a las 3',
    'regar todas las noches a las 8',
    'preparar el informe de todos los meses',
    'preparar el informe de todas las semanas a las 8',
    'regar los lunes a las 8',
    'pagar diariamente a las 8',
    'pagar el 32 de cada mes',
    'pagar cada mes el día 5 a las 8',
    'pagar mañana la cuota cada mes',
    'sacar la basura cada lunes, 15 minutos antes',
    'cerrar el primer lunes de cada mes a las 8',
  ])('«%s» queda entera y sin fecha', (title) => {
    expect(parseCommand(`Anota ${title}`, NOW)).toEqual(crear(title))
    expect(parseCommand(`Anota ${title}`, NOW)).not.toHaveProperty('draft.repeat')
  })

  it('sin algo que hacer no crea nada', () => {
    expect(parseCommand('Anota cada lunes', NOW)).toEqual(desconocido('Anota cada lunes'))
  })
})

describe('planificador sin comandos', () => {
  const plan = (action: Extract<Command, { kind: 'planificar' }>['action'], opus = false): Command => ({
    kind: 'planificar',
    action,
    opus,
  })
  const divide = (query: string, opus = false): Command => ({ kind: 'dividir', query, opus })

  check([
    ['organiza mi día', plan('repartir')],
    ['Planea mi día.', plan('repartir')],
    ['planifica mi dia', plan('repartir')],
    ['organizar el día', plan('repartir')],
    ['planear mi día de hoy', plan('repartir')],
    ['Kairo, organiza mi día, por favor', plan('repartir')],
    ['reajusta mi día', plan('reajustar')],
    ['reajusta el plan', plan('reajustar')],
    ['me atrasé', plan('reajustar')],
    ['voy atrasado', plan('reajustar')],
    ['Voy atrasada.', plan('reajustar')],
    ['voy tarde', plan('reajustar')],
    ['ayúdame a planear', plan('proponer')],
    ['ayúdame a planear mi día', plan('proponer')],
    ['propón un plan', plan('proponer')],
    ['propónme un plan', plan('proponer')],
    ['propón un plan con Opus', plan('proponer', true)],
    ['ayúdame a planear mi día, con Opus.', plan('proponer', true)],
    ['divide el informe en partes', divide('el informe')],
    ['Divide el informe', divide('el informe')],
    ['divide la tarea informe anual en partes', divide('informe anual')],
    ['divide el informe en partes con Opus', divide('el informe', true)],
    ['divide el informe con opus', divide('el informe', true)],
  ])

  check(
    [
      '¿organiza mi día?',
      'me atrasé?',
      '¿divide el informe?',
      'organiza mi día mañana',
      'organiza mi escritorio',
      'organiza mi día con Opus',
      'me atrasé con Opus',
      'voy tarde a la reunión',
      'me atrasé con el informe',
      'propón un plan de negocios',
      'ayúdame a planear la boda',
      'divide',
      'divide en partes',
      'divide el informe en partes iguales',
    ].map((text): [string, Command] => [text, desconocido(text)]),
  )

  check([
    ['anota organiza mi día', crear('organiza mi día')],
    ['anota divide el informe', crear('divide el informe')],
  ])
})
