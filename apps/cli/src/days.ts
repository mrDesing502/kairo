import {
  blocksFor,
  calendarEventSchema,
  focusDayId,
  focusPassSchema,
  readFocusDay,
  readSchedule,
  SCHEDULE_ID,
  type DayOf,
  type Store,
} from '@kairo/core'

/** El horario de cualquier día con su estado y sus reuniones, y los permisos guardados. */
export async function loadDays(store: Store) {
  const days = await store.list('focus_day')
  const config = readSchedule((await store.list('settings')).find((each) => each.id === SCHEDULE_ID))
  const events = (await store.list('event')).flatMap((each) => calendarEventSchema.safeParse(each).data ?? [])
  const passes = (await store.list('focus_pass')).flatMap((each) => focusPassSchema.safeParse(each).data ?? [])
  const day: DayOf = (date) => {
    const state = readFocusDay(days.find((each) => each.id === focusDayId(date)))
    return { state, blocks: blocksFor(date, config, events, state) }
  }
  return { day, passes }
}
